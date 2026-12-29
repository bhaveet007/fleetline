package fleet

import (
	"math"
	"slices"
	"sort"
	"time"
)

const (
	tickMs      = 1000
	pingEvery   = 2
	handover    = 30_000
	doorstep    = 40_000
	lostAfter   = 12
	batchEvery  = 4
	reviewEvery = 30
	batchMax    = 90
	candidates  = 16
	horizon     = 480_000
	sticky      = 45_000
	unserved    = 10_000_000
	lateCap     = 600_000
	HighWater   = 1800
	lowWater    = 400
	admit       = 60
	rainTicks   = 600
	outageTicks = 300
	burstTicks  = 90
	goneAfter   = 20
	archiveMax  = 1200
)

// NewState builds a fresh city. Three separate random streams mean the same seed gives the same
// orders whatever the dispatcher decides.
func NewState(c *City, seed, couriers, demand int) *State {
	u := uint32(seed)
	s := &State{Seed: seed, Policy: "match", Demand: demand, RDemand: Rng{u}, RNet: Rng{u ^ 0x51ed270b}, RDevice: Rng{u ^ 0x2545f491},
		NextOrder: 1001, NextDecision: 1, Taken: map[int]int{}, Trails: map[int][]Trail{}, Log: newLog(),
		Dispatch: newGroup("dispatch", 4, 60), Timeline: newGroup("timeline", 1, 400), Pending: make([]*Ev, couriers+1), Heard: make([]int, Partitions),
		Faults: Faults{Dup: 20, Delay: 20, Corrupt: 1}}
	for id := 1; id <= couriers; id++ {
		node := c.Stores[s.RDevice.Below(len(c.Stores))].Node
		s.Devices = append(s.Devices, Device{ID: id, From: node, Node: node, Edge: -1, Idle: s.RDevice.Below(60)})
		s.Couriers = append(s.Couriers, Courier{ID: id, X: c.Nodes[node*2], Y: c.Nodes[node*2+1], Node: node})
	}
	return s
}

// Engine is the whole backend as one deterministic step function. It is not safe for concurrent
// use; the server owns it from a single place.
type Engine struct {
	City   *City
	G      *Graph
	Router *Router
	S      *State
	Meter  Meter

	start    time.Time
	index    *Grid
	byID     map[int]*Order
	rainy    []bool
	dark     []bool
	touchedC map[int]bool
	touchedO map[int]bool
	goneO    []int
	newDec   []Decision
	control  bool
}

func NewEngine(c *City, s *State) *Engine {
	e := &Engine{City: c, S: s, G: BuildGraph(c), Meter: newMeter(), start: time.Now(), byID: map[int]*Order{},
		rainy: make([]bool, len(c.Zones)), dark: make([]bool, len(c.Zones)), touchedC: map[int]bool{}, touchedO: map[int]bool{}}
	roots := make([]int, len(c.Stores))
	for i, st := range c.Stores {
		roots[i] = st.Node
	}
	e.Router = NewRouter(e.G, roots, 8)
	e.index = NewGrid(c.Width, c.Height, 6000, len(s.Couriers)+1)
	for _, r := range s.Rain {
		e.rainy[r.Z] = true
	}
	for _, r := range s.Offline {
		e.dark[r.Z] = true
	}
	for _, o := range s.Archive {
		e.byID[o.ID] = o
	}
	for _, o := range s.Orders {
		e.byID[o.ID] = o
	}
	for i := range e.G.Cost {
		e.G.Cost[i] = e.costNow(i)
	}
	for i := range s.Couriers {
		e.place(&s.Couriers[i])
	}
	return e
}

func (e *Engine) clock() float64 { return float64(time.Since(e.start).Nanoseconds()) / 1e6 }
func (e *Engine) now() int       { return e.S.Tick * tickMs }
func (e *Engine) courier(id int) *Courier {
	if id < 1 || id > len(e.S.Couriers) {
		return nil
	}
	return &e.S.Couriers[id-1]
}

func (e *Engine) costNow(i int) int {
	if slices.Contains(e.S.Closed, i) {
		return Inf
	}
	if e.rainy[e.G.Zone[i]] {
		return e.G.Base[i] * 16 / 10
	}
	return e.G.Base[i]
}

func (e *Engine) freeNode(c *Courier) int {
	if c.Carry != 0 {
		return e.byID[c.Carry].Drop
	}
	return c.Node
}
func (e *Engine) place(c *Courier) {
	n := e.freeNode(c)
	e.index.Set(c.ID, e.City.Nodes[n*2], e.City.Nodes[n*2+1])
}

