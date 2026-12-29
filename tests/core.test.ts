import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildGraph, INF } from "../core/city.ts";
import { Engine, HIGH_WATER, newState } from "../core/engine.ts";
import { GridIndex } from "../core/grid.ts";
import * as L from "../core/log.ts";
import { greedyMatch, minCostMatch, totalCost } from "../core/matching.ts";
import { below, type Rng } from "../core/rng.ts";
import { Router } from "../core/routing.ts";
import { STATUS, type Command, type Ev, type Role } from "../core/types.ts";
import { courierView, Feed, LiveView, orderView } from "../core/view.ts";
import { Backend, type Frame, type OrderDetail, type Track } from "../core/api.ts";
import { build, loadCity } from "../tools/vectors.ts";

const city = loadCity();
const by = (role: Role) => ({ role, sub: `${role}1` });
let serial = 0;
const cmd = (role: Role, c: Command) => ({ id: `t${serial++}`, by: by(role), cmd: c });
const start = (seed: number, demand = 520) => new Engine(city, newState(city, seed, { demand }));

describe("shared vectors", () => {
  it("matches shared/vectors.json, which the Go server is also tested against", () => {
    const saved = JSON.parse(readFileSync(new URL("../shared/vectors.json", import.meta.url), "utf8")) as unknown;
    expect(JSON.parse(JSON.stringify(build(city)))).toEqual(saved);
  });
});

describe("routing", () => {
  it("landmark A* finds the same travel time as Dijkstra, also after closures, rain and reopening", () => {
    const g = buildGraph(city), r = new Router(g, []), rng: Rng = { s: 3 };
    let alt = 0, dij = 0;
    for (let i = 0; i < 400; i++) {
      if (i % 20 === 0) { const e = below(rng, g.m); r.setCost(e, [INF, g.base[e]! * 2, g.base[e]!][below(rng, 3)]!); }
      if (i === 200) for (const e of city.bridges.slice(0, 4)) r.setCost(e, INF);
      const a = below(rng, g.n), b = below(rng, g.n), x = r.route(a, b), y = r.route(a, b, "dijkstra");
      expect(x?.ms).toBe(y?.ms);
      if (x && y) { alt += x.settled; dij += y.settled; expect(x.edges.reduce((s, e) => s + g.cost[e]!, 0)).toBe(x.ms); }
    }
    expect(alt * 4).toBeLessThan(dij);
  });
  it("store tables stay exact when only the affected ones are rebuilt", () => {
    const g = buildGraph(city), roots = city.stores.slice(0, 6).map((s) => s.node), r = new Router(g, roots), rng: Rng = { s: 8 };
    roots.forEach((_, i) => r.table(i));
    for (let k = 0; k < 60; k++) {
      const e = below(rng, g.m); r.setCost(e, g.cost[e]! >= INF ? g.base[e]! : below(rng, 2) ? INF : g.base[e]! * 2);
      const fresh = new Router(g, roots, 1);
      roots.forEach((_, i) => expect(r.table(i)).toEqual(fresh.table(i)));
    }
  });
});

describe("geospatial index", () => {
  it("agrees with a full scan while riders move", () => {
    const rng: Rng = { s: 21 }, g = new GridIndex(city.width, city.height, 6000, 251), pos = new Map<number, [number, number]>();
    const spot = (): [number, number] => [below(rng, city.width + 8000) - 4000, below(rng, city.height + 8000) - 4000];
    for (let i = 0; i < 1500; i++) {
      const id = 1 + below(rng, 250), p = spot(); pos.set(id, p); g.set(id, ...p);
      if (i % 5) continue;
      const [x, y] = spot(), k = 1 + below(rng, 12), ok = (n: number) => n % 4 !== 0;
      const want = [...pos].filter(([n]) => ok(n)).map(([n, [a, b]]) => [(a - x) ** 2 + (b - y) ** 2, n] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, k).map((v) => v[1]);
      expect(g.nearest(x, y, k, ok)).toEqual(want);
    }
  });
});

describe("matching", () => {
  const brute = (n: number, m: number, c: number[], i = 0, used = 0): number => {
    if (i === n) return 0;
    let b = Infinity;
    for (let j = 0; j < m; j++) if (!(used & (1 << j))) b = Math.min(b, c[i * m + j]! + brute(n, m, c, i + 1, used | (1 << j)));
    return b;
  };
  it("is optimal on random matrices and never worse than nearest-first", () => {
    const rng: Rng = { s: 77 };
    for (let k = 0; k < 400; k++) {
      const n = 1 + below(rng, 5), m = n + below(rng, 3), c = Array.from({ length: n * m }, () => below(rng, 60) - 10);
      const a = minCostMatch(n, m, c);
      expect(new Set(a).size).toBe(n);
      expect(totalCost(m, c, a)).toBe(brute(n, m, c));
      expect(totalCost(m, c, a)).toBeLessThanOrEqual(totalCost(m, c, greedyMatch(n, m, c)));
    }
  });
});

