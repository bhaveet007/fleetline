import type { City } from "../../../core/city.ts";

export interface Shapes {
  land: Path2D; river: Path2D; blocks: Path2D; parks: Path2D; roads: [Path2D, Path2D, Path2D]; bridges: Path2D;
  zones: Path2D[]; zoneLines: Path2D; labels: { x: number; y: number; text: string }[]; bridgeLabels: { x: number; y: number; text: string }[];
}

const poly = (p: Path2D, a: ArrayLike<number>) => { p.moveTo(a[0]!, a[1]!); for (let i = 2; i < a.length; i += 2) p.lineTo(a[i]!, a[i + 1]!); p.closePath(); };

export function buildShapes(c: City): Shapes {
  const n = c.nodes, land = new Path2D(), river = new Path2D(), blocks = new Path2D(), parks = new Path2D(), far = 400000;
  poly(land, [-far, -far, c.coast[0]!, -far, ...c.coast, c.coast[c.coast.length - 2]!, far, -far, far]);
  poly(river, c.river);
  for (const b of c.blocks) poly(b[0] ? parks : blocks, b.slice(1).flatMap((v) => [n[v * 2]!, n[v * 2 + 1]!]));
  const roads: [Path2D, Path2D, Path2D] = [new Path2D(), new Path2D(), new Path2D()], bridges = new Path2D(), isBridge = new Set(c.bridges);
  c.edges.forEach(([a, b, , cls], i) => {
    for (const p of isBridge.has(i) ? [roads[cls]!, bridges] : [roads[cls]!]) { p.moveTo(n[a * 2]!, n[a * 2 + 1]!); p.lineTo(n[b * 2]!, n[b * 2 + 1]!); }
  });
  const count = new Map<string, number>(), key = (p: number[], i: number) => { const j = (i + 2) % p.length, a = `${p[i]},${p[i + 1]}`, b = `${p[j]},${p[j + 1]}`; return a < b ? `${a};${b}` : `${b};${a}`; };
  const zones = c.zones.map((z) => { const p = new Path2D(); for (const q of z.cells) poly(p, q); return p; });
  // A border is a cell side that only one cell of the zone has.
  const zoneLines = new Path2D();
  for (const z of c.zones) {
    count.clear(); for (const q of z.cells) for (let i = 0; i < q.length; i += 2) count.set(key(q, i), (count.get(key(q, i)) ?? 0) + 1);
    for (const [k, v] of count) if (v === 1) { const [a, b] = k.split(";").map((s) => s.split(",").map(Number)) as [number[], number[]]; zoneLines.moveTo(a[0]!, a[1]!); zoneLines.lineTo(b[0]!, b[1]!); }
  }
  const labels = c.zones.map((z) => {
    let x = 0, y = 0, w = 0;
    for (const q of z.cells) for (let i = 0; i < q.length; i += 2) { x += Math.max(2000, q[i]!); y += Math.min(c.height - 1500, Math.max(1500, q[i + 1]!)); w++; }
    return { x: x / w, y: y / w, text: z.name };
  });
  const bridgeLabels = c.bridges.map((e) => { const [a, b, , , nm] = c.edges[e]!; return { x: (n[a * 2]! + n[b * 2]!) / 2, y: (n[a * 2 + 1]! + n[b * 2 + 1]!) / 2, text: c.names[nm]! }; });
  return { land, river, blocks, parks, roads, bridges, zones, zoneLines, labels, bridgeLabels };
}

type P = [number, number];
/** Building footprints for close zoom, cut from each block the first time they are needed. */
export function buildLots(c: City): Path2D {
  const out = new Path2D(), n = c.nodes; let seed = 1;
  const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const area = (p: P[]) => { let s = 0; p.forEach((a, i) => { const b = p[(i + 1) % p.length]!; s += a[0] * b[1] - b[0] * a[1]; }); return Math.abs(s) / 2; };
  const inset = (p: P[], d: number): P[] => {
    const cx = p.reduce((s, a) => s + a[0], 0) / p.length, cy = p.reduce((s, a) => s + a[1], 0) / p.length;
    return p.map(([x, y]) => { const l = Math.hypot(x - cx, y - cy) || 1, k = Math.max(0, 1 - d / l); return [cx + (x - cx) * k, cy + (y - cy) * k]; });
  };
  const cut = (p: P[], depth: number) => {
    const A = area(p);
    if (A < 160000 * (0.5 + rnd()) || depth > 7) { if (A > 9000 && rnd() > 0.06) poly(out, inset(p, 22).flat()); return; }
    let k = 0, best = 0; p.forEach((a, i) => { const b = p[(i + 1) % p.length]!, l = Math.hypot(a[0] - b[0], a[1] - b[1]); if (l > best) { best = l; k = i; } });
    const a = p[k]!, b = p[(k + 1) % p.length]!, t = 0.42 + rnd() * 0.16, m: P = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], dx = -(b[1] - a[1]), dy = b[0] - a[0];
    for (let i = 0; i < p.length; i++) {
      if (i === k) continue;
      const q = p[i]!, r = p[(i + 1) % p.length]!, den = dx * (r[1] - q[1]) - dy * (r[0] - q[0]); if (Math.abs(den) < 1e-6) continue;
      const u = (dx * (m[1] - q[1]) - dy * (m[0] - q[0])) / den; if (u < 0 || u > 1) continue;
      const h: P = [q[0] + (r[0] - q[0]) * u, q[1] + (r[1] - q[1]) * u], one: P[] = [m], two: P[] = [h];
      for (let j = (k + 1) % p.length; ; j = (j + 1) % p.length) { one.push(p[j]!); if (j === i) break; } one.push(h);
      for (let j = (i + 1) % p.length; ; j = (j + 1) % p.length) { two.push(p[j]!); if (j === k) break; } two.push(m);
      cut(one, depth + 1); cut(two, depth + 1); return;
    }
  };
  for (const b of c.blocks) if (!b[0]) cut(inset(b.slice(1).map((v) => [n[v * 2]!, n[v * 2 + 1]!]), 120), 0);
  return out;
}

export function zoneAt(c: City, x: number, y: number): number {
  for (let z = 0; z < c.zones.length; z++) for (const p of c.zones[z]!.cells) {
    let hit = false;
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) if (p[i + 1]! > y !== p[j + 1]! > y && x < ((p[j]! - p[i]!) * (y - p[i + 1]!)) / (p[j + 1]! - p[i + 1]!) + p[i]!) hit = !hit;
    if (hit) return z;
  }
  return -1;
}

export function roadAt(c: City, x: number, y: number, within: number): number {
  let b = -1, bd = within * within; const n = c.nodes;
  for (let e = 0; e < c.edges.length; e++) {
    const [u, v] = c.edges[e]!, ax = n[u * 2]!, ay = n[u * 2 + 1]!, dx = n[v * 2]! - ax, dy = n[v * 2 + 1]! - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))), px = ax + dx * t - x, py = ay + dy * t - y, d = px * px + py * py;
    if (d < bd) { bd = d; b = e; }
  }
  return b;
}
