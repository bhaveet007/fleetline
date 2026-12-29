import { useSyncExternalStore } from "react";
import type { CourierDetail, Frame, Metrics, OrderDetail, Track } from "../../core/api.ts";
import type { City } from "../../core/city.ts";
import type { Command, Decision, Delta, Kpi, Role, Snapshot } from "../../core/types.ts";
import { LiveView } from "../../core/view.ts";
import { ApiError, backendKind, httpLink, workerLink, type Link } from "./link.ts";

export type Tool = "select" | "drop" | "road" | "rain" | "signal";
export type Pick = { kind: "order" | "rider"; id: number } | null;
export interface Toast { id: number; text: string; bad?: boolean }
export interface SyncStats { state: "connecting" | "live" | "cut"; mode: string; caughtUp: number; checks: number; mismatches: number; reconnects: number; bytes: number }
export interface Mark { v: number; kind: string; ref: number }
export interface MapStats { fps: number; p95: number; draw: number }

const EMPTY: Kpi = { waiting: 0, active: 0, tight: 0, late: 0, idle: 0, lost: 0, delivered: 0, onTime: 0, doorMs: 0 };

/** Everything the screen knows. The map reads it directly each frame; React re-renders a few times a second. */
class Store {
  phase: "boot" | "ready" | "fatal" | "elsewhere" = "boot"; fatal = "";
  city!: City; link!: Link;
  role: Role | null = null; private token = "";
  live = new LiveView(); past: LiveView | null = null; playing = false; pastKpi: Kpi = EMPTY;
  kpi: Kpi = EMPTY; decisions: Decision[] = []; metrics: Metrics | null = null; tracks: Track[] = [];
  lat: { t: number; p50: number; p95: number; lag: number }[] = [];
  speed = 8; sync: SyncStats = { state: "connecting", mode: "", caughtUp: 0, checks: 0, mismatches: 0, reconnects: 0, bytes: 0 };
  series: number[][] = []; marks: Mark[] = [];
  tool: Tool = "select"; pick: Pick = null; order: OrderDetail | null = null; rider: CourierDetail | null = null; missing = false;
  toasts: Toast[] = []; tab = "orders"; dialog: "" | "how" | "palette" = ""; roundTrip = 0;
  guide = { open: true, done: new Set<string>(), note: "" };
  map: MapStats = { fps: 0, p95: 0, draw: 0 };
  onMotion: (() => void) | null = null;

  private n = 0; private subs = new Set<() => void>(); private timer = 0;
  private epoch = ""; private closeStream: (() => void) | null = null; private retry = 0; private serial = 0;

  subscribe = (f: () => void) => { this.subs.add(f); return () => { this.subs.delete(f); }; };
  version = () => this.n;
  /** Tell React now. */
  bump = () => { clearTimeout(this.timer); this.timer = 0; this.n++; for (const f of this.subs) f(); };
  /** Tell React soon; many calls become one render. */
  soon = () => { if (!this.timer) this.timer = window.setTimeout(this.bump, 180); };

  get view() { return this.past ?? this.live; }

  async start() {
    this.phase = "boot"; this.bump();
    this.link = backendKind() === "http" ? httpLink() : workerLink((m) => { this.phase = "fatal"; this.fatal = m; this.bump(); });
    try {
      this.city = await this.link.request<City>("GET", "/api/city");
      this.phase = "ready";
      const saved = sessionStorage.getItem("fleetline.session");
      if (saved) { const s = JSON.parse(saved) as { token: string; role: Role }; this.enter(s.token, s.role); }
    } catch (e) { this.phase = "fatal"; this.fatal = e instanceof Error ? e.message : "Fleetline couldn't start."; }
    this.bump();
  }

