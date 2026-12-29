import type { City } from "./city.ts";
import { Engine, newState } from "./engine.ts";
import type { Session } from "./types.ts";

export interface LabRow { seed: number; policy: "greedy" | "match"; delivered: number; onTimePct: number; doorMin: number; p95Min: number; waitingEnd: number }

const desk: Session = { role: "dispatcher", sub: "lab" };

/**
 * One hour of the same city, same orders and same rain under one assignment rule.
 * Both rules see the same candidate riders and the same costs; only the choice differs.
 */
export function labRun(city: City, seed: number, policy: "greedy" | "match", demand: number, rain: boolean, onProgress?: (f: number) => void): LabRow {
  const T = 3600, e = new Engine(city, newState(city, seed, { demand, policy })), door: number[] = [];
  let due = 0, ok = 0; const seen = new Set<number>();
  for (let t = 1; t <= T; t++) {
    e.step(rain && t === 1200 ? [4, 1].map((zone) => ({ id: `rain${zone}`, by: desk, cmd: { type: "rain.set" as const, zone, on: true } })) : []);
    for (const id of e.touchedO) {
      const o = e.order(id);
      if (o?.status === 3 && !seen.has(id)) { seen.add(id); door.push(o.done - o.placed); }
    }
    if (t % 200 === 0) onProgress?.(t / T);
  }
  // Late means late: orders still open past their promise count against the rule too.
  const now = e.s.tick * 1000, c = e.s.counters;
  ok = c.onTime; due = c.delivered + e.s.orders.filter((o) => o.status < 3 && o.promise < now).length;
  door.sort((a, b) => a - b);
  return {
    seed, policy, delivered: c.delivered, onTimePct: due ? (100 * ok) / due : 0, doorMin: door.reduce((a, b) => a + b, 0) / Math.max(1, door.length) / 60000,
    p95Min: (door[Math.floor(door.length * 0.95)] ?? 0) / 60000, waitingEnd: e.s.orders.filter((o) => o.status === 0).length,
  };
}
