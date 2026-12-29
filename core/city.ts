export interface City {
  name: string; width: number; height: number;
  /** x0,y0,x1,y1... in decimetres */
  nodes: number[]; nodeZone: number[];
  /** [nodeA, nodeB, length in dm, class 0 local / 1 collector / 2 arterial, name id] */
  edges: [number, number, number, number, number][];
  bridges: number[]; names: string[];
  stores: { node: number; name: string }[];
  couriers: string[];
  zones: { name: string; cells: number[][] }[];
  blocks: number[][]; river: number[]; coast: number[];
}

/** Truncating integer division, the same as Go's. */
export const idiv = (a: number, b: number): number => Math.trunc(a / b);

export const INF = 1_000_000_000;
/** Metres per second for each road class. */
export const SPEED = [6, 8, 12] as const;

export interface Graph {
  n: number; m: number;
  a: Int32Array; b: Int32Array; zone: Int32Array;
  /** Free-flow travel time per edge in ms. Never changes. */
  base: Int32Array;
  /** Current travel time: rain multiplies it, a closure makes it INF. */
  cost: Int32Array;
  head: Int32Array; adjEdge: Int32Array; adjNode: Int32Array;
}

export function buildGraph(city: City): Graph {
  const n = city.nodes.length / 2, m = city.edges.length;
  const a = new Int32Array(m), b = new Int32Array(m), base = new Int32Array(m), zone = new Int32Array(m);
  const head = new Int32Array(n + 1);
  city.edges.forEach(([u, v, len, cls], e) => {
    a[e] = u; b[e] = v; zone[e] = city.nodeZone[u]!;
    base[e] = Math.max(1, idiv(len * 100, SPEED[cls]!));
    head[u + 1]!++; head[v + 1]!++;
  });
  for (let i = 0; i < n; i++) head[i + 1]! += head[i]!;
  const at = head.slice(), adjEdge = new Int32Array(2 * m), adjNode = new Int32Array(2 * m);
  for (let e = 0; e < m; e++) {
    adjEdge[at[a[e]!]!] = e; adjNode[at[a[e]!]!++] = b[e]!;
    adjEdge[at[b[e]!]!] = e; adjNode[at[b[e]!]!++] = a[e]!;
  }
  return { n, m, a, b, zone, base, cost: base.slice(), head, adjEdge, adjNode };
}
