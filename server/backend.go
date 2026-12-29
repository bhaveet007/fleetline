package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"fleetline/fleet"
)

type pending struct {
	req  fleet.Request
	done chan fleet.CommandResult
}

type stream struct {
	by  fleet.Session
	out chan []byte
}

// backend owns the engine. Every read and write goes through mu, so the engine itself stays single-threaded.
type backend struct {
	mu      sync.Mutex
	city    *fleet.City
	engine  *fleet.Engine
	feed    *fleet.Feed
	store   *store
	secret  []byte
	epoch   string
	speed   int
	queue   []pending
	streams map[*stream]bool
	window  []sample
	resumed int
	fresh   int
	limits  map[string]*bucket
}

type sample struct {
	at                         time.Time
	applied, dead, cmds, cmdEr int
}

type bucket struct {
	tokens float64
	at     time.Time
}

func newBackend(c *fleet.City, st *store, secret []byte) (*backend, error) {
	b := &backend{city: c, store: st, secret: secret, speed: 8, streams: map[*stream]bool{}, limits: map[string]*bucket{}}
	id := make([]byte, 6)
	if _, err := rand.Read(id); err != nil {
		return nil, err
	}
	b.epoch = hex.EncodeToString(id)
	if st != nil {
		e, err := st.load(c)
		if err != nil {
			return nil, err
		}
		b.engine = e
	}
	fresh := b.engine == nil
	if fresh { // a new city starts mid-evening
		b.engine = fleet.NewEngine(c, fleet.NewState(c, 7, 220, 520))
		for range 300 {
			b.engine.Step(nil)
		}
	}
	b.feed = fleet.NewFeed(b.engine)
	if fresh { // and the last ten minutes are recorded, so replay works from the first second
		for range 600 {
			b.engine.Step(nil)
			b.feed.Capture()
		}
	}
	if st != nil { // start from a clean snapshot, so a half-written journal line can't hide later ones
		if err := st.save(b.engine.S); err != nil {
			return nil, err
		}
	}
	return b, nil
}

func (b *backend) run(stop <-chan struct{}) {
	step, second, save := time.NewTimer(0), time.NewTicker(time.Second), time.NewTicker(30*time.Second)
	defer second.Stop()
	defer save.Stop()
	for {
		select {
		case <-stop:
			return
		case <-step.C:
			b.mu.Lock()
			wait := 100 * time.Millisecond
			if b.speed > 0 {
				wait = time.Second / time.Duration(b.speed)
				t := time.Now()
				b.advance()
				wait = max(time.Millisecond, wait-time.Since(t))
			}
			b.mu.Unlock()
			step.Reset(wait)
		case <-second.C:
			b.mu.Lock()
			b.publish(func(s *stream) any {
				if s.by.Role == "customer" {
					return nil
				}
				return map[string]any{"type": "metrics", "m": b.metrics()}
			})
			b.mu.Unlock()
		case <-save.C:
			b.persist()
		}
	}
}

func (b *backend) persist() {
	if b.store == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.store.save(b.engine.S); err != nil {
		slog.Error("saving the city failed", "err", err)
	}
}

// advance runs one step with the queued commands. Callers hold mu.
func (b *backend) advance() {
	q := b.queue
	b.queue = nil
	reqs := make([]fleet.Request, len(q))
	for i, p := range q {
		reqs[i] = p.req
	}
	if len(q) > 0 && b.store != nil {
		if err := b.store.log(b.engine.S.Tick+1, reqs); err != nil {
			slog.Error("journal write failed", "err", err)
			for _, p := range q {
				p.done <- fleet.CommandResult{Code: "unavailable", Message: "The change couldn't be saved. Try again."}
			}
			q, reqs = nil, nil
		}
	}
	res := b.engine.Step(reqs)
	d := b.feed.Capture()
	for i, p := range q {
		p.done <- res[i]
	}
	shared, _ := json.Marshal(map[string]any{"type": "delta", "d": d})
	b.publish(func(s *stream) any {
		if s.by.Role == "customer" {
			return map[string]any{"type": "track", "v": d.V, "orders": b.tracks(s.by)}
		}
		return shared
	})
}