describe("event log", () => {
  const ev = (o: number): Ev => ({ k: 3, c: 1, o, seq: 0, n: 0, x: 0, y: 0, st: 0, eta: 0, t: 0, store: 0, drop: 0, ready: 0, promise: 0, owner: "", at: 0 });
  it("delivers every event at least once and in order per partition while workers crash and return", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rng: Rng = { s: seed }, log = L.newLog(), g = L.newGroup("g", 4, 20), seen = new Set<number>(), high = new Array<number>(12).fill(-1);
      let n = 0, applied = 0;
      for (let t = 1; t <= 400; t++) {
        if (t < 300) for (let i = below(rng, 60); i > 0; i--) { L.append(log, n, ev(n)); n++; }
        if (t < 300 && below(rng, 12) === 0) L.stopWorker(g, 1 + below(rng, 4), t);
        if (below(rng, 15) === 0 || t === 300) for (const w of g.workers) L.startWorker(g, w.id);
        L.poll(log, g, t, (e) => {
          applied++; const p = e.o % 12;
          if (!seen.has(e.o)) { expect(e.o).toBeGreaterThan(high[p]!); high[p] = e.o; seen.add(e.o); }
        });
        if (t % 16 === 0) L.trim(log, [g]);
      }
      expect(seen.size).toBe(n);
      expect(applied).toBe(n + g.redelivered);
      expect(L.lag(log, g)).toBe(0);
    }
  });
});

/** Rules that must hold after every single step, whatever goes wrong. */
function check(e: Engine) {
  const s = e.s, carry = new Set<number>(), next = new Map<number, number>();
  const must = (ok: boolean, rule: string, id: number) => { if (!ok) throw new Error(`seed ${s.seed}, second ${s.tick}: ${rule} (order ${id})`); };
  for (const c of s.couriers) {
    if (c.carry) { must(!carry.has(c.carry), "carried by two riders", c.carry); carry.add(c.carry); }
    if (c.next) { must(!next.has(c.next), "queued for two riders", c.next); next.set(c.next, c.id); }
  }
  for (const o of s.orders) {
    if (o.status === STATUS.ASSIGNED) must(next.get(o.id) === o.courier, "assigned but not in the rider's queue", o.id);
    else must(!next.has(o.id), "queued for a rider but not assigned", o.id);
    if (o.status === STATUS.WAITING) must(o.courier === 0, "waiting with a rider", o.id);
    if (o.status === STATUS.DELIVERED) must(s.taken[o.id] === o.courier, "delivered by someone who never took it", o.id);
    if (o.status === STATUS.CANCELLED) must(s.taken[o.id] === -1, "cancelled but handed over", o.id);
  }
}

