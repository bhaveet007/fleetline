// Builds the fictional city "Calder Quay" once and writes shared/city.json, which both engines read.
import { writeFileSync } from "node:fs";
import { below, nextU32, type Rng } from "../core/rng.ts";

type P = [number, number];
const rng: Rng = { s: 90417 };
const rnd = () => nextU32(rng) / 4294967296;
const W = 11200, H = 7000, COLS = 10;

const riverMid = (x: number) => 3300 + 330 * Math.sin(x / 1450 + 0.4) + 130 * Math.sin(x / 610) - Math.max(0, x - 6500) * 0.1;
const riverHalf = (x: number) => 95 + Math.max(0, x - 5200) * 0.045;
const coastX = (y: number) => 8750 + 420 * Math.sin(y / 1250 + 1.1) + 160 * Math.sin(y / 420) - (y > 5200 ? (y - 5200) * 0.35 : 0);

// ---- Arterial skeleton: 4 rows above the river (0..3), 5 below (4..8) ----
const grid: P[][] = [];
for (let j = 0; j <= 8; j++) {
  const row: P[] = [];
  for (let i = 0; i <= COLS; i++) {
    const roughY = j <= 3 ? (j / 3) * 3200 : 3500 + ((j - 4) / 4) * 3600;
    let x = -250 + ((coastX(roughY) + 250) * i) / COLS;
    const up = riverMid(x) - riverHalf(x), dn = riverMid(x) + riverHalf(x);
    let y = j <= 3 ? -250 + ((up + 250) * j) / 3 : dn + ((H + 250 - dn) * (j - 4)) / 4;
    const bank = j === 3 || j === 4;
    if (i > 0 && i < COLS) x += (rnd() - 0.5) * (bank ? 60 : 260);
    if (!bank && j > 0 && j < 8) y += (rnd() - 0.5) * 240;
    if (bank) y = j === 3 ? riverMid(x) - riverHalf(x) : riverMid(x) + riverHalf(x);
    if (i === COLS) x = coastX(y) - (bank ? 60 : 0);
    row.push([x, y]);
  }
  grid.push(row);
}

const ZONES = ["Fernside", "Assize", "Lantern Hill", "Tannery", "Old Exchange", "Ropewalk", "Harbour Reach", "Southfield", "Kiln Park", "Saltmarsh"];
const LEAF = [58000, 24000, 42000, 40000, 20000, 28000, 46000, 62000, 48000, 70000];
const zoneOf = (i: number, j: number) =>
  j < 3 ? (i < 3 ? 0 : i < 6 ? 1 : 2) : j < 6 ? (i < 3 ? 3 : i < 6 ? 4 : i < 8 ? 5 : 6) : i < 4 ? 7 : i < 7 ? 8 : 9;

const FIRST = "Alder Anchor Barley Beacon Bellman Birch Bramble Candle Chandler Clover Cooper Copper Cordwain Cutler Damson Dovecote Drover Ember Falcon Ferry Fennel Fletcher Foundry Garnet Glazier Granary Harrow Hawthorn Heron Hopkin Juniper Kestrel Larch Linden Lockkeeper Madder Magpie Mallow Mason Mercer Millrace Mulberry Nettle Orchard Osprey Otter Paper Pepper Pilot Plover Quarry Quince Reed Rowan Saddler Saffron Sexton Shuttle Sorrel Sparrow Spindle Tallow Teasel Thimble Tiller Vesper Walnut Weaver Whistler Willow Wren Yarrow".split(" ");
const LAST = ["Street", "Lane", "Row", "Walk", "Yard", "Close", "Court", "Rise"];
const names: string[] = [];
const used = new Set<string>();
const nameId = (n: string) => { let k = names.indexOf(n); if (k < 0) { k = names.length; names.push(n); } return k; };
const streetName = () => {
  for (;;) {
    const n = `${FIRST[below(rng, FIRST.length)]} ${LAST[below(rng, LAST.length)]}`;
    if (!used.has(n)) { used.add(n); return nameId(n); }
    if (used.size > FIRST.length * LAST.length * 0.8) return nameId(n);
  }
};
const ROWS = ["North Orbital", "Assize Road", "Lantern Road", "North Quay", "South Quay", "Exchange Road", "Ropewalk Road", "Kiln Road", "South Orbital"];
const COLN = ["West Orbital", "Fernside Way", "Tannery Way", "Mint Avenue", "Assize Avenue", "Guildhall Avenue", "Exchange Avenue", "Chandlers Way", "Customs Way", "Lighthouse Road", "Harbour Parade"];

