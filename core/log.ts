import type { Ev } from "./types.ts";

export const PARTITIONS = 12;
const SESSION_TIMEOUT = 8, COMMIT_EVERY = 5, CHUNK = 8;

export interface Partition { base: number; ev: Ev[] }
export interface Worker { id: number; alive: boolean; deadAt: number }
export interface Group {
  name: string; budget: number; workers: Worker[];
  owner: number[]; pos: number[]; committed: number[];
  rebalances: number; redelivered: number;
}
export interface LogState { parts: Partition[] }

export const newLog = (): LogState => ({ parts: Array.from({ length: PARTITIONS }, () => ({ base: 0, ev: [] })) });

export function append(log: LogState, key: number, ev: Ev) { log.parts[key % PARTITIONS]!.ev.push(ev); }
export const end = (p: Partition) => p.base + p.ev.length;

export function newGroup(name: string, workers: number, budget: number): Group {
  const g: Group = {
    name, budget, workers: Array.from({ length: workers }, (_, i) => ({ id: i + 1, alive: true, deadAt: 0 })),
    owner: new Array<number>(PARTITIONS).fill(0), pos: new Array<number>(PARTITIONS).fill(0),
    committed: new Array<number>(PARTITIONS).fill(0), rebalances: 0, redelivered: 0,
  };
  share(g);
  return g;
}

function share(g: Group) {
  const live = g.workers.filter((w) => w.alive);
  for (let p = 0; p < PARTITIONS; p++) g.owner[p] = live.length ? live[p % live.length]!.id : 0;
}

/** Hand partitions out again. A new owner starts at the last commit, so some events arrive twice. */
function rebalance(g: Group) {
  const before = g.owner.slice();
  share(g); g.rebalances++;
  for (let p = 0; p < PARTITIONS; p++) if (g.owner[p] !== before[p]) {
    const w = g.workers.find((x) => x.id === before[p]);
    if (w?.alive) g.committed[p] = g.pos[p]!; // a live owner commits before it lets go
    g.redelivered += g.pos[p]! - g.committed[p]!;
    g.pos[p] = g.committed[p]!;
  }
}

export function stopWorker(g: Group, id: number, tick: number) {
  const w = g.workers.find((x) => x.id === id);
  if (w?.alive) { w.alive = false; w.deadAt = tick; }
}
export function startWorker(g: Group, id: number) {
  const w = g.workers.find((x) => x.id === id);
  if (w && !w.alive) { w.alive = true; rebalance(g); }
}

export function poll(log: LogState, g: Group, tick: number, apply: (e: Ev) => void) {
  if (g.workers.some((w) => !w.alive && tick - w.deadAt === SESSION_TIMEOUT)) rebalance(g);
  for (const w of g.workers) {
    if (!w.alive) continue;
    let left = g.budget, idle = 0;
    for (let k = tick % PARTITIONS; left > 0 && idle < PARTITIONS; k = (k + 1) % PARTITIONS) {
      if (g.owner[k] !== w.id) { idle++; continue; }
      const p = log.parts[k]!, n = Math.min(CHUNK, left, end(p) - g.pos[k]!);
      if (n <= 0) { idle++; continue; }
      idle = 0;
      for (let i = 0; i < n; i++) apply(p.ev[g.pos[k]! - p.base + i]!);
      g.pos[k]! += n; left -= n;
    }
  }
  if (tick % COMMIT_EVERY === 0) for (let p = 0; p < PARTITIONS; p++) {
    if (g.workers.find((x) => x.id === g.owner[p])?.alive) g.committed[p] = g.pos[p]!;
  }
}

export const lagOf = (log: LogState, g: Group, p: number) => end(log.parts[p]!) - g.pos[p]!;
export function lag(log: LogState, g: Group) { let s = 0; for (let p = 0; p < PARTITIONS; p++) s += lagOf(log, g, p); return s; }

/** Drop events that every group has committed. */
export function trim(log: LogState, groups: Group[]) {
  log.parts.forEach((p, i) => {
    const keep = Math.min(...groups.map((g) => g.committed[i]!));
    if (keep > p.base) { p.ev.splice(0, keep - p.base); p.base = keep; }
  });
}