// Step moves the city forward one second.
func (e *Engine) Step(cmds []Request) []CommandResult {
	s, t0 := e.S, e.clock()
	s.Tick++
	e.clearChanges()
	out := make([]CommandResult, len(cmds))
	for i, c := range cmds {
		out[i] = e.command(c)
	}
	e.expire()
	e.demand()
	for i := range s.Devices {
		e.device(&s.Devices[i])
	}
	e.network()
	s.Dispatch.poll(&s.Log, s.Tick, e.apply)
	s.Timeline.poll(&s.Log, s.Tick, e.trail)
	if s.Tick%16 == 0 {
		s.Log.trim(&s.Dispatch, &s.Timeline)
	}
	for i := range s.Couriers {
		if c := &s.Couriers[i]; !c.Lost && e.quiet(c) {
			c.Lost = true
			e.touchedC[c.ID] = true
			if c.Next != 0 {
				s.Dirty = "outage"
			}
		}
	}
	if s.Dirty != "" {
		e.batch(true, s.Dirty)
	} else if s.Tick%batchEvery == 0 {
		if s.Tick%reviewEvery < batchEvery {
			e.batch(true, "review")
		} else {
			e.batch(false, "new")
		}
	}
	s.Dirty = ""
	for _, o := range s.Orders {
		if o.Status < Delivered && (e.touchedO[o.ID] || (s.Tick+o.ID)%5 == 0) {
			e.estimate(o)
		}
	}
	e.cleanup()
	e.Meter.Step.add(e.clock() - t0)
	return out
}

// clearChanges starts a new list of what changed; Feed.Capture reads it after the step.
func (e *Engine) clearChanges() {
	clear(e.touchedC)
	clear(e.touchedO)
	e.goneO, e.newDec, e.control = nil, nil, false
}

func (e *Engine) command(r Request) CommandResult {
	s := e.S
	for _, x := range s.Results {
		if x.ID == r.ID {
			return x.R // a retried command is answered, not run twice
		}
	}
	res := e.run(r.By, r.Cmd)
	s.Counters.Cmds++
	if !res.OK {
		s.Counters.CmdErr++
	}
	s.Results = append(s.Results, stored{r.ID, res})
	if len(s.Results) > 256 {
		s.Results = s.Results[1:]
	}
	return res
}

func fail(code, msg string) CommandResult { return CommandResult{Code: code, Message: msg} }