interface Seg { a: P; b: P; cls: number; name: number; bridge?: boolean }
const segs: Seg[] = [];
for (let j = 0; j <= 8; j++) for (let i = 0; i < COLS; i++)
  segs.push({ a: grid[j]![i]!, b: grid[j]![i + 1]!, cls: 2, name: nameId(ROWS[j]!) });
const BRIDGES: Record<number, string> = { 1: "Fernside Bridge", 3: "Mint Bridge", 5: "Guildhall Bridge", 6: "Exchange Bridge", 8: "Customs Bridge" };
for (let i = 0; i <= COLS; i++) for (let j = 0; j < 8; j++) {
  if (j === 3) { if (BRIDGES[i]) segs.push({ a: grid[3]![i]!, b: grid[4]![i]!, cls: 2, name: nameId(BRIDGES[i]!), bridge: true }); continue; }
  segs.push({ a: grid[j]![i]!, b: grid[j + 1]![i]!, cls: i % 2 ? 2 : 1, name: nameId(COLN[i]!) });
}

// ---- Recursive block subdivision ----
const area = (p: P[]) => Math.abs(p.reduce((s, a, k) => { const b = p[(k + 1) % p.length]!; return s + a[0] * b[1] - b[0] * a[1]; }, 0)) / 2;
const dist = (a: P, b: P) => Math.hypot(a[0] - b[0], a[1] - b[1]);
interface Block { poly: P[]; park: boolean; zone: number }
const blocks: Block[] = [];
const PARKS = new Set(["4,4", "8,6", "1,1", "7,1", "2,7"]);
function split(poly: P[], depth: number, zone: number, park: boolean) {
  const A = area(poly);
  if (park && depth >= 1) { if (rnd() < 0.55 || A < 90000) { blocks.push({ poly, park: true, zone }); return; } }
  if (A < LEAF[zone]! * (0.8 + rnd() * 0.9)) { blocks.push({ poly, park: rnd() < 0.035, zone }); return; }
  let k = 0;
  poly.forEach((_, i) => { if (dist(poly[i]!, poly[(i + 1) % poly.length]!) > dist(poly[k]!, poly[(k + 1) % poly.length]!)) k = i; });
  const a = poly[k]!, b = poly[(k + 1) % poly.length]!;
  const t = 0.4 + rnd() * 0.2;
  const m: P = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const ang = Math.atan2(b[1] - a[1], b[0] - a[0]) + Math.PI / 2 + (rnd() - 0.5) * 0.16;
  const d: P = [Math.cos(ang), Math.sin(ang)];
  let hit: P | null = null, he = -1;
  for (let i = 0; i < poly.length; i++) {
    if (i === k) continue;
    const p = poly[i]!, q = poly[(i + 1) % poly.length]!;
    const den = d[0] * (q[1] - p[1]) - d[1] * (q[0] - p[0]);
    if (Math.abs(den) < 1e-9) continue;
    const u = (d[1] * (p[0] - m[0]) - d[0] * (p[1] - m[1])) / den;
    if (u >= 0 && u <= 1) {
      hit = u * dist(p, q) < 30 ? p : (1 - u) * dist(p, q) < 30 ? q : [p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u];
      he = i; break;
    }
  }
  if (!hit) { blocks.push({ poly, park: false, zone }); return; }
  segs.push({ a: m, b: hit, cls: depth === 0 ? 1 : 0, name: streetName() });
  const one: P[] = [m], two: P[] = [hit];
  for (let i = (k + 1) % poly.length; ; i = (i + 1) % poly.length) { one.push(poly[i]!); if (i === he) break; }
  one.push(hit);
  for (let i = (he + 1) % poly.length; ; i = (i + 1) % poly.length) { two.push(poly[i]!); if (i === k) break; }
  two.push(m);
  const clean = (p: P[]) => p.filter((v, i) => dist(v, p[(i + 1) % p.length]!) > 0.5);
  split(clean(one), depth + 1, zone, park); split(clean(two), depth + 1, zone, park);
}
const zoneCells: P[][][] = ZONES.map(() => []);
for (let j = 0; j < 8; j++) for (let i = 0; i < COLS; i++) {
  if (j === 3) continue;
  const q = [grid[j]![i]!, grid[j]![i + 1]!, grid[j + 1]![i + 1]!, grid[j + 1]![i]!];
  const z = zoneOf(i, j);
  zoneCells[z]!.push(q);
  split(q, 0, z, PARKS.has(`${i},${j}`));
}

