/// <reference lib="webworker" />
import type { City } from "../../core/city.ts";
import { labRun, type LabRow } from "../../core/lab.ts";
import cityUrl from "../../shared/city.json?url";

export interface LabAsk { demand: number; rain: boolean; seeds: number[] }
export type LabTell = { row: LabRow } | { progress: number } | { done: true; seconds: number } | { failed: true };

onmessage = async (ev: MessageEvent<LabAsk>) => {
  const { demand, rain, seeds } = ev.data, t0 = performance.now(), tell = (m: LabTell) => postMessage(m);
  try {
    const city = (await (await fetch(cityUrl)).json()) as City, total = seeds.length * 2; let n = 0;
    for (const seed of seeds) for (const policy of ["greedy", "match"] as const) {
      const row = labRun(city, seed, policy, demand, rain, (f) => tell({ progress: (n + f) / total }));
      n++; tell({ row });
    }
    tell({ done: true, seconds: (performance.now() - t0) / 1000 });
  } catch { tell({ failed: true }); }
};
