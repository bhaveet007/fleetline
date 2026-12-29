import type { Rng } from "./rng.ts";
import type { Group, LogState } from "./log.ts";

export const K = { PLACED: 1, PING: 2, PICKED: 3, DELIVERED: 4, DECIDED: 5, CANCELLED: 6, GONE: 7 } as const;
export const STAGE = { IDLE: 0, TO_STORE: 1, AT_STORE: 2, TO_DROP: 3, AT_DOOR: 4 } as const;
export const STATUS = { WAITING: 0, ASSIGNED: 1, PICKED: 2, DELIVERED: 3, CANCELLED: 4 } as const;
export const RISK = { OK: 0, TIGHT: 1, LATE: 2 } as const;

/** What a store hands a rider: enough to do the job without asking again. */
export interface Job { o: number; store: number; drop: number; ready: number }

export interface Ev {
  k: number; c: number; o: number; seq: number;
  n: number; x: number; y: number; st: number; eta: number;
  /** City time in ms when it happened on the device. */
  t: number;
  /** Order fields, only on PLACED. */
  store: number; drop: number; ready: number; promise: number; owner: string;
  /** Wall-clock ms when it reached the gateway. Used for latency only, never for decisions. */
  at: number;
}

/** The rider's phone and bike: ground truth the dispatcher only learns through events. */
export interface Device {
  id: number; from: number; node: number; edge: number; prog: number; path: number[];
  stage: number; wait: number; carry: Job | null; next: Job | null;
  seq: number; idle: number; inbox: { on: boolean; job: Job }[]; outbox: Ev[]; offline: boolean;
}

/** What the dispatcher believes about a rider. */
export interface Courier {
  id: number; x: number; y: number; node: number; stage: number; etaAt: number;
  carry: number; next: number; seen: number; lost: boolean; top: number; win: number;
}

export type Trigger = "new" | "review" | "closure" | "reopen" | "rain" | "outage" | "manual" | "field";
export interface Decision {
  id: number; t: number; o: number; c: number; from: number;
  kind: "assigned" | "moved" | "manual" | "waiting" | "corrected";
  why: Trigger; n: number; freeIn: number; ride: number; slack: number;
  /** Runner-up rider and how much worse that choice was, in cost ms. */
  alt: number; altBy: number;
  /** Nearest rider by travel time, their ride, and the order they were kept for (0 if none). */
  near: number; nearRide: number; nearFor: number;
}

export interface Order {
  id: number; store: number; drop: number; placed: number; ready: number; promise: number; owner: string;
  status: number; courier: number; pinned: boolean; hold: boolean; eta: number; risk: number; done: number;
}

export interface Trail { t: number; k: number; c: number }

export interface Counters {
  placed: number; delivered: number; onTime: number; doorMs: number; cancelled: number;
  applied: number; dup: number; lateEv: number; dead: number; shed: number;
  batches: number; cmpBatches: number; cmpWins: number; cmpGreedy: number; cmpMatch: number; moved: number;
  cmds: number; cmdErr: number; conflicts: number;
}

export interface Faults { dup: number; delay: number; corrupt: number; burst: number }

export interface State {
  seed: number; tick: number; policy: "match" | "greedy"; demand: number;
  rDemand: Rng; rNet: Rng; rDevice: Rng;
  nextOrder: number; nextDecision: number;
  devices: Device[]; couriers: Courier[]; orders: Order[]; archive: Order[];
  /** Physical truth at the store counter: who walked out with each order (0 = nobody, -1 = cancelled). */
  taken: Record<string, number>;
  net: { due: number; ev: Ev }[]; log: LogState; dispatch: Group; timeline: Group;
  conflating: boolean; pending: (Ev | null)[];
  /** Newest second applied from each partition. Silence is judged against this, so a slow consumer never looks like a lost rider. */
  heard: number[];
  closed: number[]; rain: { z: number; until: number }[]; offline: { z: number; until: number }[];
  faults: Faults; counters: Counters;
  decisions: Decision[]; trails: Record<string, Trail[]>;
  dirty: Trigger | ""; results: { id: string; r: CommandResult }[];
}

export type Role = "dispatcher" | "ops" | "customer";
export interface Session { role: Role; sub: string }

export type Command =
  | { type: "order.place"; x: number; y: number }
  | { type: "order.assign"; order: number; courier: number }
  | { type: "order.release"; order: number }
  | { type: "order.cancel"; order: number }
  | { type: "road.set"; edge: number; open: boolean }
  | { type: "rain.set"; zone: number; on: boolean }
  | { type: "region.set"; zone: number; online: boolean }
  | { type: "faults.set"; dup: number; delay: number; corrupt: number }
  | { type: "burst.start" }
  | { type: "worker.set"; worker: number; running: boolean };

export interface CommandResult { ok: boolean; code?: string; message?: string; order?: number; affected?: number }

export type CourierView = [id: number, x: number, y: number, stage: number, carry: number, next: number, lost: number];
export interface OrderView {
  id: number; s: number; st: number; d: number; t: number; r: number; p: number; e: number; k: number; c: number; n: number; h: number;
}
export interface Kpi { waiting: number; active: number; tight: number; late: number; idle: number; lost: number; delivered: number; onTime: number; doorMs: number }
export interface Delta {
  v: number; c: CourierView[]; o: OrderView[]; gone: number[]; dec: Decision[]; kpi: Kpi;
  closed?: number[]; rain?: number[]; offline?: number[]; dig?: number;
}
export interface Snapshot { v: number; c: CourierView[]; o: OrderView[]; closed: number[]; rain: number[]; offline: number[]; dec: Decision[]; kpi: Kpi; dig: number }