// ---- Merge nearby vertices, cut segments at T-junctions ----
const verts: P[] = [];
const vid = (p: P): number => {
  for (let i = 0; i < verts.length; i++) if (dist(verts[i]!, p) < 16) return i;
  verts.push(p); return verts.length - 1;
};
grid.flat().forEach(vid);
const S = segs.map((s) => ({ ...s, ia: vid(s.a), ib: vid(s.b) }));
const seen = new Map<string, number>();
let edges: { a: number; b: number; cls: number; name: number; bridge: boolean }[] = [];
for (const s of S) {
  const A = verts[s.ia]!, B = verts[s.ib]!, L = dist(A, B);
  if (L < 1) continue;
  const on: { t: number; i: number }[] = [];
  verts.forEach((v, i) => {
    if (i === s.ia || i === s.ib) { on.push({ t: i === s.ia ? 0 : 1, i }); return; }
    const t = ((v[0] - A[0]) * (B[0] - A[0]) + (v[1] - A[1]) * (B[1] - A[1])) / (L * L);
    if (t < 0 || t > 1) return;
    if (dist(v, [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t]) < 16) on.push({ t, i });
  });
  on.sort((p, q) => p.t - q.t);
  for (let k = 1; k < on.length; k++) {
    const a = on[k - 1]!.i, b = on[k]!.i;
    if (a === b) continue;
    const key = a < b ? `${a}-${b}` : `${b}-${a}`;
    if (seen.has(key)) continue;
    seen.set(key, edges.length);
    edges.push({ a, b, cls: s.cls, name: s.name, bridge: !!s.bridge });
  }
}
// Keep the largest connected component.
const adj: number[][] = verts.map(() => []);
edges.forEach((e) => { adj[e.a]!.push(e.b); adj[e.b]!.push(e.a); });
const comp = new Int32Array(verts.length).fill(-1);
let best = -1, bestN = 0;
verts.forEach((_, s) => {
  if (comp[s]! >= 0) return;
  let n = 0; const st = [s]; comp[s] = s;
  while (st.length) { const u = st.pop()!; n++; for (const v of adj[u]!) if (comp[v]! < 0) { comp[v] = s; st.push(v); } }
  if (n > bestN) { bestN = n; best = s; }
});
const remap = new Map<number, number>();
const nodes: number[] = [];
verts.forEach((v, i) => { if (comp[i] === best) { remap.set(i, nodes.length / 2); nodes.push(Math.round(v[0] * 10), Math.round(v[1] * 10)); } });
edges = edges.filter((e) => comp[e.a] === best).map((e) => ({ ...e, a: remap.get(e.a)!, b: remap.get(e.b)! }));

const inside = (p: P, poly: P[]) => {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
};
const zoneAt = (x: number, y: number) => {
  let bz = 0, bd = Infinity;
  for (let z = 0; z < ZONES.length; z++) for (const c of zoneCells[z]!) {
    if (inside([x, y], c)) return z;
    const d = Math.min(...c.map((q) => dist(q, [x, y])));
    if (d < bd) { bd = d; bz = z; }
  }
  return bz;
};
const nodeZone: number[] = [];
for (let i = 0; i < nodes.length; i += 2) nodeZone.push(zoneAt(nodes[i]! / 10, nodes[i + 1]! / 10));

