package fleet

import "slices"

// Samples is a sliding window of real timings in ms; percentiles are read from the samples.
type Samples struct {
	buf []float64
	n   int
}

func (s *Samples) add(ms float64) { s.buf[s.n%len(s.buf)] = ms; s.n++ }
func (s *Samples) Count() int     { return min(s.n, len(s.buf)) }
func (s *Samples) Quantiles(qs ...float64) []float64 {
	out, c := make([]float64, len(qs)), s.Count()
	if c == 0 {
		return out
	}
	a := slices.Clone(s.buf[:c])
	slices.Sort(a)
	for i, q := range qs {
		out[i] = a[min(c-1, int(q*float64(c)))]
	}
	return out
}

type LastBatch struct {
	Orders  int     `json:"orders"`
	Riders  int     `json:"riders"`
	Greedy  int     `json:"greedy"`
	Match   int     `json:"match"`
	Ms      float64 `json:"ms"`
	Changed int     `json:"changed"`
}

type Meter struct {
	Latency, Batch, Step Samples
	Last                 LastBatch
}

func newMeter() Meter {
	return Meter{Latency: Samples{buf: make([]float64, 2048)}, Batch: Samples{buf: make([]float64, 256)}, Step: Samples{buf: make([]float64, 256)}}
}