func (e *Engine) run(by Session, c Command) CommandResult {
	s := e.S
	desk, ops, cust := by.Role == "dispatcher", by.Role == "ops", by.Role == "customer"
	deny := fail("forbidden", "Your role can't do that.")
	badZone := c.Zone < 0 || c.Zone >= len(e.City.Zones)
	switch c.Type {
	case "order.place":
		if ops {
			return deny
		}
		owner := "desk"
		if cust {
			owner = by.Sub
			for _, o := range s.Orders {
				if o.Owner == by.Sub && o.Status < Delivered {
					return fail("limit", "You already have an order on the way.")
				}
			}
		}
		if c.X < 0 || c.Y < 0 || c.X > e.City.Width || c.Y > e.City.Height {
			return fail("off_map", "That point is off the map.")
		}
		if id := e.create(e.nearestNode(c.X, c.Y), owner, -1); id != 0 {
			return CommandResult{OK: true, Order: id}
		}
		return fail("unreachable", "No store can reach that address right now.")
	case "order.assign":
		if !desk {
			return deny
		}
		o, k := e.byID[c.Order], e.courier(c.Courier)
		if o == nil || k == nil {
			return fail("not_found", "That order or rider no longer exists.")
		}
		if o.Status >= Picked || o.Hold {
			return fail("collected", "The order has already been collected.")
		}
		if k.Lost {
			return fail("offline", "That rider is out of contact.")
		}
		displaced := 0
		if prev := e.byID[k.Next]; prev != nil && prev.ID != o.ID {
			e.unassign(prev)
			prev.Pinned = false
			displaced = 1
		}
		from := o.Courier
		if from != k.ID {
			if from != 0 {
				e.unassign(o)
			}
			e.assign(o, k)
		}
		o.Pinned = true
		s.Dirty = "manual"
		f := e.facts(o, k)
		e.decide(Decision{O: o.ID, C: k.ID, From: from, Kind: "manual", Why: "manual", FreeIn: f.freeIn, Ride: f.ride, Slack: f.slack})
		return CommandResult{OK: true, Order: o.ID, Affected: displaced}
	case "order.release":
		if !desk {
			return deny
		}
		o := e.byID[c.Order]
		if o == nil || o.Status != Assigned {
			return fail("not_found", "That order isn't waiting for pickup.")
		}
		o.Pinned = false
		e.touchedO[o.ID] = true
		s.Dirty = "manual"
		return CommandResult{OK: true, Order: o.ID}
	case "order.cancel":
		if ops {
			return deny
		}
		o := e.byID[c.Order]
		if o == nil || (cust && o.Owner != by.Sub) {
			return fail("not_found", "That order doesn't exist.")
		}
		if o.Status >= Picked || s.Taken[o.ID] != 0 {
			return fail("collected", "The order has already been collected.")
		}
		if o.Courier != 0 {
			e.unassign(o)
		}
		s.Taken[o.ID] = -1
		o.Status, o.Done = Cancelled, e.now()
		s.Counters.Cancelled++
		e.touchedO[o.ID] = true
		e.record(kCancelled, o.ID, 0)
		return CommandResult{OK: true, Order: o.ID}
	case "road.set":
		if !desk {
			return deny
		}
		if c.Edge < 0 || c.Edge >= e.G.M {
			return fail("not_found", "That road doesn't exist.")
		}
		i := slices.Index(s.Closed, c.Edge)
		if c.Open == (i < 0) {
			return CommandResult{OK: true}
		}
		if !c.Open && len(s.Closed) >= 40 {
			return fail("limit", "Reopen a road before closing another (40 at most).")
		}
		edge := c.Edge
		s.Dirty = "closure"
		if c.Open {
			s.Closed = slices.Delete(s.Closed, i, i+1)
			edge, s.Dirty = -1, "reopen"
		} else {
			s.Closed = append(s.Closed, c.Edge)
		}
		e.Router.SetCost(c.Edge, e.costNow(c.Edge))
		e.control = true
		return CommandResult{OK: true, Affected: e.replan(edge)}
	case "rain.set":
		if !desk {
			return deny
		}
		if badZone {
			return fail("not_found", "That zone doesn't exist.")
		}
		s.Rain = without(s.Rain, c.Zone)
		if c.On {
			s.Rain = append(s.Rain, timed{c.Zone, s.Tick + rainTicks})
		}
		return CommandResult{OK: true, Affected: e.weather(c.Zone, c.On)}
	case "region.set":
		if cust {
			return deny
		}
		if badZone {
			return fail("not_found", "That zone doesn't exist.")
		}
		s.Offline = without(s.Offline, c.Zone)
		if !c.Online {
			s.Offline = append(s.Offline, timed{c.Zone, s.Tick + outageTicks})
		}
		e.dark[c.Zone] = !c.Online
		e.control = true
		return CommandResult{OK: true, Affected: e.ridersIn(c.Zone)}
	case "faults.set":
		if !ops {
			return deny
		}
		for _, v := range []int{c.Dup, c.Delay, c.Corrupt} {
			if v < 0 || v > 400 {
				return fail("invalid", "Rates must be between 0 and 40%.")
			}
		}
		s.Faults.Dup, s.Faults.Delay, s.Faults.Corrupt = c.Dup, c.Delay, c.Corrupt
		e.control = true
		return CommandResult{OK: true}
	case "burst.start":
		if !ops {
			return deny
		}
		s.Faults.Burst = s.Tick + burstTicks
		return CommandResult{OK: true}
	case "worker.set":
		if !ops {
			return deny
		}
		if s.Dispatch.worker(c.Worker) == nil {
			return fail("not_found", "That worker doesn't exist.")
		}
		if c.Running {
			s.Dispatch.start(c.Worker)
		} else {
			s.Dispatch.stop(c.Worker, s.Tick)
		}
		return CommandResult{OK: true}
	}
	return fail("invalid", "Unknown command.")
}

func without(l []timed, z int) []timed {
	return slices.DeleteFunc(l, func(t timed) bool { return t.Z == z })
}

func (e *Engine) ridersIn(zone int) (n int) {
	for i := range e.S.Devices {
		if e.City.NodeZone[e.S.Devices[i].Node] == zone {
			n++
		}
	}
	return n
}

func (e *Engine) weather(zone int, on bool) int {
	e.rainy[zone] = on
	e.control = true
	e.S.Dirty = "rain"
	for i, z := range e.G.Zone {
		if z == zone {
			e.Router.SetCost(i, e.costNow(i))
		}
	}
	return e.ridersIn(zone)
}

func (e *Engine) expire() {
	s := e.S
	for _, r := range slices.Clone(s.Rain) {
		if r.Until <= s.Tick {
			s.Rain = without(s.Rain, r.Z)
			e.weather(r.Z, false)
		}
	}
	for _, r := range slices.Clone(s.Offline) {
		if r.Until <= s.Tick {
			s.Offline = without(s.Offline, r.Z)
			e.dark[r.Z] = false
			e.control = true
		}
	}
}

func (e *Engine) nearestNode(x, y int) int {
	b, bd := 0, math.MaxInt
	for i := 0; i < e.G.N; i++ {
		dx, dy := e.City.Nodes[i*2]-x, e.City.Nodes[i*2+1]-y
		if d := dx*dx + dy*dy; d < bd {
			b, bd = i, d
		}
	}
	return b
}