  // ---- session ----
  async signIn(role: Role) {
    try {
      const s = await this.link.request<{ token: string; role: Role }>("POST", "/api/session", { role });
      sessionStorage.setItem("fleetline.session", JSON.stringify(s)); this.enter(s.token, s.role);
    } catch (e) { this.say(e); }
  }
  private enter(token: string, role: Role) {
    this.token = token; this.role = role; this.tab = role === "ops" ? "platform" : "orders"; this.tool = "select";
    this.pick = null; this.order = null; this.rider = null; this.past = null; this.tracks = [];
    this.epoch = ""; this.connect();
    if (role !== "customer") void this.loadIndex();
    this.bump();
  }
  signOut = () => {
    this.closeStream?.(); this.closeStream = null; clearTimeout(this.retry); sessionStorage.removeItem("fleetline.session");
    this.role = null; this.token = ""; this.past = null; this.dialog = ""; this.pick = null; this.toasts = []; this.bump();
  };
  async reset() {
    this.closeStream?.(); await this.link.reset(); sessionStorage.removeItem("fleetline.session"); location.assign("/");
  }

  request = <T,>(method: "GET" | "POST", path: string, body?: unknown) => this.link.request<T>(method, path, body, this.token);

  // ---- stream: snapshot, then deltas; reconnect from the last version held ----
  private connect() {
    this.closeStream?.(); clearTimeout(this.retry);
    this.sync = { ...this.sync, state: this.sync.state === "cut" ? "cut" : "connecting" };
    this.closeStream = this.link.stream(this.token, this.live.v, this.epoch, this.frame, (status) => {
      this.closeStream = null;
      if (status === 401) { this.signOut(); this.say("Your session ended. Sign in again.", true); return; }
      this.sync = { ...this.sync, state: "cut", reconnects: this.sync.reconnects + 1 }; this.bump();
      this.retry = window.setTimeout(() => this.connect(), Math.min(8000, 500 * 2 ** Math.min(4, this.sync.reconnects)) * (0.7 + Math.random() * 0.6));
    });
  }
  /** Drop the connection for a while, to show that it catches up. */
  cut(ms: number) {
    this.closeStream?.(); this.closeStream = null; clearTimeout(this.retry);
    this.sync = { ...this.sync, state: "cut", reconnects: this.sync.reconnects + 1 }; this.bump();
    this.retry = window.setTimeout(() => this.connect(), ms);
  }

  private frame = (f: Frame) => {
    if (f.type === "hello") {
      this.epoch = f.epoch; this.speed = f.speed;
      let caught = 0;
      if (f.snapshot) this.load(f.snapshot);
      if (f.deltas) { caught = f.deltas.length; for (const d of f.deltas) this.delta(d); }
      this.sync = { ...this.sync, state: "live", mode: f.mode, caughtUp: caught }; this.bump();
    } else if (f.type === "delta") this.delta(f.d);
    else if (f.type === "metrics") {
      this.metrics = f.m; this.lat.push({ t: performance.now(), p50: f.m.latency[0], p95: f.m.latency[1], lag: f.m.lag }); if (this.lat.length > 120) this.lat.shift();
      this.soon();
    } else if (f.type === "speed") { this.speed = f.speed; this.bump(); }
    else { this.tracks = f.orders; this.onMotion?.(); this.soon(); }
  };
  private load(s: Snapshot) { this.live.load(s); this.kpi = s.kpi; this.decisions = s.dec.slice().reverse(); this.onMotion?.(); }
  private delta(d: Delta) {
    if (!this.live.apply(d)) { // a gap or a failed check: start again from a snapshot
      this.sync = { ...this.sync, mismatches: this.sync.mismatches + 1 }; this.epoch = ""; this.connect(); return;
    }
    if (d.dig !== undefined) this.sync = { ...this.sync, checks: this.sync.checks + 1 };
    this.kpi = d.kpi;
    if (d.dec.length) this.decisions = [...d.dec.slice().reverse(), ...this.decisions].slice(0, 150);
    if (d.v % 10 === 0) { this.series.push([d.v, d.kpi.active, d.kpi.tight, d.kpi.late, d.kpi.waiting]); if (this.series.length > 180) this.series.shift(); }
    if (!this.past) this.onMotion?.();
    this.soon();
  }
  async loadIndex() {
    try { const x = await this.request<{ marks: Mark[]; series: number[][] }>("GET", "/api/replay/index"); this.series = x.series; this.marks = x.marks; this.soon(); } catch { /* the strip fills in from live data */ }
  }

