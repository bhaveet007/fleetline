package fleet

import (
	"maps"
	"slices"
)

type CourierView [7]int // id, x, y, stage, carry, next, lost

type OrderView struct {
	ID int `json:"id"`
	S  int `json:"s"`
	St int `json:"st"`
	D  int `json:"d"`
	T  int `json:"t"`
	R  int `json:"r"`
	P  int `json:"p"`
	E  int `json:"e"`
	K  int `json:"k"`
	C  int `json:"c"`
	N  int `json:"n"`
	H  int `json:"h"`
}

type Kpi struct {
	Waiting   int `json:"waiting"`
	Active    int `json:"active"`
	Tight     int `json:"tight"`
	Late      int `json:"late"`
	Idle      int `json:"idle"`
	Lost      int `json:"lost"`
	Delivered int `json:"delivered"`
	OnTime    int `json:"onTime"`
	DoorMs    int `json:"doorMs"`
}

type Delta struct {
	V       int           `json:"v"`
	C       []CourierView `json:"c"`
	O       []OrderView   `json:"o"`
	Gone    []int         `json:"gone"`
	Dec     []Decision    `json:"dec"`
	Kpi     Kpi           `json:"kpi"`
	Closed  *[]int        `json:"closed,omitempty"`
	Rain    *[]int        `json:"rain,omitempty"`
	Offline *[]int        `json:"offline,omitempty"`
	Dig     *uint32       `json:"dig,omitempty"`
}

type Snapshot struct {
	V       int           `json:"v"`
	C       []CourierView `json:"c"`
	O       []OrderView   `json:"o"`
	Closed  []int         `json:"closed"`
	Rain    []int         `json:"rain"`
	Offline []int         `json:"offline"`
	Dec     []Decision    `json:"dec"`
	Kpi     Kpi           `json:"kpi"`
	Dig     uint32        `json:"dig"`
}

func bit(b bool) int {
	if b {
		return 1
	}
	return 0
}

func courierView(c *Courier) CourierView {
	return CourierView{c.ID, c.X, c.Y, c.Stage, c.Carry, c.Next, bit(c.Lost)}
}

func (o *Order) View() OrderView {
	return OrderView{o.ID, o.Status, o.Store, o.Drop, o.Placed, o.Ready, o.Promise, o.Eta, o.Risk, o.Courier, bit(o.Pinned), bit(o.Hold)}
}

func (e *Engine) kpi() Kpi {
	s := e.S
	k := Kpi{Delivered: s.Counters.Delivered, OnTime: s.Counters.OnTime, DoorMs: s.Counters.DoorMs}
	for _, o := range s.Orders {
		if o.Status >= Delivered {
			continue
		}
		k.Active++
		if o.Status == Waiting {
			k.Waiting++
		}
		switch o.Risk {
		case 1:
			k.Tight++
		case 2:
			k.Late++
		}
	}
	for _, c := range s.Couriers {
		if c.Lost {
			k.Lost++
		} else if c.Carry == 0 && c.Next == 0 {
			k.Idle++
		}
	}
	return k
}

func zones(l []timed) []int {
	out := make([]int, 0, len(l))
	for _, t := range l {
		out = append(out, t.Z)
	}
	return out
}

// LiveView is the state a screen holds: loaded from a snapshot, moved forward by deltas.
type LiveView struct {
	V                     int
	couriers              map[int]CourierView
	orders                map[int]OrderView
	closed, rain, offline []int
}

func (l *LiveView) Load(s Snapshot) {
	*l = LiveView{V: s.V, couriers: map[int]CourierView{}, orders: map[int]OrderView{}, closed: s.Closed, rain: s.Rain, offline: s.Offline}
	for _, c := range s.C {
		l.couriers[c[0]] = c
	}
	for _, o := range s.O {
		l.orders[o.ID] = o
	}
}

// Apply returns false on a gap or a digest mismatch: the caller must ask for a snapshot.
func (l *LiveView) Apply(d *Delta) bool {
	if d.V <= l.V {
		return true
	}
	if d.V != l.V+1 {
		return false
	}
	l.V = d.V
	for _, c := range d.C {
		l.couriers[c[0]] = c
	}
	for _, o := range d.O {
		l.orders[o.ID] = o
	}
	for _, id := range d.Gone {
		delete(l.orders, id)
	}
	if d.Closed != nil {
		l.closed, l.rain, l.offline = *d.Closed, *d.Rain, *d.Offline
	}
	return d.Dig == nil || *d.Dig == l.Digest()
}

func (l *LiveView) Digest() uint32 {
	h := uint32(0x811c9dc5)
	mix := func(n int) { h = (h ^ uint32(n)) * 16777619 }
	for _, id := range slices.Sorted(maps.Keys(l.couriers)) {
		for _, v := range l.couriers[id] {
			mix(v)
		}
	}
	for _, id := range slices.Sorted(maps.Keys(l.orders)) {
		o := l.orders[id]
		for _, v := range []int{o.ID, o.S, o.St, o.D, o.T, o.R, o.P, o.E, o.K, o.C, o.N, o.H} {
			mix(v)
		}
	}
	for _, x := range [][]int{l.closed, l.rain, l.offline} {
		mix(-1)
		for _, v := range x {
			mix(v)
		}
	}
	return h
}