// ---- Stores: spread out, on the map, more of them in the centre ----
const KINDS = ["Kitchen", "Grocer", "Pharmacy", "Bakery", "Provisions", "Deli"];
const degree = new Int32Array(nodes.length / 2);
edges.forEach((e) => { degree[e.a]!++; degree[e.b]!++; });
const stores: { node: number; name: string }[] = [];
const inView = (n: number) => nodes[n * 2]! > 2500 && nodes[n * 2 + 1]! > 2500 && nodes[n * 2 + 1]! < H * 10 - 2500;
const want = [4, 7, 5, 4, 8, 5, 3, 4, 5, 3];
want.forEach((n, z) => {
  const pool = nodeZone.map((_, i) => i).filter((i) => nodeZone[i] === z && inView(i) && degree[i]! >= 3);
  for (let k = 0; k < n; k++) {
    let bn = -1, bd = -1;
    for (let t = 0; t < 40; t++) {
      const c = pool[below(rng, pool.length)]!;
      const d = Math.min(1e9, ...stores.map((s) => dist([nodes[s.node * 2]!, nodes[s.node * 2 + 1]!], [nodes[c * 2]!, nodes[c * 2 + 1]!])));
      if (d > bd) { bd = d; bn = c; }
    }
    let nm = "";
    do nm = `${FIRST[below(rng, FIRST.length)]} ${KINDS[(stores.length) % KINDS.length]}`; while (stores.some((s) => s.name === nm));
    stores.push({ node: bn, name: nm });
  }
});

const r = (p: P): number[] => [Math.round(p[0] * 10), Math.round(p[1] * 10)];
const river: number[] = [];
for (let x = -400; x <= 9400; x += 100) river.push(...r([x, riverMid(x) - riverHalf(x) + 14]));
for (let x = 9400; x >= -400; x -= 100) river.push(...r([x, riverMid(x) + riverHalf(x) - 14]));
const coast: number[] = [];
for (let y = -400; y <= H + 400; y += 100) coast.push(...r([coastX(y) + 45, y]));

const GIVEN = "Asha Bram Chidi Dalia Emeka Farid Greta Hana Imre Jonas Kavya Leila Mateo Nadia Omar Priya Quinn Rafael Sana Tomas Uma Viktor Wanda Xenia Yusuf Zola Anouk Bodhi Celia Dario Elif Femi Goran Hugo Ines Jaya Kofi Lucia Milan Noor Oskar Petra".split(" ");
const couriers: string[] = [];
for (let i = 0; i < 300; i++) couriers.push(`${GIVEN[i % GIVEN.length]} ${"ABCDEFGHJKLMNPRSTVW"[(i * 7 + Math.floor(i / GIVEN.length) * 5) % 19]}.`);

const city = {
  name: "Calder Quay", width: W * 10, height: H * 10,
  nodes, nodeZone,
  edges: edges.map((e) => [e.a, e.b, Math.max(1, Math.round(dist([nodes[e.a * 2]!, nodes[e.a * 2 + 1]!], [nodes[e.b * 2]!, nodes[e.b * 2 + 1]!]))), e.cls, e.name]),
  bridges: edges.map((e, i) => (e.bridge ? i : -1)).filter((i) => i >= 0),
  names, stores, couriers,
  zones: ZONES.map((name, z) => ({ name, cells: zoneCells[z]!.map((c) => c.flatMap(r)) })),
  // Block outlines as node ids; the first entry is 1 for a park.
  blocks: blocks.map((b) => [b.park ? 1 : 0, ...b.poly.map((p) => remap.get(vid(p))!).filter((v, i, a) => v !== a[(i + 1) % a.length])]),
  river, coast,
};
writeFileSync(new URL("../shared/city.json", import.meta.url), JSON.stringify(city));
console.log({ nodes: nodes.length / 2, edges: edges.length, blocks: blocks.length, stores: stores.length, bridges: city.bridges.length, dropped: verts.length - bestN });
