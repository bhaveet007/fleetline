package fleet

import "sort"

// Grid is a uniform spatial index: moves are O(1), nearest searches widen ring by ring.
type Grid struct {
	cell, cols, rows int
	cells            [][]int
	where, x, y      []int
}

func NewGrid(width, height, cell, capacity int) *Grid {
	g := &Grid{cell: cell, cols: width/cell + 1, rows: height/cell + 1}
	g.cells = make([][]int, g.cols*g.rows)
	g.where, g.x, g.y = make([]int, capacity), make([]int, capacity), make([]int, capacity)
	for i := range g.where {
		g.where[i] = -1
	}
	return g
}

func (g *Grid) col(x int) int { return min(g.cols-1, max(0, x/g.cell)) }
func (g *Grid) row(y int) int { return min(g.rows-1, max(0, y/g.cell)) }

func (g *Grid) Set(id, x, y int) {
	g.x[id], g.y[id] = x, y
	c, old := g.row(y)*g.cols+g.col(x), g.where[id]
	if c == old {
		return
	}
	if old >= 0 {
		l := g.cells[old]
		for i, v := range l {
			if v == id {
				g.cells[old] = append(l[:i], l[i+1:]...)
				break
			}
		}
	}
	g.cells[c] = append(g.cells[c], id)
	g.where[id] = c
}

func abs(x int) int {
	if x < 0 {
		return -x
	}
	return x
}

// Nearest returns up to k ids accepted by ok, nearest first, ties by id.
func (g *Grid) Nearest(x, y, k int, ok func(int) bool) []int {
	cx, cy := g.col(x), g.row(y)
	px, py := min(g.cols*g.cell-1, max(0, x)), min(g.rows*g.cell-1, max(0, y))
	slack := max(abs(px-x), abs(py-y))
	var found []item
	order := func() {
		sort.Slice(found, func(i, j int) bool {
			return found[i].k < found[j].k || (found[i].k == found[j].k && found[i].v < found[j].v)
		})
	}
	for r := 0; r <= max(g.cols, g.rows); r++ {
		for j := max(0, cy-r); j <= min(g.rows-1, cy+r); j++ {
			step := 1
			if j != cy-r && j != cy+r {
				step = 2 * r
			}
			for i := cx - r; i <= cx+r; i += max(1, step) {
				if i < 0 || i >= g.cols {
					continue
				}
				for _, id := range g.cells[j*g.cols+i] {
					if ok(id) {
						dx, dy := g.x[id]-x, g.y[id]-y
						found = append(found, item{dx*dx + dy*dy, id})
					}
				}
			}
		}
		if len(found) >= k {
			order()
			if safe := r*g.cell - slack; safe > 0 && found[k-1].k <= safe*safe {
				break
			}
		}
	}
	order()
	out := make([]int, 0, k)
	for i := 0; i < len(found) && i < k; i++ {
		out = append(out, found[i].v)
	}
	return out
}
