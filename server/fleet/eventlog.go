package fleet

const (
	Partitions     = 12
	sessionTimeout = 8
	commitEvery    = 5
	chunk          = 8
)

type Partition struct {
	Base int  `json:"base"`
	Ev   []Ev `json:"ev"`
}

func (p *Partition) end() int { return p.Base + len(p.Ev) }

type Log struct {
	Parts []Partition `json:"parts"`
}

func newLog() Log                    { return Log{Parts: make([]Partition, Partitions)} }
func (l *Log) append(key int, ev Ev) { p := &l.Parts[key%Partitions]; p.Ev = append(p.Ev, ev) }

type Worker struct {
	ID     int  `json:"id"`
	Alive  bool `json:"alive"`
	DeadAt int  `json:"deadAt"`
}

// Group is a consumer group: partitions are shared among live workers, and each partition has a
// read position and a committed position.
type Group struct {
	Name        string   `json:"name"`
	Budget      int      `json:"budget"`
	Workers     []Worker `json:"workers"`
	Owner       []int    `json:"owner"`
	Pos         []int    `json:"pos"`
	Committed   []int    `json:"committed"`
	Rebalances  int      `json:"rebalances"`
	Redelivered int      `json:"redelivered"`
}

func newGroup(name string, workers, budget int) Group {
	g := Group{Name: name, Budget: budget, Owner: make([]int, Partitions), Pos: make([]int, Partitions), Committed: make([]int, Partitions)}
	for i := range workers {
		g.Workers = append(g.Workers, Worker{ID: i + 1, Alive: true})
	}
	g.share()
	return g
}

func (g *Group) worker(id int) *Worker {
	for i := range g.Workers {
		if g.Workers[i].ID == id {
			return &g.Workers[i]
		}
	}
	return nil
}

func (g *Group) share() {
	var live []int
	for _, w := range g.Workers {
		if w.Alive {
			live = append(live, w.ID)
		}
	}
	for p := range g.Owner {
		g.Owner[p] = 0
		if len(live) > 0 {
			g.Owner[p] = live[p%len(live)]
		}
	}
}

// rebalance hands partitions out again. A new owner starts at the last commit, so some events arrive twice.
func (g *Group) rebalance() {
	before := append([]int(nil), g.Owner...)
	g.share()
	g.Rebalances++
	for p := range g.Owner {
		if g.Owner[p] == before[p] {
			continue
		}
		if w := g.worker(before[p]); w != nil && w.Alive {
			g.Committed[p] = g.Pos[p]
		}
		g.Redelivered += g.Pos[p] - g.Committed[p]
		g.Pos[p] = g.Committed[p]
	}
}

func (g *Group) stop(id, tick int) {
	if w := g.worker(id); w != nil && w.Alive {
		w.Alive, w.DeadAt = false, tick
	}
}

func (g *Group) start(id int) {
	if w := g.worker(id); w != nil && !w.Alive {
		w.Alive = true
		g.rebalance()
	}
}

func (g *Group) poll(l *Log, tick int, apply func(Ev)) {
	for _, w := range g.Workers {
		if !w.Alive && tick-w.DeadAt == sessionTimeout {
			g.rebalance()
			break
		}
	}
	for _, w := range g.Workers {
		if !w.Alive {
			continue
		}
		left, idle := g.Budget, 0
		for k := tick % Partitions; left > 0 && idle < Partitions; k = (k + 1) % Partitions {
			p := &l.Parts[k]
			n := min(chunk, left, p.end()-g.Pos[k])
			if g.Owner[k] != w.ID || n <= 0 {
				idle++
				continue
			}
			idle = 0
			for i := range n {
				apply(p.Ev[g.Pos[k]-p.Base+i])
			}
			g.Pos[k] += n
			left -= n
		}
	}
	if tick%commitEvery == 0 {
		for p := range g.Owner {
			if w := g.worker(g.Owner[p]); w != nil && w.Alive {
				g.Committed[p] = g.Pos[p]
			}
		}
	}
}

func (l *Log) lagOf(g *Group, p int) int { return l.Parts[p].end() - g.Pos[p] }
func (l *Log) lag(g *Group) (s int) {
	for p := range l.Parts {
		s += l.lagOf(g, p)
	}
	return s
}

// trim drops events that every group has committed.
func (l *Log) trim(groups ...*Group) {
	for i := range l.Parts {
		p, keep := &l.Parts[i], groups[0].Committed[i]
		for _, g := range groups {
			keep = min(keep, g.Committed[i])
		}
		if keep > p.Base {
			p.Ev = append([]Ev(nil), p.Ev[keep-p.Base:]...)
			p.Base = keep
		}
	}
}