// publish never blocks: a client that can't keep up is dropped, reconnects, and resumes from its last version.
func (b *backend) publish(frame func(*stream) any) {
	for s := range b.streams {
		var raw []byte
		switch f := frame(s).(type) {
		case nil:
			continue
		case []byte:
			raw = f
		default:
			raw, _ = json.Marshal(f)
		}
		select {
		case s.out <- raw:
		default:
			delete(b.streams, s)
			close(s.out)
		}
	}
}

func (b *backend) subscribe(by fleet.Session, since int, epoch string) *stream {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := &stream{by, make(chan []byte, 64)}
	send := func(v any) { raw, _ := json.Marshal(v); s.out <- raw }
	hello := map[string]any{"type": "hello", "epoch": b.epoch, "speed": b.speed}
	if by.Role == "customer" {
		hello["mode"] = "track"
		send(hello)
		send(map[string]any{"type": "track", "v": b.feed.Live.V, "orders": b.tracks(by)})
	} else {
		d, ok := b.feed.Since(since)
		if ok && epoch == b.epoch {
			b.resumed++
			hello["mode"], hello["deltas"] = "resume", d
		} else {
			b.fresh++
			hello["mode"], hello["snapshot"] = "snapshot", b.feed.Now()
		}
		send(hello)
		send(map[string]any{"type": "metrics", "m": b.metrics()})
	}
	b.streams[s] = true
	return s
}

func (b *backend) unsubscribe(s *stream) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.streams[s] {
		delete(b.streams, s)
		close(s.out)
	}
}

func (b *backend) command(by fleet.Session, id string, c fleet.Command) fleet.CommandResult {
	p := pending{fleet.Request{ID: id, By: by, Cmd: c}, make(chan fleet.CommandResult, 1)}
	b.mu.Lock()
	b.queue = append(b.queue, p)
	if b.speed == 0 {
		b.advance() // paused: let one second pass so the change happens
	}
	b.mu.Unlock()
	return <-p.done
}

// allow is a token bucket per session: 40 at once, 10 a second after that.
func (b *backend) allow(sub string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now()
	if len(b.limits) > 10_000 {
		clear(b.limits)
	}
	k := b.limits[sub]
	if k == nil {
		k = &bucket{40, now}
		b.limits[sub] = k
	}
	k.tokens = min(40, k.tokens+now.Sub(k.at).Seconds()*10)
	k.at = now
	if k.tokens < 1 {
		return false
	}
	k.tokens--
	return true
}

// ---- sessions and tracking codes ----

func (b *backend) sign(text string) string {
	m := hmac.New(sha256.New, b.secret)
	m.Write([]byte(text))
	return hex.EncodeToString(m.Sum(nil))
}

func (b *backend) newToken(role string) (string, error) {
	id := make([]byte, 6)
	if _, err := rand.Read(id); err != nil {
		return "", err
	}
	t := fmt.Sprintf("%s.%s%s", role, role[:1], hex.EncodeToString(id))
	return t + "." + b.sign(t), nil
}

func validRole(r string) bool { return r == "dispatcher" || r == "ops" || r == "customer" }

func (b *backend) session(token string) (fleet.Session, bool) {
	p := strings.Split(token, ".")
	if len(p) != 3 || !validRole(p[0]) || p[1] == "" || !hmac.Equal([]byte(p[2]), []byte(b.sign(p[0]+"."+p[1]))) {
		return fleet.Session{}, false
	}
	return fleet.Session{Role: p[0], Sub: p[1]}, true
}

func (b *backend) code(id int) string {
	return fmt.Sprintf("%d-%s", id, b.sign("track." + strconv.Itoa(id))[:10])
}

type rider struct {
	Name      string `json:"name"`
	X         int    `json:"x"`
	Y         int    `json:"y"`
	Stage     int    `json:"stage"`
	Elsewhere bool   `json:"elsewhere"`
	Lost      bool   `json:"lost"`
}