func (e *Engine) demand() {
	r, p := &e.S.RDemand, e.City.Nodes
	inView := func(v int) bool { return p[v*2] > 2000 && p[v*2+1] > 2000 && p[v*2+1] < e.City.Height-2000 }
	pick := func(zone int) int {
		v := r.Below(e.G.N)
		for i := 0; i < 40 && !(inView(v) && (zone < 0 || e.City.NodeZone[v] == zone)); i++ {
			v = r.Below(e.G.N)
		}
		return v
	}
	if r.Chance(e.S.Demand) {
		v := pick(-1)
		e.create(v, "", r.Below(3))
	}
	for _, w := range e.S.Rain {
		if r.Chance(110) {
			v := pick(w.Z)
			e.create(v, "", r.Below(3))
		}
	}
}

// storesNear lists stores by travel time to a node.
func (e *Engine) storesNear(node int) []item {
	l := make([]item, len(e.City.Stores))
	for i := range l {
		l[i] = item{e.Router.Table(i)[node], i}
	}
	sort.Slice(l, func(i, j int) bool { return l[i].k < l[j].k || (l[i].k == l[j].k && l[i].v < l[j].v) })
	return l
}

func (e *Engine) create(drop int, owner string, rank int) int {
	near := e.storesNear(drop)[max(0, rank)]
	if near.k >= Inf {
		return 0
	}
	s := e.S
	id, now := s.NextOrder, e.now()
	s.NextOrder++
	promise := (now + 400_000 + near.k*12/10 + 59_999) / 60_000 * 60_000
	s.Counters.Placed++
	e.ingest(Ev{K: kPlaced, O: id, T: now, Store: near.v, Drop: drop, Ready: now + 90_000 + (id%7)*30_000, Promise: promise, Owner: owner}, id)
	return id
}

// ---- riders (the outside world) ----

func (e *Engine) startLeg(d *Device, target int) { d.Path, _, _ = e.Router.Route(d.Node, target) }

func (e *Engine) target(d *Device) int {
	if d.Stage == stToStore && d.Next != nil {
		return e.City.Stores[d.Next.Store].Node
	}
	if d.Stage == stToDrop && d.Carry != nil {
		return d.Carry.Drop
	}
	return -1
}

// replan sends new directions to riders in contact; the others find out at the barrier.
func (e *Engine) replan(edge int) (n int) {
	for i := range e.S.Devices {
		d := &e.S.Devices[i]
		if e.dark[e.City.NodeZone[d.Node]] {
			continue
		}
		t := e.target(d)
		if (edge >= 0 && !slices.Contains(d.Path, edge)) || (edge < 0 && t < 0) {
			continue
		}
		if t < 0 {
			d.Path = nil
			n++
			continue
		}
		before := d.Path
		e.startLeg(d, t)
		if !slices.Equal(before, d.Path) {
			n++
		}
	}
	return n
}

func (e *Engine) emit(d *Device, k, o, eta int) {
	s, p := e.S, e.City.Nodes
	x, y := p[d.Node*2], p[d.Node*2+1]
	if d.Edge >= 0 {
		fx, fy, b := p[d.From*2], p[d.From*2+1], e.G.Base[d.Edge]
		x, y = fx+(x-fx)*d.Prog/b, fy+(y-fy)*d.Prog/b
	}
	ev := Ev{K: k, C: d.ID, O: o, N: d.Node, X: x, Y: y, St: d.Stage, Eta: eta, T: e.now()}
	if k == kPing {
		d.Seq++
		ev.Seq = d.Seq
	}
	if d.Offline {
		if k != kPing || d.Seq%5 == 0 {
			d.Outbox = append(d.Outbox, ev)
		}
		return
	}
	if k == kPing && s.RNet.Chance(s.Faults.Corrupt) {
		ev.N = -1
	}
	due := s.Tick
	if s.RNet.Chance(s.Faults.Delay) {
		due = s.Tick + 3 + s.RNet.Below(6)
	}
	s.Net = append(s.Net, netMsg{due, ev})
	if s.RNet.Chance(s.Faults.Dup) {
		s.Net = append(s.Net, netMsg{due + s.RNet.Below(3), ev})
	}
}

