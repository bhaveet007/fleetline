package fleet

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"testing"
)

func load(t testing.TB) *City {
	t.Helper()
	raw, err := os.ReadFile("../../shared/city.json")
	if err != nil {
		t.Fatal(err)
	}
	c, err := ParseCity(raw)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

type vectors struct {
	Random []uint32
	Routes []struct {
		From, To, Ms, Edges int
		Hash                uint32
	}
	Nearest []struct {
		X, Y int
		Ids  []int
	}
	Matches []struct {
		N, M                 int
		Cost, Best           []int
		BestCost, GreedyCost int
	}
	Scenario struct {
		Seed, Demand, Ticks, Every int
		Steps                      []struct {
			Tick     int
			Role, ID string
			Cmd      Command
		}
		Results  []string
		Digests  []uint32
		Counters Counters
	}
}

func loadVectors(t *testing.T) (v vectors) {
	raw, err := os.ReadFile("../../shared/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestVectorsRandom(t *testing.T) {
	r := Rng{12345}
	for i, want := range loadVectors(t).Random {
		if got := r.Next(); got != want {
			t.Fatalf("draw %d: got %d want %d", i, got, want)
		}
	}
}

func TestVectorsRoutes(t *testing.T) {
	c := load(t)
	g := BuildGraph(c)
	r := NewRouter(g, nil, 8)
	for i, w := range loadVectors(t).Routes {
		if i == 30 {
			for _, e := range append(slices.Clone(c.Bridges[:3]), 100, 200, 300) {
				r.SetCost(e, Inf)
			}
		}
		edges, ms, ok := r.Route(w.From, w.To)
		if !ok {
			ms = -1
		}
		h := uint32(0x811c9dc5)
		for _, e := range edges {
			h = (h ^ uint32(e)) * 16777619
		}
		if ms != w.Ms || len(edges) != w.Edges || h != w.Hash {
			t.Fatalf("route %d: got %d ms over %d roads (%d), want %+v", i, ms, len(edges), h, w)
		}
	}
}

func TestVectorsNearest(t *testing.T) {
	c, q := load(t), Rng{7}
	idx := NewGrid(c.Width, c.Height, 6000, 301)
	for id := 1; id <= 300; id++ {
		x := q.Below(c.Width)
		idx.Set(id, x, q.Below(c.Height))
	}
	for i, w := range loadVectors(t).Nearest {
		if got := idx.Nearest(w.X, w.Y, 8, func(id int) bool { return id%3 != 0 }); !slices.Equal(got, w.Ids) {
			t.Fatalf("query %d: got %v want %v", i, got, w.Ids)
		}
	}
}

func TestVectorsMatching(t *testing.T) {
	for i, w := range loadVectors(t).Matches {
		best := MinCostMatch(w.N, w.M, w.Cost)
		if !slices.Equal(best, w.Best) || TotalCost(w.M, w.Cost, best) != w.BestCost || TotalCost(w.M, w.Cost, GreedyMatch(w.N, w.M, w.Cost)) != w.GreedyCost {
			t.Fatalf("matrix %d differs", i)
		}
	}
}

// Twenty minutes of city time with closures, rain, outages, crashes and a burst must match the
// TypeScript engine state for state.
func TestVectorsScenario(t *testing.T) {
	v := loadVectors(t).Scenario
	c := load(t)
	e := NewEngine(c, NewState(c, v.Seed, 220, v.Demand))
	f := NewFeed(e)
	var results []string
	for tick := 1; tick <= v.Ticks; tick++ {
		var cmds []Request
		for _, s := range v.Steps {
			if s.Tick == tick {
				cmds = append(cmds, Request{s.ID, Session{s.Role, s.Role + "1"}, s.Cmd})
			}
		}
		for _, r := range e.Step(cmds) {
			if r.OK {
				results = append(results, "ok:"+itoa(r.Affected))
			} else {
				results = append(results, r.Code)
			}
		}
		f.Capture()
		if tick%v.Every == 0 {
			if got, want := f.Live.Digest(), v.Digests[tick/v.Every-1]; got != want {
				t.Fatalf("second %d: state digest %d, want %d", tick, got, want)
			}
		}
	}
	if !slices.Equal(results, v.Results) {
		t.Fatalf("results %v\nwant %v", results, v.Results)
	}
	if e.S.Counters != v.Counters {
		t.Fatalf("counters %+v\nwant %+v", e.S.Counters, v.Counters)
	}
}

func itoa(n int) string { b, _ := json.Marshal(n); return string(b) }

func TestStateSurvivesJSON(t *testing.T) {
	c := load(t)
	a := NewEngine(c, NewState(c, 9, 220, 520))
	for range 700 {
		a.Step(nil)
	}
	raw, err := json.Marshal(a.S)
	if err != nil {
		t.Fatal(err)
	}
	var s State
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatal(err)
	}
	b := NewEngine(c, &s)
	for range 500 {
		a.Step(nil)
		b.Step(nil)
	}
	if NewFeed(a).Live.Digest() != NewFeed(b).Live.Digest() || !reflect.DeepEqual(a.S.Counters, b.S.Counters) {
		t.Fatal("a restored engine went a different way")
	}
}

func BenchmarkStep(b *testing.B) {
	c := load(b)
	e := NewEngine(c, NewState(c, 7, 220, 520))
	f := NewFeed(e)
	for range 900 {
		e.Step(nil)
		f.Capture()
	}
	for b.Loop() {
		e.Step(nil)
		f.Capture()
	}
}
