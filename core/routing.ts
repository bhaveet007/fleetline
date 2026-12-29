import { INF, type Graph } from "./city.ts";

/** Binary heap ordered by (key, node). The total order makes every search deterministic. */
class Heap {
  k: number[] = []; v: number[] = [];
  get size() { return this.k.length; }
  clear() { this.k.length = 0; this.v.length = 0; }
  private less(i: number, j: number) { return this.k[i]! < this.k[j]! || (this.k[i] === this.k[j] && this.v[i]! < this.v[j]!); }
  private swap(i: number, j: number) {
    const a = this.k[i]!, b = this.v[i]!;
    this.k[i] = this.k[j]!; this.v[i] = this.v[j]!; this.k[j] = a; this.v[j] = b;
  }
  push(k: number, v: number) {
    let i = this.k.push(k) - 1; this.v.push(v);
    while (i > 0) { const p = (i - 1) >> 1; if (!this.less(i, p)) break; this.swap(i, p); i = p; }
  }
  pop(): [number, number] {
    const k = this.k[0]!, v = this.v[0]!, n = this.k.length - 1;
    this.swap(0, n); this.k.pop(); this.v.pop();
    for (let i = 0; ;) {
      const l = 2 * i + 1, r = l + 1; let s = i;
      if (l < n && this.less(l, s)) s = l;
      if (r < n && this.less(r, s)) s = r;
      if (s === i) return [k, v];
      this.swap(i, s); i = s;
    }
  }
}

export interface Table { dist: Int32Array; via: Int32Array; stale: boolean }

export type SearchMode = "dijkstra" | "alt";
export interface Route { edges: number[]; ms: number; settled: number }

/**
 * Shortest paths over the road graph.
 * - Point to point: A* with landmark (ALT) lower bounds. Landmark distances are measured on the
 *   free-flow graph; rain and closures only make roads slower, so the bounds stay valid and nothing
 *   has to be rebuilt when the dispatcher closes a road. (A contraction hierarchy would.)
 * - Store to everywhere: a Dijkstra table per store, refreshed only when a change can affect it.
 */
export class Router {
  readonly g: Graph;
  private heap = new Heap();
  private dist: Int32Array; private from: Int32Array; private seen: Int32Array; private stamp = 0;
  private landmarks: Int32Array[] = [];
  readonly tables: Table[];
  private roots: number[];

  constructor(g: Graph, roots: number[], landmarks = 8) {
    this.g = g; this.roots = roots;
    this.dist = new Int32Array(g.n); this.from = new Int32Array(g.n); this.seen = new Int32Array(g.n);
    this.tables = roots.map(() => ({ dist: new Int32Array(g.n), via: new Int32Array(g.n), stale: true }));
    // Farthest-point landmarks: each new one is the node farthest from those already chosen.
    const near = new Int32Array(g.n).fill(INF);
    let next = 0;
    for (let l = 0; l < landmarks; l++) {
      const d = new Int32Array(g.n);
      this.fill(next, g.base, d, null);
      this.landmarks.push(d);
      let best = -1;
      for (let i = 0; i < g.n; i++) { if (d[i]! < near[i]!) near[i] = d[i]!; if (near[i]! > best) { best = near[i]!; next = i; } }
    }
  }

  private fill(root: number, cost: Int32Array, dist: Int32Array, via: Int32Array | null) {
    const { head, adjEdge, adjNode } = this.g, h = this.heap;
    dist.fill(INF); via?.fill(-1); dist[root] = 0; h.clear(); h.push(0, root);
    while (h.size) {
      const [d, u] = h.pop();
      if (d > dist[u]!) continue;
      for (let i = head[u]!; i < head[u + 1]!; i++) {
        const e = adjEdge[i]!, c = cost[e]!;
        if (c >= INF) continue;
        const v = adjNode[i]!, nd = d + c;
        if (nd < dist[v]!) { dist[v] = nd; if (via) via[v] = e; h.push(nd, v); }
      }
    }
  }

  /** Travel times from store i to every node on the roads as they are now. */
  table(i: number): Int32Array {
    const t = this.tables[i]!;
    if (t.stale) { this.fill(this.roots[i]!, this.g.cost, t.dist, t.via); t.stale = false; }
    return t.dist;
  }

  /** Change one edge's cost and mark only the tables it can affect. Returns how many. */
  setCost(e: number, cost: number): number {
    const { a, b } = this.g, old = this.g.cost[e]!;
    if (old === cost) return 0;
    this.g.cost[e] = cost;
    const u = a[e]!, v = b[e]!; let n = 0;
    for (const t of this.tables) {
      if (t.stale) continue;
      const hit = cost > old ? t.via[u] === e || t.via[v] === e
        : t.dist[u]! + cost < t.dist[v]! || t.dist[v]! + cost < t.dist[u]!;
      if (hit) { t.stale = true; n++; }
    }
    return n;
  }

  route(src: number, dst: number, mode: SearchMode = "alt"): Route | null {
    const { head, adjEdge, adjNode, cost } = this.g, { heap: h, dist, from, seen } = this;
    const lms = mode === "alt" ? this.landmarks : [];
    const bound = (v: number) => {
      let m = 0;
      for (const l of lms) { const d = l[v]! - l[dst]!; const x = d < 0 ? -d : d; if (x > m) m = x; }
      return m;
    };
    const s = ++this.stamp; let settled = 0;
    h.clear(); dist[src] = 0; from[src] = -1; seen[src] = s; h.push(bound(src), src);
    while (h.size) {
      const [f, u] = h.pop(), d = dist[u]!;
      if (f > d + bound(u)) continue;
      settled++;
      if (u === dst) {
        const edges: number[] = [];
        for (let v = dst; v !== src;) { const e = from[v]!; edges.push(e); v = this.g.a[e] === v ? this.g.b[e]! : this.g.a[e]!; }
        return { edges: edges.reverse(), ms: d, settled };
      }
      for (let i = head[u]!; i < head[u + 1]!; i++) {
        const e = adjEdge[i]!, c = cost[e]!;
        if (c >= INF) continue;
        const v = adjNode[i]!, nd = d + c;
        if (seen[v] !== s || nd < dist[v]!) { seen[v] = s; dist[v] = nd; from[v] = e; h.push(nd + bound(v), v); }
      }
    }
    return null;
  }
}