func (e *Engine) device(d *Device) {
	s, g := e.S, e.G
	dark := e.dark[e.City.NodeZone[d.Node]]
	if d.Offline && !dark {
		d.Offline = false
		for _, ev := range d.Outbox {
			s.Net = append(s.Net, netMsg{s.Tick, ev})
		}
		d.Outbox = nil
	}
	d.Offline = dark
	if !dark && len(d.Inbox) > 0 {
		for _, m := range d.Inbox {
			if m.On {
				job := m.Job
				d.Next = &job
				if d.Carry == nil {
					d.Stage, d.Wait = stToStore, 0
					e.startLeg(d, e.City.Stores[job.Store].Node)
				}
			} else if d.Next != nil && d.Next.O == m.Job.O {
				d.Next = nil
				if d.Carry == nil {
					d.Stage, d.Wait, d.Path, d.Idle = stIdle, 0, nil, 0
				}
			}
		}
		d.Inbox = nil
	}
	budget := tickMs
loop:
	for guard := 0; budget > 0 && guard < 60; guard++ {
		if d.Edge >= 0 {
			wet, rem := e.rainy[g.Zone[d.Edge]], g.Base[d.Edge]-d.Prog
			need, gain := rem, budget
			if wet {
				need, gain = (rem*16+9)/10, budget*10/16
			}
			if need > budget {
				d.Prog += gain
				break
			}
			budget -= need
			d.Edge, d.Prog, d.From = -1, 0, d.Node
			continue
		}
		if d.Wait > 0 {
			use := min(d.Wait, budget)
			d.Wait -= use
			budget -= use
			if d.Wait > 0 {
				break
			}
			if d.Stage == stAtStore && d.Next != nil {
				job := d.Next
				d.Next = nil
				if s.Taken[job.O] != 0 {
					d.Stage, d.Idle = stIdle, 0
					e.emit(d, kGone, job.O, 0)
				} else {
					s.Taken[job.O] = d.ID
					d.Carry, d.Stage = job, stToDrop
					e.startLeg(d, job.Drop)
					e.emit(d, kPicked, job.O, e.legLeft(d))
				}
			} else if d.Stage == stAtDoor && d.Carry != nil {
				o := d.Carry.O
				d.Carry, d.Stage, d.Idle = nil, stIdle, 0
				e.emit(d, kDelivered, o, 0)
				if d.Next != nil {
					d.Stage = stToStore
					e.startLeg(d, e.City.Stores[d.Next.Store].Node)
				}
			}
			continue
		}
		if len(d.Path) > 0 {
			x := d.Path[0]
			if g.Cost[x] >= Inf {
				d.Path = nil
				if t := e.target(d); t >= 0 {
					e.startLeg(d, t)
				}
				if len(d.Path) == 0 {
					break
				}
				continue
			}
			d.Path = d.Path[1:]
			d.Edge, d.Prog, d.From = x, 0, d.Node
			d.Node = g.other(x, d.Node)
			continue
		}
		if t := e.target(d); t >= 0 && t != d.Node {
			if s.Tick%5 == 0 {
				e.startLeg(d, t)
			}
			if len(d.Path) == 0 {
				break
			}
			continue
		}
		switch {
		case d.Stage == stToStore && d.Next != nil:
			d.Stage, d.Wait = stAtStore, max(0, d.Next.Ready-e.now())+handover
			continue
		case d.Stage == stToDrop:
			d.Stage, d.Wait = stAtDoor, doorstep
			continue
		}
		d.Idle++
		if d.Idle == 45 && !slices.ContainsFunc(e.City.Stores, func(x Store) bool { return x.Node == d.Node }) {
			e.startLeg(d, e.City.Stores[e.storesNear(d.Node)[s.RDevice.Below(4)].v].Node)
		}
		break loop
	}
	copies := 0
	if s.Tick < s.Faults.Burst {
		copies = 3
	} else if (s.Tick+d.ID)%pingEvery == 0 {
		copies = 1
	}
	for range copies {
		e.emit(d, kPing, 0, e.legLeft(d))
	}
}

func (e *Engine) legLeft(d *Device) int {
	ms := d.Wait
	if d.Edge >= 0 {
		rem := e.G.Base[d.Edge] - d.Prog
		if e.rainy[e.G.Zone[d.Edge]] {
			rem = rem * 16 / 10
		}
		ms += rem
	}
	for _, x := range d.Path {
		if e.G.Cost[x] >= Inf {
			ms += e.G.Base[x]
		} else {
			ms += e.G.Cost[x]
		}
	}
	if d.Stage == stToDrop {
		ms += doorstep
	}
	return ms
}

// ---- gateway: network, backpressure, log ----

func (e *Engine) network() {
	s := e.S
	msgs := s.Net
	s.Net = nil
	for _, m := range msgs {
		if m.Due > s.Tick {
			s.Net = append(s.Net, m)
		} else if m.Ev.K == kPing {
			e.ingest(m.Ev, m.Ev.C)
		} else {
			e.ingest(m.Ev, m.Ev.O)
		}
	}
	lag := s.Log.lag(&s.Dispatch)
	if !s.Conflating && lag > HighWater {
		s.Conflating = true
	} else if s.Conflating && lag < lowWater {
		s.Conflating = false
	}
	if !s.Conflating || lag < HighWater {
		n := 0
		for i := 1; i < len(s.Pending) && (!s.Conflating || n < admit); i++ {
			c := (i+s.Tick*admit)%(len(s.Pending)-1) + 1
			if ev := s.Pending[c]; ev != nil {
				s.Log.append(c, *ev)
				s.Pending[c] = nil
				n++
			}
		}
	}
}

