package fleet

// Forbidden and above means "not allowed".
const Forbidden = 1_000_000_000_000

// MinCostMatch assigns n rows to m >= n columns at the lowest total cost (Hungarian method, O(n²m)).
func MinCostMatch(n, m int, cost []int) []int {
	const big = 1_000_000_000_000_000
	u, v := make([]int, n+1), make([]int, m+1)
	p, way := make([]int, m+1), make([]int, m+1)
	minv, used := make([]int, m+1), make([]bool, m+1)
	for i := 1; i <= n; i++ {
		p[0] = i
		for j := range minv {
			minv[j], used[j] = big, false
		}
		j0 := 0
		for {
			used[j0] = true
			i0, delta, j1 := p[j0], big, 0
			row := cost[(i0-1)*m : i0*m]
			for j := 1; j <= m; j++ {
				if used[j] {
					continue
				}
				if cur := row[j-1] - u[i0] - v[j]; cur < minv[j] {
					minv[j], way[j] = cur, j0
				}
				if minv[j] < delta {
					delta, j1 = minv[j], j
				}
			}
			for j := 0; j <= m; j++ {
				if used[j] {
					u[p[j]] += delta
					v[j] -= delta
				} else {
					minv[j] -= delta
				}
			}
			j0 = j1
			if p[j0] == 0 {
				break
			}
		}
		for j0 != 0 {
			j1 := way[j0]
			p[j0] = p[j1]
			j0 = j1
		}
	}
	out := make([]int, n)
	for j := 1; j <= m; j++ {
		if p[j] != 0 {
			out[p[j]-1] = j - 1
		}
	}
	return out
}

// GreedyMatch is the baseline: rows in order, each takes its cheapest free column.
func GreedyMatch(n, m int, cost []int) []int {
	taken, out := make([]bool, m), make([]int, n)
	for i := range out {
		b := -1
		for j := 0; j < m; j++ {
			if !taken[j] && (b < 0 || cost[i*m+j] < cost[i*m+b]) {
				b = j
			}
		}
		out[i] = b
		taken[b] = true
	}
	return out
}

func TotalCost(m int, cost, pick []int) (s int) {
	for i, j := range pick {
		s += cost[i*m+j]
	}
	return s
}
