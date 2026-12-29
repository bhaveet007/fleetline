// Package fleet is the dispatch engine. It implements the same rules as core/ in TypeScript;
// both are checked against shared/vectors.json.
package fleet

import (
	"encoding/json"
	"fmt"
)

type City struct {
	Name     string   `json:"name"`
	Width    int      `json:"width"`
	Height   int      `json:"height"`
	Nodes    []int    `json:"nodes"`
	NodeZone []int    `json:"nodeZone"`
	Edges    [][5]int `json:"edges"`
	Bridges  []int    `json:"bridges"`
	Names    []string `json:"names"`
	Stores   []Store  `json:"stores"`
	Couriers []string `json:"couriers"`
	Zones    []struct {
		Name string `json:"name"`
	} `json:"zones"`
}

type Store struct {
	Node int    `json:"node"`
	Name string `json:"name"`
}

func ParseCity(raw []byte) (*City, error) {
	var c City
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, fmt.Errorf("city: %w", err)
	}
	if len(c.Nodes) == 0 || len(c.Edges) == 0 || len(c.Stores) == 0 {
		return nil, fmt.Errorf("city: no roads or stores")
	}
	return &c, nil
}

// Inf marks a road or place that can't be reached.
const Inf = 1_000_000_000

var speed = [3]int{6, 8, 12} // metres per second by road class

type Graph struct {
	N, M             int
	A, B, Zone       []int
	Base, Cost       []int // ms; Base never changes, Cost follows rain and closures
	Head             []int
	AdjEdge, AdjNode []int
}

func BuildGraph(c *City) *Graph {
	n, m := len(c.Nodes)/2, len(c.Edges)
	g := &Graph{N: n, M: m, A: make([]int, m), B: make([]int, m), Zone: make([]int, m), Base: make([]int, m),
		Head: make([]int, n+1), AdjEdge: make([]int, 2*m), AdjNode: make([]int, 2*m)}
	for e, x := range c.Edges {
		g.A[e], g.B[e], g.Zone[e] = x[0], x[1], c.NodeZone[x[0]]
		g.Base[e] = max(1, x[2]*100/speed[x[3]])
		g.Head[x[0]+1]++
		g.Head[x[1]+1]++
	}
	for i := 0; i < n; i++ {
		g.Head[i+1] += g.Head[i]
	}
	at := append([]int(nil), g.Head...)
	for e := 0; e < m; e++ {
		a, b := g.A[e], g.B[e]
		g.AdjEdge[at[a]], g.AdjNode[at[a]] = e, b
		at[a]++
		g.AdjEdge[at[b]], g.AdjNode[at[b]] = e, a
		at[b]++
	}
	g.Cost = append([]int(nil), g.Base...)
	return g
}

func (g *Graph) other(e, node int) int {
	if g.A[e] == node {
		return g.B[e]
	}
	return g.A[e]
}

// Rng is a small seeded generator; the TypeScript version gives the same stream.
type Rng struct {
	S uint32 `json:"s"`
}

func (r *Rng) Next() uint32 {
	r.S += 0x6d2b79f5
	t := r.S
	t = (t ^ t>>15) * (t | 1)
	t ^= t + (t^t>>7)*(t|61)
	return t ^ t>>14
}
func (r *Rng) Below(n int) int          { return int(r.Next() % uint32(n)) }
func (r *Rng) Chance(perMille int) bool { return r.Below(1000) < perMille }
