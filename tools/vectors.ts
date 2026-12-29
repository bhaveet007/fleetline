// Computes the results that both implementations must reproduce exactly.
import { readFileSync } from "node:fs";
import { buildGraph, INF, type City } from "../core/city.ts";
import { Engine, newState } from "../core/engine.ts";
import { GridIndex } from "../core/grid.ts";
import { greedyMatch, minCostMatch, totalCost } from "../core/matching.ts";
import { below, nextU32, type Rng } from "../core/rng.ts";
import { Router } from "../core/routing.ts";
import type { Command, Role } from "../core/types.ts";
import { Feed } from "../core/view.ts";

export const loadCity = () => JSON.parse(readFileSync(new URL("../shared/city.json", import.meta.url), "utf8")) as City;
export interface Step { tick: number; role: Role; id: string; cmd: Command }

export function script(city: City): Step[] {
  const b = city.bridges, D = "dispatcher" as const, O = "ops" as const, C = "customer" as const;
  const s: [number, Role, Command][] = [
    [40, D, { type: "order.place", x: 52000, y: 40000 }],
    [60, C, { type: "order.place", x: 61000, y: 52000 }],
    [61, C, { type: "order.place", x: 61000, y: 52000 }],
    [120, D, { type: "road.set", edge: b[2]!, open: false }],
    [125, O, { type: "road.set", edge: b[1]!, open: false }],
    [200, D, { type: "rain.set", zone: 4, on: true }],
    [260, D, { type: "region.set", zone: 5, online: false }],
    [300, D, { type: "order.assign", order: 1100, courier: 17 }],
    [330, D, { type: "order.cancel", order: 1122 }],
    [340, D, { type: "order.cancel", order: 1150 }],
    [400, O, { type: "faults.set", dup: 200, delay: 250, corrupt: 30 }],
    [420, O, { type: "worker.set", worker: 2, running: false }],
    [460, O, { type: "burst.start" }],
    [520, O, { type: "worker.set", worker: 2, running: true }],
    [560, D, { type: "road.set", edge: b[2]!, open: true }],
    [620, D, { type: "region.set", zone: 4, online: false }],
    [700, D, { type: "rain.set", zone: 1, on: true }],
    [760, D, { type: "order.place", x: 999999, y: 5 }],
    [800, D, { type: "region.set", zone: 4, online: true }],
  ];
  return s.map(([tick, role, cmd], i) => ({ tick, role, id: `v${i}`, cmd }));
}

export function build(city: City) {
  const rng: Rng = { s: 12345 }, random = Array.from({ length: 12 }, () => nextU32(rng));
  const g = buildGraph(city), router = new Router(g, city.stores.map((s) => s.node));

  const routes: { from: number; to: number; ms: number; edges: number; hash: number }[] = [];
  const r: Rng = { s: 99 };
  for (let i = 0; i < 60; i++) {
    if (i === 30) for (const e of [...city.bridges.slice(0, 3), 100, 200, 300]) router.setCost(e, INF);
    const from = below(r, g.n), to = below(r, g.n), x = router.route(from, to);
    routes.push({ from, to, ms: x ? x.ms : -1, edges: x ? x.edges.length : 0, hash: (x?.edges ?? []).reduce((h, e) => Math.imul(h ^ e, 16777619) >>> 0, 0x811c9dc5) });
  }

  const idx = new GridIndex(city.width, city.height, 6000, 301), q: Rng = { s: 7 };
  for (let id = 1; id <= 300; id++) idx.set(id, below(q, city.width), below(q, city.height));
  const nearest = Array.from({ length: 20 }, () => {
    const x = below(q, city.width), y = below(q, city.height);
    return { x, y, ids: idx.nearest(x, y, 8, (id) => id % 3 !== 0) };
  });

  const matches = Array.from({ length: 12 }, (_, k) => {
    const n = 2 + k, m = n + below(q, 8), cost = Array.from({ length: n * m }, () => below(q, 900));
    const best = minCostMatch(n, m, cost), quick = greedyMatch(n, m, cost);
    return { n, m, cost, best: [...best], bestCost: totalCost(m, cost, best), greedyCost: totalCost(m, cost, quick) };
  });

  const engine = new Engine(city, newState(city, 2024, { demand: 520 })), feed = new Feed(engine), steps = script(city);
  const digests: number[] = [], results: string[] = [];
  for (let t = 1; t <= 1200; t++) {
    const now = steps.filter((s) => s.tick === t);
    const out = engine.step(now.map((s) => ({ id: s.id, by: { role: s.role, sub: `${s.role}1` }, cmd: s.cmd })));
    out.forEach((o) => results.push(o.ok ? `ok:${o.affected ?? 0}` : o.code!));
    feed.capture();
    if (t % 50 === 0) digests.push(feed.live.digest());
  }
  return { random, routes, nearest, matches, scenario: { seed: 2024, demand: 520, ticks: 1200, every: 50, steps, results, digests, counters: engine.s.counters } };
}