func (e *Engine) ingest(ev Ev, key int) {
	s := e.S
	ev.At = e.clock()
	if s.Conflating && ev.K == kPing {
		old := s.Pending[ev.C]
		if old != nil {
			s.Counters.Shed++
		}
		if old == nil || ev.Seq > old.Seq {
			s.Pending[ev.C] = &ev
		}
		return
	}
	s.Log.append(key, ev)
}

func (e *Engine) record(k, o, c int) {
	e.S.Log.append(o, Ev{K: k, O: o, C: c, T: e.now(), At: e.clock()})
}

// ---- consumers ----

func (e *Engine) apply(x Ev) {
	s, n := e.S, &e.S.Counters
	n.Applied++
	e.Meter.Latency.add(e.clock() - x.At)
	switch x.K {
	case kDecided, kCancelled:
		return
	case kPlaced:
		if e.byID[x.O] != nil {
			n.Dup++
			return
		}
		o := &Order{ID: x.O, Store: x.Store, Drop: x.Drop, Placed: x.T, Ready: x.Ready, Promise: x.Promise, Owner: x.Owner}
		s.Orders = append(s.Orders, o)
		e.byID[o.ID] = o
		e.estimate(o)
		e.touchedO[o.ID] = true
		return
	}
	c := e.courier(x.C)
	if c == nil || x.N < 0 {
		n.Dead++
		return
	}
	if x.K == kPing {
		// Sliding 32-event window per rider: duplicates are dropped, stragglers can't move the rider back.
		back := c.Top - x.Seq
		if back >= 0 {
			if back < 32 && c.Win>>back&1 == 0 {
				c.Win |= 1 << back
				n.LateEv++
			} else {
				n.Dup++
			}
			return
		}
		if -back >= 32 {
			c.Win = 1
		} else {
			c.Win = c.Win<<-back | 1
		}
		c.Top, c.X, c.Y, c.Node, c.Stage, c.EtaAt = x.Seq, x.X, x.Y, x.N, x.St, x.T+x.Eta
		p := c.ID % Partitions
		s.Heard[p] = max(s.Heard[p], x.T/tickMs)
		e.seen(c, x.T)
		e.place(c)
		return
	}
	o := e.byID[x.O]
	if o == nil {
		n.Dead++
		return
	}
	switch x.K {
	case kPicked:
		if o.Status >= Picked {
			n.Dup++
			return
		}
		if o.Courier != c.ID {
			// Given to someone else while the real carrier was out of contact. The pickup is a fact, so it wins.
			from := o.Courier
			if from != 0 {
				e.unassign(o)
			}
			n.Conflicts++
			f := e.facts(o, c)
			e.decide(Decision{O: o.ID, C: c.ID, From: from, Kind: "corrected", Why: "field", FreeIn: f.freeIn, Ride: f.ride, Slack: f.slack})
		}
		if c.Next == o.ID {
			c.Next = 0
		}
		o.Status, o.Courier, o.Hold, o.Pinned = Picked, c.ID, false, false
		c.Carry = o.ID
		if x.T+x.Eta > c.EtaAt || c.Stage != stToDrop {
			c.EtaAt = x.T + x.Eta
		}
	case kDelivered:
		if o.Status >= Delivered {
			n.Dup++
			return
		}
		if o.Courier != 0 && o.Courier != c.ID {
			e.unassign(o)
		}
		if c.Next == o.ID {
			c.Next = 0
		}
		o.Status, o.Courier, o.Done, o.Eta, o.Hold, o.Risk = Delivered, c.ID, x.T, x.T, false, 0
		if c.Carry == o.ID {
			c.Carry = 0
		}
		n.Delivered++
		n.DoorMs += x.T - o.Placed
		if x.T <= o.Promise {
			n.OnTime++
		} else {
			o.Risk = 2
		}
	case kGone:
		if c.Next == o.ID {
			c.Next = 0
		}
		if o.Status == Assigned && o.Courier == c.ID {
			o.Status, o.Courier, o.Hold = Waiting, 0, true
		}
	}
	e.seen(c, x.T)
	e.place(c)
	e.touchedO[o.ID] = true
}

// quiet means out of contact: others in the same partition have been heard from since, this rider
// hasn't, and no newer position is being held back. A slow consumer never looks like a lost rider.
func (e *Engine) quiet(c *Courier) bool {
	return e.S.Pending[c.ID] == nil && e.S.Heard[c.ID%Partitions]-c.Seen > lostAfter
}

func (e *Engine) seen(c *Courier, t int) {
	c.Seen = max(c.Seen, t/tickMs)
	if c.Lost && !e.quiet(c) {
		c.Lost = false
	}
	e.touchedC[c.ID] = true
}

