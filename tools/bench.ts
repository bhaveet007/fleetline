import { readFileSync } from "node:fs";
import { labRun, type LabRow } from "../core/lab.ts";
import { buildGraph, type City } from "../core/city.ts";
import { Router } from "../core/routing.ts";
import { below } from "../core/rng.ts";
const city = JSON.parse(readFileSync(new URL("../shared/city.json", import.meta.url), "utf8")) as City;
const seeds = [11, 12, 13, 14, 15];
for (const [label, demand, rain] of [["Normal evening", 520, false], ["Rain over two central zones", 520, true], ["Busy evening plus rain", 600, true]] as const) {
  console.log(`\n${label} (demand ${demand}/1000 per s, 220 riders, 1 h of city time, seeds ${seeds.join(",")})`);
  for (const policy of ["greedy", "match"] as const) {
    const rows = seeds.map((s) => labRun(city, s, policy, demand, rain));
    const avg = (f: (r: LabRow) => number) => rows.reduce((a, r) => a + f(r), 0) / rows.length;
    console.log(policy.padEnd(7), "on time %", avg((r) => r.onTimePct).toFixed(1), `[${rows.map((r) => r.onTimePct.toFixed(1)).join(" ")}]`, "door min", avg((r) => r.doorMin).toFixed(2), "p95", avg((r) => r.p95Min).toFixed(1), "left waiting", avg((r) => r.waitingEnd).toFixed(0));
  }
}
const g = buildGraph(city), r = new Router(g, []), rng = { s: 5 };
for (const mode of ["dijkstra", "alt"] as const) {
  rng.s = 5; let settled = 0; const t = performance.now(), N = 2000;
  for (let i = 0; i < N; i++) settled += r.route(below(rng, g.n), below(rng, g.n), mode)!.settled;
  console.log(mode, "settled/query", (settled / N).toFixed(0), "us/query", (((performance.now() - t) * 1000) / N).toFixed(0));
}