func (l *LiveView) snapshot(k Kpi, dec []Decision) Snapshot {
	s := Snapshot{V: l.V, C: []CourierView{}, O: []OrderView{}, Closed: l.closed, Rain: l.rain, Offline: l.offline, Dec: append([]Decision{}, dec...), Kpi: k, Dig: l.Digest()}
	for _, id := range slices.Sorted(maps.Keys(l.couriers)) {
		s.C = append(s.C, l.couriers[id])
	}
	for _, id := range slices.Sorted(maps.Keys(l.orders)) {
		s.O = append(s.O, l.orders[id])
	}
	return s
}

const (
	digestEvery  = 8
	keepDeltas   = 1800
	keyEvery     = 60
	resumeWindow = 400
)

type Mark struct {
	V    int    `json:"v"`
	Kind string `json:"kind"`
	Ref  int    `json:"ref"`
}

// Feed turns each engine step into a delta and keeps enough history for reconnects and replay.
type Feed struct {
	e      *Engine
	Live   LiveView
	deltas []*Delta
	keys   []Snapshot
	marks  []Mark
}

func NewFeed(e *Engine) *Feed {
	f, s := &Feed{e: e, marks: []Mark{}}, e.S
	snap := Snapshot{V: s.Tick, Closed: append([]int{}, s.Closed...), Rain: zones(s.Rain), Offline: zones(s.Offline)}
	for i := range s.Couriers {
		snap.C = append(snap.C, courierView(&s.Couriers[i]))
	}
	for _, o := range s.Orders {
		snap.O = append(snap.O, o.View())
	}
	f.Live.Load(snap)
	f.keys = append(f.keys, f.Now())
	return f
}

func (f *Feed) recent() []Decision { d := f.e.S.Decisions; return d[max(0, len(d)-60):] }

// Now is the current state in full.
func (f *Feed) Now() Snapshot { return f.Live.snapshot(f.e.kpi(), f.recent()) }

// Capture must be called once after every engine step.
func (f *Feed) Capture() *Delta {
	e, s := f.e, f.e.S
	d := &Delta{V: s.Tick, C: []CourierView{}, O: []OrderView{}, Gone: append([]int{}, e.goneO...), Dec: append([]Decision{}, e.newDec...), Kpi: e.kpi()}
	for _, id := range slices.Sorted(maps.Keys(e.touchedC)) {
		d.C = append(d.C, courierView(&s.Couriers[id-1]))
	}
	for _, id := range slices.Sorted(maps.Keys(e.touchedO)) {
		d.O = append(d.O, e.byID[id].View())
	}
	if e.control {
		closed, rain, off := append([]int{}, s.Closed...), zones(s.Rain), zones(s.Offline)
		if len(closed) > len(f.Live.closed) {
			f.marks = append(f.marks, Mark{d.V, "closure", closed[len(closed)-1]})
		}
		for _, z := range rain {
			if !slices.Contains(f.Live.rain, z) {
				f.marks = append(f.marks, Mark{d.V, "rain", z})
			}
		}
		for _, z := range off {
			if !slices.Contains(f.Live.offline, z) {
				f.marks = append(f.marks, Mark{d.V, "outage", z})
			}
		}
		d.Closed, d.Rain, d.Offline = &closed, &rain, &off
	}
	f.Live.Apply(d)
	if d.V%digestEvery == 0 {
		h := f.Live.Digest()
		d.Dig = &h
	}
	f.deltas = append(f.deltas, d)
	if d.V%keyEvery == 0 {
		f.keys = append(f.keys, f.Live.snapshot(d.Kpi, f.recent()))
	}
	if len(f.deltas) > keepDeltas {
		f.deltas = f.deltas[1:]
	}
	for len(f.keys) > 1 && f.keys[0].V < f.deltas[0].V-1 {
		f.keys = f.keys[1:]
	}
	for len(f.marks) > 0 && f.marks[0].V < f.keys[0].V {
		f.marks = f.marks[1:]
	}
	return d
}

// Since returns the deltas after v; ok is false when the gap is too old and a snapshot is needed.
func (f *Feed) Since(v int) (d []*Delta, ok bool) {
	switch {
	case v > f.Live.V || f.Live.V-v > resumeWindow:
		return nil, false
	case v == f.Live.V:
		return []*Delta{}, true
	case len(f.deltas) == 0 || v < f.deltas[0].V-1:
		return nil, false
	}
	return f.deltas[v+1-f.deltas[0].V:], true
}

type Replay struct {
	Key    Snapshot `json:"key"`
	Deltas []*Delta `json:"deltas"`
}

func (f *Feed) Replay(v, n int) Replay {
	r := Replay{Key: f.keys[0], Deltas: []*Delta{}}
	for _, k := range f.keys {
		if k.V <= v {
			r.Key = k
		}
	}
	if len(f.deltas) > 0 {
		at := min(len(f.deltas), max(0, r.Key.V+1-f.deltas[0].V))
		r.Deltas = append(r.Deltas, f.deltas[at:min(len(f.deltas), at+n)]...)
	}
	return r
}

type ReplayIndex struct {
	From   int     `json:"from"`
	To     int     `json:"to"`
	Marks  []Mark  `json:"marks"`
	Series [][]int `json:"series"`
}

func (f *Feed) Index() ReplayIndex {
	r := ReplayIndex{From: f.keys[0].V, To: f.Live.V, Marks: append([]Mark{}, f.marks...), Series: [][]int{}}
	for _, d := range f.deltas {
		if d.V%10 == 0 {
			r.Series = append(r.Series, []int{d.V, d.Kpi.Active, d.Kpi.Tight, d.Kpi.Late, d.Kpi.Waiting})
		}
	}
	return r
}