  // ---- commands ----
  async send(cmd: Command, id = `${Date.now().toString(36)}-${++this.serial}`): Promise<{ order?: number; code?: string; affected?: number } | null> {
    const t0 = performance.now();
    try {
      const r = await this.request<{ order?: number; code?: string; affected?: number }>("POST", "/api/commands", { id, cmd });
      this.roundTrip = performance.now() - t0; void this.loadIndexSoon(); return r;
    } catch (e) { this.say(e); return null; }
  }
  private loadIndexSoon() { if (this.role !== "customer") window.setTimeout(() => void this.loadIndex(), 400); }
  async setSpeed(speed: number) { try { await this.request("POST", "/api/speed", { speed }); } catch (e) { this.say(e); } }
  say = (m: unknown, bad = false) => {
    const text = m instanceof Error ? m.message : String(m), t: Toast = { id: ++this.serial, text, bad: bad || m instanceof ApiError };
    this.toasts = [...this.toasts.slice(-2), t]; this.bump();
    window.setTimeout(() => { this.toasts = this.toasts.filter((x) => x !== t); this.bump(); }, 5500);
  };

  // ---- selection ----
  select = (pick: Pick) => { this.pick = pick; this.order = null; this.rider = null; this.missing = false; this.bump(); void this.refresh(); };
  async refresh() {
    const p = this.pick; if (!p || this.role === "customer") return;
    try {
      if (p.kind === "order") {
        const o = await this.request<OrderDetail>("GET", `/api/orders/${p.id}`); if (this.pick !== p) return;
        this.order = o; const c = o.order.c && o.order.s < 3 ? await this.request<CourierDetail>("GET", `/api/couriers/${o.order.c}`) : null; if (this.pick === p) this.rider = c;
      } else { const r = await this.request<CourierDetail>("GET", `/api/couriers/${p.id}`); if (this.pick === p) this.rider = r; }
    } catch (e) { if (this.pick === p && e instanceof ApiError && e.status === 404) this.missing = true; }
    this.soon();
  }

  // ---- replay ----
  private chunk: { key: Snapshot; deltas: Delta[] } | null = null; private playTimer = 0; private seekId = 0;
  async seek(v: number) {
    const id = ++this.seekId, c = this.chunk;
    if (!c || v < c.key.v || v > (c.deltas[c.deltas.length - 1]?.v ?? c.key.v)) {
      try { const x = await this.request<{ key: Snapshot; deltas: Delta[] }>("GET", `/api/replay?from=${v}&count=240`); if (id !== this.seekId) return; this.chunk = x; }
      catch (e) { this.say(e); return; }
    }
    const k = this.chunk!, l = new LiveView(); l.load(k.key); this.pastKpi = k.key.kpi;
    for (const d of k.deltas) if (d.v <= v) { l.apply(d); this.pastKpi = d.kpi; }
    this.past = l; this.onMotion?.(); this.bump();
  }
  play(on: boolean) {
    this.playing = on; clearInterval(this.playTimer);
    if (on) this.playTimer = window.setInterval(() => {
      const p = this.past; if (!p) return this.play(false);
      const d = this.chunk?.deltas.find((x) => x.v === p.v + 1);
      if (d) { p.apply(d); this.pastKpi = d.kpi; this.onMotion?.(); this.soon(); }
      else if (p.v + 1 >= this.live.v) this.goLive();
      else { this.chunk = null; void this.seek(p.v + 1); }
    }, 1000 / (this.speed || 8));
    this.bump();
  }
  goLive = () => { this.seekId++; this.play(false); this.past = null; this.chunk = null; this.onMotion?.(); this.bump(); };

  // ---- guided path ----
  tick(step: string, note: string) { this.guide.done.add(step); this.guide.note = note; this.bump(); }
}

export const store = new Store();
export function useStore(): Store { useSyncExternalStore(store.subscribe, store.version); return store; }