type track struct {
	Code    string        `json:"code"`
	Now     int           `json:"now"`
	ID      int           `json:"id"`
	Status  int           `json:"status"`
	Hold    bool          `json:"hold"`
	Store   int           `json:"store"`
	Drop    int           `json:"drop"`
	Placed  int           `json:"placed"`
	Ready   int           `json:"ready"`
	Promise int           `json:"promise"`
	Eta     int           `json:"eta"`
	Risk    int           `json:"risk"`
	Done    int           `json:"done"`
	Rider   *rider        `json:"rider"`
	Path    []int         `json:"path"`
	Trail   []fleet.Trail `json:"trail"`
}

// track is what a customer may see: their own order, and the rider only while they are working on it.
func (b *backend) track(o *fleet.Order) track {
	e := b.engine
	t := track{b.code(o.ID), e.S.Tick * 1000, o.ID, o.Status, o.Hold, o.Store, o.Drop, o.Placed, o.Ready, o.Promise, o.Eta, o.Risk, o.Done, nil, []int{}, e.TrailOf(o.ID)}
	c := e.Courier(o.Courier)
	if c == nil || o.Status >= fleet.Delivered {
		return t
	}
	t.Rider = &rider{Name: b.city.Couriers[c.ID-1], X: -1, Y: -1, Lost: c.Lost, Elsewhere: c.Carry != 0 && c.Carry != o.ID}
	if !t.Rider.Elsewhere {
		t.Rider.X, t.Rider.Y, t.Rider.Stage = c.X, c.Y, c.Stage
		if !c.Lost && o.Status == fleet.Picked {
			t.Path = e.PathOf(c.ID)
		}
	}
	return t
}

func (b *backend) tracks(by fleet.Session) []track {
	var old []*fleet.Order
	for _, o := range b.engine.S.Archive {
		if o.Owner == by.Sub {
			old = append(old, o)
		}
	}
	out := []track{}
	for _, o := range old[max(0, len(old)-3):] {
		out = append(out, b.track(o))
	}
	for _, o := range b.engine.S.Orders {
		if o.Owner == by.Sub {
			out = append(out, b.track(o))
		}
	}
	return out
}

func (b *backend) metrics() map[string]any {
	s, m, now := b.engine.S, &b.engine.Meter, time.Now()
	c := s.Counters
	if n := len(b.window); n == 0 || now.Sub(b.window[n-1].at) > 500*time.Millisecond {
		b.window = append(b.window, sample{now, c.Applied, c.Dead, c.Cmds, c.CmdErr})
		if len(b.window) > 60 {
			b.window = b.window[1:]
		}
	}
	first, last := b.window[0], b.window[len(b.window)-1]
	recent := b.window[max(0, len(b.window)-4)]
	eps, rate := 0.0, 0.0
	if d := last.at.Sub(recent.at).Seconds(); d > 0 {
		eps = float64(last.applied-recent.applied) / d
	}
	bad := last.dead - first.dead + last.cmdEr - first.cmdEr
	if all := last.applied - first.applied + last.cmds - first.cmds; all > 0 {
		rate = float64(bad) / float64(all)
	}
	lag := b.engine.Lag()
	workers := []map[string]any{}
	for _, w := range s.Dispatch.Workers {
		workers = append(workers, map[string]any{"id": w.ID, "alive": w.Alive})
	}
	return map[string]any{
		"tick": s.Tick, "speed": b.speed, "engine": "Go server",
		"latency": m.Latency.Quantiles(0.5, 0.95, 0.99), "batch": m.Batch.Quantiles(0.5, 0.95), "step": m.Step.Quantiles(0.5, 0.95), "samples": m.Latency.Count(),
		"eps": eps, "errorRate": rate, "dead": last.dead - first.dead, "failed": last.cmdEr - first.cmdEr,
		"lag": lag.Dispatch, "timelineLag": lag.Timeline, "partitions": lag.Partitions, "workers": workers,
		"highWater": fleet.HighWater, "conflating": s.Conflating, "pending": lag.Pending, "burst": max(0, s.Faults.Burst-s.Tick), "faults": s.Faults,
		"rebalances": s.Dispatch.Rebalances, "redelivered": s.Dispatch.Redelivered, "counters": c, "last": m.Last,
		"streams": map[string]int{"open": len(b.streams), "resumed": b.resumed, "snapshots": b.fresh},
	}
}
