/** Sliding window of real timings in ms. Percentiles are read from the samples, not estimated. */
export class Samples {
  private buf: Float64Array; private n = 0;
  constructor(size: number) { this.buf = new Float64Array(size); }
  add(ms: number) { this.buf[this.n++ % this.buf.length] = ms; }
  get count() { return Math.min(this.n, this.buf.length); }
  quantiles(qs: number[]): number[] {
    const c = this.count; if (!c) return qs.map(() => 0);
    const a = this.buf.slice(0, c).sort();
    return qs.map((q) => a[Math.min(c - 1, Math.floor(q * c))]!);
  }
}
export class Meter {
  latency = new Samples(2048); batch = new Samples(256); step = new Samples(256);
  last = { orders: 0, riders: 0, greedy: 0, match: 0, ms: 0, changed: 0 };
}