func (e *Engine) trail(x Ev) {
	if x.K == kPing {
		return
	}
	t := Trail{x.T, x.K, x.C}
	if !slices.Contains(e.S.Trails[x.O], t) {
		e.S.Trails[x.O] = append(e.S.Trails[x.O], t)
	}
}

// ---- assignment ----

func (e *Engine) assign(o *Order, c *Courier) {
	o.Courier, o.Status, c.Next = c.ID, Assigned, o.ID
	d := &e.S.Devices[c.ID-1]
	d.Inbox = append(d.Inbox, inbox{true, Job{o.ID, o.Store, o.Drop, o.Ready}})
	e.touchedO[o.ID], e.touchedC[c.ID] = true, true
}

func (e *Engine) unassign(o *Order) {
	if c := e.courier(o.Courier); c != nil && c.Next == o.ID {
		c.Next = 0
		e.touchedC[c.ID] = true
		d := &e.S.Devices[c.ID-1]
		d.Inbox = append(d.Inbox, inbox{false, Job{o.ID, o.Store, o.Drop, o.Ready}})
	}
	o.Courier, o.Status = 0, Waiting
	e.touchedO[o.ID] = true
}

type facts struct{ freeIn, ride, slack, wait int }

func (e *Engine) facts(o *Order, c *Courier) facts {
	f, t := facts{}, e.Router.Table(o.Store)
	if c.Carry != 0 {
		f.freeIn = max(0, c.EtaAt-e.now())
	}
	f.ride = min(3_600_000, t[e.freeNode(c)])
	pickup := max(e.now()+f.freeIn+f.ride, o.Ready) + handover
	f.slack = o.Promise - (pickup + min(3_600_000, t[o.Drop]) + doorstep)
	f.wait = pickup - o.Ready
	return f
}

// price is riding time, plus food going cold, plus four times any lateness.
func price(f facts, incumbent bool) int {
	p := f.ride + max(0, f.wait) + 4*min(lateCap, max(0, -f.slack))
	if !incumbent {
		p += sticky
	}
	return p
}

type Candidate struct {
	C      int `json:"c"`
	FreeIn int `json:"freeIn"`
	Ride   int `json:"ride"`
	Slack  int `json:"slack"`
	Busy   int `json:"busy"`
	Cost   int `json:"cost"`
}

func (e *Engine) Candidates(o *Order, k int) []Candidate {
	st := e.City.Stores[o.Store].Node
	out := []Candidate{}
	for _, id := range e.index.Nearest(e.City.Nodes[st*2], e.City.Nodes[st*2+1], 24, func(id int) bool { return !e.S.Couriers[id-1].Lost }) {
		c := e.courier(id)
		f := e.facts(o, c)
		x := Candidate{C: id, FreeIn: f.freeIn, Ride: f.ride, Slack: f.slack, Cost: price(f, o.Courier == id)}
		if c.Next != o.ID {
			x.Busy = c.Next
		}
		out = append(out, x)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Cost < out[j].Cost || (out[i].Cost == out[j].Cost && out[i].C < out[j].C)
	})
	return out[:min(k, len(out))]
}

