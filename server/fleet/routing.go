package fleet

type item struct{ k, v int }

// heap is ordered by (key, node), a total order, so every search is deterministic.
type heap []item

func (h heap) less(i, j int) bool { return h[i].k < h[j].k || (h[i].k == h[j].k && h[i].v < h[j].v) }
func (h *heap) push(k, v int) {
	*h = append(*h, item{k, v})
	a := *h
	for i := len(a) - 1; i > 0; {
		p := (i - 1) / 2
		if !a.less(i, p) {
			break
		}
		a[i], a[p] = a[p], a[i]
		i = p
	}
}
func (h *heap) pop() item {
	a := *h
	top, n := a[0], len(a)-1
	a[0] = a[n]
	a = a[:n]
	*h = a
	for i := 0; ; {
		l, r, s := 2*i+1, 2*i+2, i
		if l < n && a.less(l, s) {
			s = l
		}
		if r < n && a.less(r, s) {
			s = r
		}
		if s == i {
			return top
		}
		a[i], a[s] = a[s], a[i]
		i = s
	}
}

type table struct {
	dist, via []int
	stale     bool
}

// Router answers point-to-point queries with A* over landmark bounds, and keeps one travel-time
// table per store that is rebuilt only when a road change can affect it.
type Router struct {
	G          *Graph
	roots      []int
	tables     []table
	landmarks  [][]int
	heap       heap
	dist, from []int
	seen       []int
	stamp      int
}

func NewRouter(g *Graph, roots []int, landmarks int) *Router {
	r := &Router{G: g, roots: roots, dist: make([]int, g.N), from: make([]int, g.N), seen: make([]int, g.N)}
	for range roots {
		r.tables = append(r.tables, table{make([]int, g.N), make([]int, g.N), true})
	}
	near := make([]int, g.N)
	for i := range near {
		near[i] = Inf
	}
	next := 0
	for range landmarks {
		d := make([]int, g.N)
		r.fill(next, g.Base, d, nil)
		r.landmarks = append(r.landmarks, d)
		best := -1
		for i, x := range d {
			near[i] = min(near[i], x)
			if near[i] > best {
				best, next = near[i], i
			}
		}
	}
	return r
}

func (r *Router) fill(root int, cost, dist, via []int) {
	g := r.G
	for i := range dist {
		dist[i] = Inf
	}
	for i := range via {
		via[i] = -1
	}
	dist[root] = 0
	h := r.heap[:0]
	h.push(0, root)
	for len(h) > 0 {
		it := h.pop()
		if it.k > dist[it.v] {
			continue
		}
		for i := g.Head[it.v]; i < g.Head[it.v+1]; i++ {
			e := g.AdjEdge[i]
			if cost[e] >= Inf {
				continue
			}
			v, nd := g.AdjNode[i], it.k+cost[e]
			if nd < dist[v] {
				dist[v] = nd
				if via != nil {
					via[v] = e
				}
				h.push(nd, v)
			}
		}
	}
	r.heap = h
}

// Table gives travel times from store i to every node on the roads as they are now.
func (r *Router) Table(i int) []int {
	t := &r.tables[i]
	if t.stale {
		r.fill(r.roots[i], r.G.Cost, t.dist, t.via)
		t.stale = false
	}
	return t.dist
}

func (r *Router) SetCost(e, cost int) {
	old := r.G.Cost[e]
	if old == cost {
		return
	}
	r.G.Cost[e] = cost
	u, v := r.G.A[e], r.G.B[e]
	for i := range r.tables {
		t := &r.tables[i]
		if t.stale {
			continue
		}
		if cost > old {
			t.stale = t.via[u] == e || t.via[v] == e
		} else {
			t.stale = t.dist[u]+cost < t.dist[v] || t.dist[v]+cost < t.dist[u]
		}
	}
}

func (r *Router) bound(v, dst int) int {
	m := 0
	for _, l := range r.landmarks {
		d := l[v] - l[dst]
		if d < 0 {
			d = -d
		}
		m = max(m, d)
	}
	return m
}

// Route returns the edges and travel time from src to dst; ok is false when there is no way through.
func (r *Router) Route(src, dst int) (edges []int, ms int, ok bool) {
	g := r.G
	r.stamp++
	s := r.stamp
	h := r.heap[:0]
	defer func() { r.heap = h }()
	r.dist[src], r.from[src], r.seen[src] = 0, -1, s
	h.push(r.bound(src, dst), src)
	for len(h) > 0 {
		it := h.pop()
		u, d := it.v, r.dist[it.v]
		if it.k > d+r.bound(u, dst) {
			continue
		}
		if u == dst {
			for v := dst; v != src; {
				e := r.from[v]
				edges = append(edges, e)
				v = g.other(e, v)
			}
			for i, j := 0, len(edges)-1; i < j; i, j = i+1, j-1 {
				edges[i], edges[j] = edges[j], edges[i]
			}
			return edges, d, true
		}
		for i := g.Head[u]; i < g.Head[u+1]; i++ {
			e := g.AdjEdge[i]
			if g.Cost[e] >= Inf {
				continue
			}
			v, nd := g.AdjNode[i], d+g.Cost[e]
			if r.seen[v] != s || nd < r.dist[v] {
				r.seen[v], r.dist[v], r.from[v] = s, nd, e
				h.push(nd+r.bound(v, dst), v)
			}
		}
	}
	return nil, 0, false
}