describe("dispatch under failure", () => {
  it("keeps its rules through random closures, rain, outages, crashes and dirty networks, then recovers", () => {
    let conflicts = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const rng: Rng = { s: seed * 101 }, e = start(seed, 420);
      for (let t = 1; t <= 900; t++) {
        const c: ReturnType<typeof cmd>[] = [], z = below(rng, 10);
        if (t < 700 && below(rng, 14) === 0) c.push([
          () => cmd("dispatcher", { type: "road.set", edge: below(rng, 5) ? below(rng, e.g.m) : city.bridges[below(rng, 5)]!, open: below(rng, 3) === 0 }),
          () => cmd("dispatcher", { type: "rain.set", zone: z, on: below(rng, 2) === 0 }),
          () => cmd("dispatcher", { type: "region.set", zone: z, online: below(rng, 3) === 0 }),
          () => cmd("ops", { type: "faults.set", dup: below(rng, 400), delay: below(rng, 400), corrupt: below(rng, 40) }),
          () => cmd("ops", { type: "worker.set", worker: 1 + below(rng, 4), running: below(rng, 2) === 0 }),
          () => cmd("ops", { type: "burst.start" }),
          () => cmd("dispatcher", { type: "order.cancel", order: 1001 + below(rng, 300) }),
          () => cmd("dispatcher", { type: "order.assign", order: e.s.orders[below(rng, e.s.orders.length || 1)]?.id ?? 0, courier: 1 + below(rng, 220) }),
        ][below(rng, 8)]!());
        if (t === 700) {
          for (let w = 1; w <= 4; w++) c.push(cmd("ops", { type: "worker.set", worker: w, running: true }));
          for (let q = 0; q < 10; q++) c.push(cmd("dispatcher", { type: "region.set", zone: q, online: true }));
          for (const edge of e.s.closed) c.push(cmd("dispatcher", { type: "road.set", edge, open: true }));
        }
        e.step(c); check(e);
      }
      // No new orders: everything already placed must finish.
      e.s.demand = 0; e.s.rain = [];
      for (let t = 0; t < 2400; t++) { e.step(); check(e); }
      const k = e.s.counters;
      expect(e.s.orders).toEqual([]);
      expect(k.delivered + k.cancelled).toBe(k.placed);
      conflicts += k.conflicts;
    }
    expect(conflicts).toBeGreaterThan(0); // the hard case really happened
  }, 30_000);

  it("a duplicated and delayed network ends with the same deliveries as a clean one", () => {
    const run = (dup: number, delay: number) => {
      const e = start(5, 300); e.s.faults = { dup, delay, corrupt: 0, burst: 0 };
      for (let t = 0; t < 900; t++) e.step();
      e.s.demand = 0; for (let t = 0; t < 1800; t++) e.step();
      return e.s.counters;
    };
    const clean = run(0, 0), dirty = run(300, 300);
    expect(dirty.dup).toBeGreaterThan(1000); expect(dirty.lateEv).toBeGreaterThan(1000);
    expect(clean.dup).toBe(0);
    expect([dirty.placed, dirty.delivered]).toEqual([clean.placed, clean.delivered]);
  });

  it("holds back positions under a burst but never an order event", () => {
    const e = start(9); for (let t = 0; t < 600; t++) e.step();
    e.step([cmd("ops", { type: "burst.start" }), cmd("ops", { type: "worker.set", worker: 1, running: false }), cmd("ops", { type: "worker.set", worker: 2, running: false })]);
    let peak = 0, held = false, lostPeak = 0;
    for (let t = 0; t < 400; t++) { e.step(); peak = Math.max(peak, L.lag(e.s.log, e.s.dispatch)); held ||= e.s.conflating; lostPeak = Math.max(lostPeak, e.s.couriers.filter((c) => c.lost).length); }
    // A backlog is our problem, not the riders': nobody may be written off because we read them late.
    expect(lostPeak).toBeLessThan(5);
    expect(held).toBe(true); expect(peak).toBeLessThan(HIGH_WATER + 900);
    expect(e.s.counters.shed).toBeGreaterThan(0);
    e.step([cmd("ops", { type: "worker.set", worker: 1, running: true }), cmd("ops", { type: "worker.set", worker: 2, running: true })]);
    e.s.demand = 0; for (let t = 0; t < 2400; t++) e.step();
    expect(e.s.conflating).toBe(false);
    expect(e.s.counters.delivered).toBe(e.s.counters.placed);
  });

  it("answers a repeated command without running it twice", () => {
    const e = start(4), c = cmd("dispatcher", { type: "order.place", x: 50000, y: 30000 });
    const [a] = e.step([c]), [b] = e.step([c]);
    expect(a).toEqual(b); expect(e.s.orders.filter((o) => o.owner === "desk").length).toBe(1);
  });

  it("continues exactly where a saved state left off", () => {
    const a = start(6); for (let t = 0; t < 500; t++) a.step();
    const b = new Engine(city, structuredClone(a.s));
    for (let t = 0; t < 500; t++) { a.step(); b.step(); }
    expect(new Feed(b).live.digest()).toBe(new Feed(a).live.digest());
    expect(b.s.counters).toEqual(a.s.counters);
  });
});

