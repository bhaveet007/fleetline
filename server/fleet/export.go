package fleet

// Read-only helpers for the HTTP layer.

func (e *Engine) Order(id int) *Order     { return e.byID[id] }
func (e *Engine) Courier(id int) *Courier { return e.courier(id) }

// PathOf is the rider's remaining route as x,y pairs, starting at the next junction.
func (e *Engine) PathOf(id int) []int {
	d, n := &e.S.Devices[id-1], e.City.Nodes
	u := d.Node
	out := []int{n[u*2], n[u*2+1]}
	for _, x := range d.Path {
		u = e.G.other(x, u)
		out = append(out, n[u*2], n[u*2+1])
	}
	return out
}

func (e *Engine) DecisionsFor(id int) []Decision {
	out := []Decision{}
	for _, d := range e.S.Decisions {
		if d.O == id {
			out = append(out, d)
		}
	}
	return out
}

func (e *Engine) TrailOf(id int) []Trail { return append([]Trail{}, e.S.Trails[id]...) }

type PartitionLag struct {
	Lag   int `json:"lag"`
	Owner int `json:"owner"`
}

type Lag struct {
	Dispatch, Timeline, Pending int
	Partitions                  []PartitionLag
}

func (e *Engine) Lag() Lag {
	s := e.S
	l := Lag{Dispatch: s.Log.lag(&s.Dispatch), Timeline: s.Log.lag(&s.Timeline)}
	for p := range s.Log.Parts {
		l.Partitions = append(l.Partitions, PartitionLag{s.Log.lagOf(&s.Dispatch, p), s.Dispatch.Owner[p]})
	}
	for _, x := range s.Pending {
		if x != nil {
			l.Pending++
		}
	}
	return l
}