func (e *Engine) batch(full bool, why string) {
	s, t0 := e.S, e.clock()
	var rows []*Order
	inSet := map[int]bool{}
	for _, o := range s.Orders {
		if len(rows) < batchMax && !o.Hold && (o.Status == Waiting || (full && o.Status == Assigned && !o.Pinned)) {
			rows = append(rows, o)
			inSet[o.ID] = true
		}
	}
	if len(rows) == 0 {
		return
	}
	ok := func(id int) bool {
		c := &s.Couriers[id-1]
		return !c.Lost && (c.Next == 0 || inSet[c.Next]) && (c.Carry == 0 || c.EtaAt-e.now() <= horizon)
	}
	colOf, cols, cands := map[int]int{}, []int{}, make([][]int, len(rows))
	for i, o := range rows {
		st := e.City.Stores[o.Store].Node
		near := e.index.Nearest(e.City.Nodes[st*2], e.City.Nodes[st*2+1], candidates, ok)
		if o.Courier != 0 && ok(o.Courier) && !slices.Contains(near, o.Courier) {
			near = append(near, o.Courier)
		}
		for _, id := range near {
			if _, has := colOf[id]; !has {
				colOf[id] = len(cols)
				cols = append(cols, id)
			}
		}
		cands[i] = near
	}
	// One extra column per order means "leave it waiting for now", so a full match always exists.
	n, w := len(rows), len(cols)
	m := w + n
	cost := make([]int, n*m)
	for i, o := range rows {
		row := cost[i*m : (i+1)*m]
		for j := range row {
			row[j] = Forbidden
			if j >= w {
				row[j] = unserved + min(unserved, e.now()-o.Placed)
			}
		}
		for _, id := range cands[i] {
			row[colOf[id]] = price(e.facts(o, e.courier(id)), o.Courier == id)
		}
	}
	best, quick := MinCostMatch(n, m, cost), GreedyMatch(n, m, cost)
	served := func(a []int) (k int) {
		for _, j := range a {
			if j < w {
				k++
			}
		}
		return k
	}
	cB, cG := TotalCost(m, cost, best), TotalCost(m, cost, quick)
	s.Counters.Batches++
	if served(best) == served(quick) {
		s.Counters.CmpBatches++
		s.Counters.CmpGreedy += cG
		s.Counters.CmpMatch += cB
		if cB < cG {
			s.Counters.CmpWins++
		}
	}
	pick := best
	if s.Policy != "match" {
		pick = quick
	}
	winner := map[int]int{}
	for i, j := range pick {
		if j < w {
			winner[cols[j]] = rows[i].ID
		}
	}
	// Read every fact before changing anything: the reasons must describe the world the match saw.
	type change struct {
		o *Order
		d Decision
	}
	var plan []change
	for i, o := range rows {
		id := 0
		if pick[i] < w {
			id = cols[pick[i]]
		}
		if id == o.Courier {
			continue
		}
		d := Decision{O: o.ID, C: id, From: o.Courier, Kind: "waiting", Why: why}
		if id != 0 {
			f, mine := e.facts(o, e.courier(id)), cost[i*m+pick[i]]
			d.Kind = "assigned"
			if o.Courier != 0 {
				d.Kind = "moved"
			}
			d.N, d.FreeIn, d.Ride, d.Slack = len(cands[i]), f.freeIn, f.ride, f.slack
			altCost := 0
			for _, c := range cands[i] {
				v, r := cost[i*m+colOf[c]], e.facts(o, e.courier(c))
				if c != id && (d.Alt == 0 || v < altCost) {
					d.Alt, altCost = c, v
				}
				if reach := r.freeIn + r.ride; d.Near == 0 || reach < d.NearRide {
					d.Near, d.NearRide = c, reach
				}
			}
			if d.Alt != 0 {
				d.AltBy = altCost - mine
			}
			if d.Near != id {
				d.NearFor = winner[d.Near]
			}
		}
		plan = append(plan, change{o, d})
	}
	for _, x := range plan {
		if x.d.From != 0 {
			e.unassign(x.o)
		}
	}
	for _, x := range plan {
		if x.d.C != 0 {
			e.assign(x.o, e.courier(x.d.C))
			if x.d.From != 0 {
				s.Counters.Moved++
			}
		}
		e.decide(x.d)
	}
	ms := e.clock() - t0
	e.Meter.Batch.add(ms)
	e.Meter.Last = LastBatch{n, w, cG, cB, ms, len(plan)}
}

func (e *Engine) decide(d Decision) {
	s := e.S
	d.ID, d.T = s.NextDecision, e.now()
	s.NextDecision++
	s.Decisions = append(s.Decisions, d)
	if len(s.Decisions) > 400 {
		s.Decisions = s.Decisions[1:]
	}
	e.newDec = append(e.newDec, d)
	if d.C != 0 {
		e.record(kDecided, d.O, d.C)
	}
}

func (e *Engine) estimate(o *Order) {
	c, eta := e.courier(o.Courier), 0
	switch {
	case o.Status == Picked && c != nil:
		eta = c.EtaAt
	case o.Status == Assigned && c != nil:
		eta = o.Promise - e.facts(o, c).slack
	default:
		eta = max(e.now()+240_000, o.Ready) + handover + min(3_600_000, e.Router.Table(o.Store)[o.Drop]) + doorstep
	}
	eta = max(eta, e.now())
	risk := 0
	if slack := o.Promise - eta; slack < 0 {
		risk = 2
	} else if slack < 60_000 {
		risk = 1
	}
	if risk != o.Risk || abs(eta-o.Eta) >= 10_000 {
		o.Eta, o.Risk = eta, risk
		e.touchedO[o.ID] = true
	}
}

func (e *Engine) cleanup() {
	s, over := e.S, func(o *Order) bool { return o.Done != 0 && e.now()-o.Done > goneAfter*tickMs }
	if !slices.ContainsFunc(s.Orders, over) {
		return
	}
	var keep []*Order
	for _, o := range s.Orders {
		if over(o) {
			s.Archive = append(s.Archive, o)
			e.goneO = append(e.goneO, o.ID)
			delete(e.touchedO, o.ID)
		} else {
			keep = append(keep, o)
		}
	}
	s.Orders = keep
	for len(s.Archive) > archiveMax {
		id := s.Archive[0].ID
		s.Archive = s.Archive[1:]
		delete(e.byID, id)
		delete(s.Trails, id)
		delete(s.Taken, id)
	}
}