describe("streams and replay", () => {
  it("snapshot plus deltas always equals the server, across random disconnects", () => {
    const e = start(2), f = new Feed(e), rng: Rng = { s: 4 }, client = new LiveView();
    client.load(structuredClone(f.now()));
    let resumed = 0, fresh = 0, away = 0;
    for (let t = 0; t < 2500; t++) {
      e.step(); const d = structuredClone(f.capture());
      if (away > 0) { if (--away === 0) { const m = f.since(client.v); if (m) { resumed++; for (const x of m) expect(client.apply(structuredClone(x))).toBe(true); } else { fresh++; client.load(structuredClone(f.now())); } } }
      else if (below(rng, 60) === 0) away = below(rng, 6) ? 1 + below(rng, 200) : 500;
      else expect(client.apply(d)).toBe(true);
      if (!away) expect(client.digest()).toBe(f.live.digest());
      if (!away && t % 25 === 0) { // and both equal the engine's own records, not just each other
        expect([...client.orders.values()].sort((a, b) => a.id - b.id)).toEqual(e.s.orders.map(orderView).sort((a, b) => a.id - b.id));
        expect([...client.couriers.values()]).toEqual(e.s.couriers.map(courierView));
      }
    }
    expect(resumed).toBeGreaterThan(5); expect(fresh).toBeGreaterThan(0);
  });
  it("replay rebuilds any past moment exactly", () => {
    const e = start(3), f = new Feed(e), truth = new Map<number, number>();
    for (let t = 0; t < 2200; t++) { e.step(); f.capture(); truth.set(e.s.tick, f.live.digest()); }
    for (const v of [420, 777, 1201, 1999, 2200]) {
      const { key, deltas } = f.replay(v, 240), l = new LiveView(); l.load(structuredClone(key));
      for (const d of deltas) if (d.v <= v) l.apply(d);
      expect(l.v).toBe(v); expect(l.digest()).toBe(truth.get(v));
    }
  });
  it("a client that misses a delta notices", () => {
    const e = start(3), f = new Feed(e), l = new LiveView(); l.load(structuredClone(f.now()));
    e.step(); f.capture(); e.step(); expect(l.apply(f.capture())).toBe(false);
  });
});

describe("roles", () => {
  const make = () => new Backend(city, null, { epoch: "e1", sign: (t) => [...t].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 7).toString(16).padStart(10, "0"), clock: () => 0, engineName: "test", warm: 100 });
  const login = async (b: Backend, role: Role) => ((await b.handle({ method: "POST", path: "/api/session", body: { role } })).body as { token: string }).token;
  const send = async (b: Backend, token: string, c: Command) => { const p = b.handle({ method: "POST", path: "/api/commands", token, body: { id: `r${serial++}`, cmd: c } }); b.advance(); return p; };

  it("enforces permissions in the core", async () => {
    const b = make(), d = await login(b, "dispatcher"), o = await login(b, "ops"), c = await login(b, "customer");
    expect((await send(b, o, { type: "order.place", x: 40000, y: 30000 })).status).toBe(403);
    expect((await send(b, c, { type: "rain.set", zone: 1, on: true })).status).toBe(403);
    expect((await send(b, d, { type: "worker.set", worker: 1, running: false })).status).toBe(403);
    expect((await send(b, d, { type: "rain.set", zone: 1, on: true })).status).toBe(200);
    expect((await send(b, o, { type: "burst.start" })).status).toBe(200);
    expect((await b.handle({ method: "GET", path: "/api/metrics", token: c })).status).toBe(403);
    expect((await b.handle({ method: "GET", path: "/api/metrics", token: "ops.x.forged" })).status).toBe(401);
  });

  it("shows a customer only their own order, and the rider only while on it", async () => {
    const b = make(), c = await login(b, "customer"), other = await login(b, "customer"), d = await login(b, "dispatcher"), got: Frame[] = [], theirs: Frame[] = [];
    b.subscribe(c, 0, "", (f) => got.push(f)); b.subscribe(other, 0, "", (f) => theirs.push(f));
    const placed = (await send(b, c, { type: "order.place", x: 52000, y: 40000 })).body as { order: number; code: string };
    expect((await send(b, c, { type: "order.place", x: 52000, y: 40000 })).status).toBe(409);
    for (let i = 0; i < 1500; i++) b.advance();
    const mine = got.filter((f) => f.type === "track").flatMap((f) => f.orders);
    expect(new Set(mine.map((t) => t.id))).toEqual(new Set([placed.order]));
    expect(mine.some((t) => t.status === STATUS.DELIVERED)).toBe(true);
    for (const t of mine) if (t.rider?.elsewhere) expect([t.rider.x, t.rider.y]).toEqual([-1, -1]);
    expect(theirs.some((f) => f.type === "track" && f.orders.length > 0)).toBe(false);
    expect(got.some((f) => f.type === "delta" || f.type === "metrics")).toBe(false);
    expect((await send(b, other, { type: "order.cancel", order: placed.order })).status).toBe(409);
    expect(((await b.handle({ method: "GET", path: `/api/track/${placed.code}` })).body as Track).id).toBe(placed.order);
    expect((await b.handle({ method: "GET", path: `/api/track/${placed.order}-0000000000` })).status).toBe(404);
    const det = (await b.handle({ method: "GET", path: `/api/orders/${placed.order}`, token: d })).body as OrderDetail;
    expect(det.trail.map((x) => x.k)).toEqual(expect.arrayContaining([1, 5, 3, 4]));
  });
});
