import type { Candidate, Track } from "../../../core/api.ts";
import type { City } from "../../../core/city.ts";
import type { OrderView } from "../../../core/types.ts";
import { store, type Tool } from "../store.ts";
import { mins } from "../text.ts";
import { buildLots, buildShapes, roadAt, zoneAt, type Shapes } from "./geometry.ts";

export interface Hover { x: number; y: number; kind: "order" | "rider" | "store" | "road" | "zone"; id: number }
export interface MapHooks {
  onHover(h: Hover | null): void;
  onPick(kind: "order" | "rider" | null, id: number): void;
  onUse(tool: Tool, at: { x: number; y: number; road: number; zone: number }): void;
  onAssign(order: number, rider: number): void;
}
interface Mover { x: number; y: number; fx: number; fy: number; tx: number; ty: number; at: number; ms: number; a: number; st: number; carry: number; next: number; lost: number }

const VARS = ["sea", "land", "block", "park", "lot", "road", "road2", "road3", "case", "ink", "ink2", "halo", "rider", "idle", "ok", "tight", "late", "rain", "panel", "store"] as const;
type Paint = Record<(typeof VARS)[number], string>;

/**
 * Two stacked canvases: the city underneath, redrawn only when the view moves, and riders, orders and
 * weather on top, drawn every frame. Positions arrive a few times a second and are eased between.
 */
export class CityMap {
  private base: HTMLCanvasElement; private top: HTMLCanvasElement; private b: CanvasRenderingContext2D; private g: CanvasRenderingContext2D;
  private city: City; private shapes: Shapes; private lots: Path2D | null = null; private hooks: MapHooks;
  private w = 0; private h = 0; private dpr = 1; private p!: Paint;
  /** Screen = (world - c) * k + centre of the uncovered area. */
  private cx = 0; private cy = 0; private k = 0.01; private fit = 0.01;
  private goal: { cx: number; cy: number; k: number } | null = null;
  inset = { l: 0, r: 0, t: 0, b: 0 };
  private dirty = true; private raf = 0; private movers = new Map<number, Mover>(); private still = matchMedia("(prefers-reduced-motion: reduce)");
  private ptrs = new Map<number, { x: number; y: number }>(); private down: { x: number; y: number; moved: boolean; order: number } | null = null; private pinch = 0;
  private drag: { order: number; x: number; y: number; over: number; cand: Candidate[] } | null = null;
  private hover: Hover | null = null; private cross = false; private frames: number[] = []; private draws: number[] = []; private last = 0; private ro: ResizeObserver;
  private preview: number[] | null = null; private follow = 0; private touched = false;
  private pulses: { x: number; y: number; at: number; c: keyof Paint }[] = [];
  mode: "desk" | "backdrop" | "customer" = "desk"; track: Track | null = null;

  constructor(host: HTMLElement, city: City, hooks: MapHooks) {
    this.city = city; this.hooks = hooks; this.shapes = buildShapes(city);
    const mk = () => { const c = document.createElement("canvas"); c.setAttribute("aria-hidden", "true"); host.append(c); return c; };
    this.base = mk(); this.top = mk(); this.b = this.base.getContext("2d", { alpha: false })!; this.g = this.top.getContext("2d")!;
    this.theme();
    this.ro = new ResizeObserver(() => this.resize(host)); this.ro.observe(host); this.resize(host);
    host.addEventListener("pointerdown", this.pd); host.addEventListener("pointermove", this.pm); host.addEventListener("pointerup", this.pu); host.addEventListener("pointercancel", this.pc);
    host.addEventListener("pointerleave", () => this.setHover(null)); host.addEventListener("wheel", this.wheel, { passive: false }); host.addEventListener("keydown", this.key);
    host.addEventListener("focus", () => { this.cross = host.matches(":focus-visible"); }); host.addEventListener("blur", () => { this.cross = false; });
    this.raf = requestAnimationFrame(this.loop);
  }
  destroy() { cancelAnimationFrame(this.raf); this.ro.disconnect(); this.base.remove(); this.top.remove(); }

  theme() {
    const s = getComputedStyle(document.documentElement);
    this.p = Object.fromEntries(VARS.map((v) => [v, s.getPropertyValue(`--m-${v}`).trim() || s.getPropertyValue(`--${v}`).trim()])) as Paint; this.dirty = true;
  }
  private resize(host: HTMLElement) {
    const r = host.getBoundingClientRect(); this.w = r.width; this.h = r.height; this.dpr = Math.min(2, devicePixelRatio || 1);
    for (const c of [this.base, this.top]) { c.width = Math.round(this.w * this.dpr); c.height = Math.round(this.h * this.dpr); }
    this.setInset(this.inset, true);
  }
  setInset(i: { l: number; r: number; t: number; b: number }, force = false) {
    if (!force && i.l === this.inset.l && i.r === this.inset.r && i.t === this.inset.t && i.b === this.inset.b) return;
    this.inset = i;
    // Fit the built-up land, not the sea.
    const aw = Math.max(80, this.w - i.l - i.r), ah = Math.max(80, this.h - i.t - i.b), W = 90000, H = this.city.height;
    this.fit = Math.max(aw / W, ah / H);
    if (!this.touched || this.k < this.fit * 0.75) { this.k = this.fit; this.cx = 46000; this.cy = H / 2; }
    this.clamp(); this.dirty = true;
  }
  private get ox() { return this.inset.l + (this.w - this.inset.l - this.inset.r) / 2; }
  private get oy() { return this.inset.t + (this.h - this.inset.t - this.inset.b) / 2; }
  sx(x: number) { return (x - this.cx) * this.k + this.ox; }
  sy(y: number) { return (y - this.cy) * this.k + this.oy; }
  private wx(x: number) { return (x - this.ox) / this.k + this.cx; }
  private wy(y: number) { return (y - this.oy) / this.k + this.cy; }
  /** Keep the view on the city. Customers may bring any edge to the centre, because their pin sits there. */
  private clamp() {
    const { width: W, height: H } = this.city, free = this.mode === "customer", hw = free ? 0 : (this.w - this.inset.l - this.inset.r) / 2 / this.k, hh = free ? 0 : (this.h - this.inset.t - this.inset.b) / 2 / this.k;
    this.cx = Math.max(Math.min(hw, W / 2), Math.min(W, this.cx)); this.cy = hh * 2 >= H ? H / 2 : Math.max(hh, Math.min(H - hh, this.cy));
  }
  centre() { return { x: this.cx, y: this.cy }; }

  zoom(f: number, x = this.ox, y = this.oy) {
    const k = Math.max(this.fit, Math.min(0.32, this.k * f)), wx = this.wx(x), wy = this.wy(y);
    this.k = k; this.cx = wx - (x - this.ox) / k; this.cy = wy - (y - this.oy) / k; this.clamp(); this.touched = true; this.goal = null; this.dirty = true;
  }
  home() { this.goTo(46000, this.city.height / 2, this.fit); this.touched = false; }
  goTo(cx: number, cy: number, k = Math.max(this.k, this.fit * 2.6)) {
    this.touched = true;
    if (this.still.matches) { this.cx = cx; this.cy = cy; this.k = k; this.clamp(); this.dirty = true; } else this.goal = { cx, cy, k };
  }
  goToNode(n: number, k?: number) { this.goTo(this.city.nodes[n * 2]!, this.city.nodes[n * 2 + 1]!, k); }
  pulse(x: number, y: number, c: "ok" | "tight" | "late" | "rain" | "ink" = "ink") { this.pulses.push({ x, y, at: performance.now(), c }); }

  // ---------------------------------------------------------------- data in
  /** Called whenever positions changed. */
  sync() {
    const now = performance.now(), ms = Math.min(1100, (2150 / (store.speed || 8)));
    const put = (id: number, x: number, y: number, st: number, carry: number, next: number, lost: number) => {
      const m = this.movers.get(id);
      if (!m) { this.movers.set(id, { x, y, fx: x, fy: y, tx: x, ty: y, at: now, ms, a: 0, st, carry, next, lost }); return; }
      if (x !== m.tx || y !== m.ty) {
        const dx = x - m.x, dy = y - m.y; if (dx * dx + dy * dy > 100) m.a = Math.atan2(dy, dx);
        m.fx = m.x; m.fy = m.y; m.tx = x; m.ty = y; m.at = now; m.ms = store.past && !store.playing ? 160 : ms;
      }
      m.st = st; m.carry = carry; m.next = next; m.lost = lost;
    };
    if (this.mode === "customer") {
      const r = this.track?.rider; if (r && r.x >= 0) put(1, r.x, r.y, r.stage, 1, 0, r.lost ? 1 : 0); else this.movers.clear();
    } else if (this.mode === "backdrop") { const q = this.preview; if (q) for (let i = 0; i < q.length; i += 2) put(i / 2 + 1, q[i]!, q[i + 1]!, 3, 1, 0, 0); }
    else for (const c of store.view.couriers.values()) put(...c);
  }
  setPreview(p: number[]) { this.preview = p; this.sync(); }

  // ---------------------------------------------------------------- frame loop
  private loop = (t: number) => {
    this.raf = requestAnimationFrame(this.loop);
    const t0 = performance.now();
    if (this.last) { this.frames.push(t - this.last); if (this.frames.length > 120) this.frames.shift(); }
    this.last = t;
    if (this.goal) {
      const g = this.goal, e = 0.14; this.cx += (g.cx - this.cx) * e; this.cy += (g.cy - this.cy) * e; this.k *= (g.k / this.k) ** e; this.dirty = true;
      if (Math.abs(g.k / this.k - 1) < 0.004 && Math.hypot(g.cx - this.cx, g.cy - this.cy) * this.k < 0.5) this.goal = null;
    }
    for (const m of this.movers.values()) { const f = Math.min(1, (t0 - m.at) / m.ms); m.x = m.fx + (m.tx - m.fx) * f; m.y = m.fy + (m.ty - m.fy) * f; }
    if (this.follow) { const m = this.movers.get(this.follow); if (m && !this.goal) { this.cx = m.x; this.cy = m.y; this.dirty = true; } }
    if (this.dirty) { this.dirty = false; this.drawBase(); }
    this.drawTop(t0);
    this.draws.push(performance.now() - t0); if (this.draws.length > 120) this.draws.shift();
  };
  setFollow(id: number) { this.follow = id; }
  /** Real frame timings from the last 120 frames. */
  stats() {
    if (this.frames.length < 10) return null;
    const f = this.frames.slice().sort((a, b) => a - b), d = this.draws.slice().sort((a, b) => a - b), at = (a: number[], q: number) => a[Math.min(a.length - 1, Math.floor(a.length * q))]!;
    return { fps: 1000 / (f.reduce((a, b) => a + b, 0) / f.length), p95: at(f, 0.95), draw: at(d, 0.95) };
  }

  private world(c: CanvasRenderingContext2D) { const s = this.k * this.dpr; c.setTransform(s, 0, 0, s, (this.ox - this.cx * this.k) * this.dpr, (this.oy - this.cy * this.k) * this.dpr); }
  private screen(c: CanvasRenderingContext2D) { c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); }

  private drawBase() {
    const c = this.b, p = this.p, s = this.shapes, k = this.k, px = 1 / k;
    this.screen(c); c.fillStyle = p.sea; c.fillRect(0, 0, this.w, this.h);
    this.world(c); c.lineJoin = c.lineCap = "round";
    c.fillStyle = p.land; c.fill(s.land); c.fillStyle = p.block; c.fill(s.blocks); c.fillStyle = p.park; c.fill(s.parks);
    if (k > 0.035) { this.lots ??= buildLots(this.city); c.globalAlpha = Math.min(1, (k - 0.035) / 0.02); c.fillStyle = p.lot; c.fill(this.lots); c.globalAlpha = 1; }
    c.fillStyle = p.sea; c.fill(s.river);
    const wide = (m: number, min: number) => Math.max(m, min * px);
    c.strokeStyle = p.case; c.lineWidth = wide(210, 2.6) + 2.4 * px; c.stroke(s.roads[2]); c.lineWidth = wide(150, 2.2) + 2.4 * px; c.stroke(s.bridges);
    c.strokeStyle = p.road; c.lineWidth = wide(80, 0.7); c.stroke(s.roads[0]);
    c.strokeStyle = p.road2; c.lineWidth = wide(120, 1.3); c.stroke(s.roads[1]);
    c.strokeStyle = p.road3; c.lineWidth = wide(190, 2.4); c.stroke(s.roads[2]);
    this.screen(c); c.textAlign = "center"; c.textBaseline = "middle"; c.lineJoin = "round";
    if (this.mode === "backdrop") return;
    c.font = `600 ${k > 0.03 ? 15 : 12}px "Barlow Semi Condensed", sans-serif`; c.letterSpacing = "0.06em"; c.lineWidth = 4; c.strokeStyle = p.halo; c.fillStyle = p.ink2;
    for (const l of s.labels) { const x = this.sx(l.x), y = this.sy(l.y); c.strokeText(l.text, x, y); c.fillText(l.text, x, y); }
    c.letterSpacing = "0px"; c.font = `500 11px "Barlow Semi Condensed", sans-serif`;
    if (k > this.fit * 1.25) for (const l of s.bridgeLabels) { const x = this.sx(l.x) + 14, y = this.sy(l.y); c.textAlign = "left"; c.strokeText(l.text, x, y); c.fillText(l.text, x, y); }
  }

  private node(n: number): [number, number] { return [this.sx(this.city.nodes[n * 2]!), this.sy(this.city.nodes[n * 2 + 1]!)]; }
  private seen(x: number, y: number, m = 30) { return x > -m && y > -m && x < this.w + m && y < this.h + m; }

  private drawTop(t: number) {
    const c = this.g, p = this.p; this.screen(c); c.clearRect(0, 0, this.w, this.h); c.lineCap = "round"; c.lineJoin = "round";
    if (this.mode === "customer") { this.drawTrack(t); this.crosshair(); return; }
    if (this.mode === "desk") { this.drawZones(t); this.drawRoads(); this.drawStores(); this.drawRoute(); this.drawOrders(t); }
    this.drawRiders();
    if (this.mode === "desk") { this.drawDrag(); this.drawPulses(t); this.crosshair(); }
    c.fillStyle = p.ink;
  }

  private drawZones(t: number) {
    const c = this.g, p = this.p, v = store.view, tool = store.tool, hot = this.hover?.kind === "zone" ? this.hover.id : -1;
    if (tool === "rain" || tool === "signal") {
      this.world(c); c.strokeStyle = p.ink2; c.globalAlpha = 0.6; c.lineWidth = 1.2 / this.k; c.stroke(this.shapes.zoneLines);
      if (hot >= 0) { c.globalAlpha = 0.18; c.fillStyle = tool === "rain" ? p.rain : p.ink; c.fill(this.shapes.zones[hot]!); } c.globalAlpha = 1; this.screen(c);
    }
    for (const z of v.offline) {
      c.save(); this.world(c); c.clip(this.shapes.zones[z]!); this.screen(c); c.fillStyle = p.sea; c.globalAlpha = 0.55; c.fillRect(0, 0, this.w, this.h);
      c.globalAlpha = 0.5; c.strokeStyle = p.ink2; c.lineWidth = 1; c.beginPath(); for (let i = -this.h; i < this.w; i += 9) { c.moveTo(i, 0); c.lineTo(i + this.h, this.h); } c.stroke(); c.restore();
    }
    for (const z of v.rain) {
      c.save(); this.world(c); c.clip(this.shapes.zones[z]!); this.screen(c); c.fillStyle = p.rain; c.globalAlpha = 0.16; c.fillRect(0, 0, this.w, this.h);
      c.globalAlpha = 0.65; c.strokeStyle = p.rain; c.lineWidth = 1.1; c.beginPath();
      const fall = this.still.matches ? 0 : t * 0.42, n = Math.round((this.w * this.h) / 1500);
      for (let i = 0; i < n; i++) { const x = (i * 7919) % (this.w + 60), y = ((i * 104729) % this.h + fall * (0.8 + (i % 5) * 0.1)) % this.h; c.moveTo(x, y); c.lineTo(x - 2.5, y + 10); } c.stroke(); c.restore();
    }
    // Names stay readable on top of the hatch and the rain.
    c.font = `600 12px "Barlow Semi Condensed", sans-serif`; c.textAlign = "center"; c.textBaseline = "middle";
    for (const [l, word] of [...v.rain.map((z) => [z, "rain"] as const), ...v.offline.map((z) => [z, "no signal"] as const)]) {
      const at = this.shapes.labels[l]!, x = this.sx(at.x), y = this.sy(at.y) + (word === "rain" ? 0 : v.rain.includes(l) ? 20 : 0); this.tag(x, y, `${at.text}: ${word}`);
    }
  }
  private tag(x: number, y: number, text: string, bg = this.p.panel, fg = this.p.ink) {
    const c = this.g, w = c.measureText(text).width + 14; c.fillStyle = bg; c.beginPath(); c.roundRect(x - w / 2, y - 10, w, 20, 3); c.fill(); c.fillStyle = fg; c.fillText(text, x, y + 0.5);
  }

  private drawRoads() {
    const c = this.g, p = this.p, n = this.city.nodes, seg = (e: number) => { const [a, b] = this.city.edges[e]!; return [this.sx(n[a * 2]!), this.sy(n[a * 2 + 1]!), this.sx(n[b * 2]!), this.sy(n[b * 2 + 1]!)] as const; };
    if (store.tool === "road" && this.hover?.kind === "road") { const [x, y, u, v] = seg(this.hover.id); c.strokeStyle = p.ink; c.lineWidth = Math.max(5, 200 * this.k); c.beginPath(); c.moveTo(x, y); c.lineTo(u, v); c.stroke(); }
    for (const e of store.view.closed) {
      const [x, y, u, v] = seg(e); if (!this.seen((x + u) / 2, (y + v) / 2, 200)) continue;
      c.strokeStyle = p.panel; c.lineWidth = Math.max(6, 230 * this.k); c.beginPath(); c.moveTo(x, y); c.lineTo(u, v); c.stroke();
      c.lineCap = "butt"; c.strokeStyle = p.late; c.lineWidth = Math.max(4, 170 * this.k); c.setLineDash([5, 4]); c.stroke(); c.setLineDash([]); c.lineCap = "round";
      const mx = (x + u) / 2, my = (y + v) / 2; c.fillStyle = p.late; c.beginPath(); c.arc(mx, my, 8, 0, 7); c.fill(); c.fillStyle = p.panel; c.fillRect(mx - 4.5, my - 1.4, 9, 2.8);
    }
  }

  private drawStores() {
    const c = this.g, p = this.p, r = this.k > 0.03 ? 5 : 3.2, hot = this.hover?.kind === "store" ? this.hover.id : -1;
    this.city.stores.forEach((s, i) => {
      const [x, y] = this.node(s.node); if (!this.seen(x, y)) return;
      c.fillStyle = p.panel; c.fillRect(x - r - 1.5, y - r - 1.5, 2 * r + 3, 2 * r + 3); c.fillStyle = p.store; c.fillRect(x - r, y - r, 2 * r, 2 * r);
      if (this.k > 0.045 || i === hot) { c.font = `500 12px "Barlow Semi Condensed", sans-serif`; c.textAlign = "left"; c.textBaseline = "middle"; c.lineWidth = 4; c.strokeStyle = p.halo; c.strokeText(s.name, x + r + 5, y); c.fillStyle = p.ink; c.fillText(s.name, x + r + 5, y); }
    });
  }

  private riskPaint(o: { k: number }) { return o.k === 2 ? this.p.late : o.k === 1 ? this.p.tight : this.p.ok; }
  /** Order drop-offs. Shape carries the state as well as colour: ring = fine, triangle = tight, diamond = late. */
  private pin(x: number, y: number, k: number, on: boolean, big = 1) {
    const c = this.g, p = this.p; c.beginPath();
    const r = (k === 0 ? 2.6 : k === 1 ? 5 : 5.5) * (this.k > 0.03 ? 1.4 : 1) * big;
    if (k === 0) c.arc(x, y, r, 0, 7);
    else if (k === 1) { c.moveTo(x, y - r); c.lineTo(x + r, y + r * 0.8); c.lineTo(x - r, y + r * 0.8); c.closePath(); }
    else { c.moveTo(x, y - r); c.lineTo(x + r, y); c.lineTo(x, y + r); c.lineTo(x - r, y); c.closePath(); }
    c.lineWidth = 3; c.strokeStyle = p.panel; c.stroke();
    if (k === 0 && !on) { c.lineWidth = 1.5; c.strokeStyle = p.ok; c.fillStyle = p.panel; c.fill(); c.stroke(); } else { c.fillStyle = this.riskPaint({ k }); c.fill(); }
  }
  private drawOrders(t: number) {
    const c = this.g, p = this.p, list = [...store.view.orders.values()].filter((o) => o.s < 3).sort((a, b) => a.k - b.k);
    for (const o of list) {
      const [x, y] = this.node(o.d); if (!this.seen(x, y)) continue;
      const on = store.pick?.kind === "order" && store.pick.id === o.id;
      if (o.s === 0 && !o.h) { // nobody has it yet
        const f = this.still.matches ? 0.4 : (t / 1200) % 1; c.beginPath(); c.arc(x, y, 5 + f * 11, 0, 7); c.globalAlpha = 1 - f; c.lineWidth = 1.6; c.strokeStyle = p.ink; c.stroke(); c.globalAlpha = 1;
      }
      this.pin(x, y, o.k, on, on ? 1.5 : 1);
      if (on) { c.beginPath(); c.arc(x, y, 14, 0, 7); c.lineWidth = 2; c.strokeStyle = p.ink; c.stroke(); }
    }
  }

  private drawRiders() {
    const c = this.g, p = this.p, s = Math.min(1.9, this.mode === "customer" ? 1.8 : Math.max(this.w < 600 ? 0.95 : 1.05, this.k * 34)), sel = store.pick?.kind === "rider" ? store.pick.id : 0;
    // One path per look keeps this to a handful of draw calls.
    const paths = { busy: new Path2D(), pickup: new Path2D(), idle: new Path2D(), lost: new Path2D() };
    for (const [id, m] of this.movers) {
      const x = this.sx(m.x), y = this.sy(m.y); if (!this.seen(x, y)) continue;
      const q = m.lost ? paths.lost : m.carry ? paths.busy : m.next ? paths.pickup : paths.idle;
      if (m.lost) { q.moveTo(x - 3 * s, y - 3 * s); q.lineTo(x + 3 * s, y + 3 * s); q.moveTo(x + 3 * s, y - 3 * s); q.lineTo(x - 3 * s, y + 3 * s); }
      else if (!m.carry && !m.next) { q.moveTo(x + 2 * s, y); q.arc(x, y, 2 * s, 0, 7); }
      else { const a = Math.cos(m.a) * s, b = Math.sin(m.a) * s; q.moveTo(x + a * 6, y + b * 6); q.lineTo(x - a * 4 - b * 3.4, y - b * 4 + a * 3.4); q.lineTo(x - a * 2, y - b * 2); q.lineTo(x - a * 4 + b * 3.4, y - b * 4 - a * 3.4); q.closePath(); }
      if (id === sel || (this.drag && this.drag.over === id)) { c.beginPath(); c.arc(x, y, 13, 0, 7); c.lineWidth = 2; c.strokeStyle = p.ink; c.stroke(); }
    }
    c.fillStyle = p.idle; c.fill(paths.idle);
    c.lineWidth = 3; c.strokeStyle = p.panel; c.stroke(paths.busy); c.stroke(paths.pickup);
    c.fillStyle = p.rider; c.fill(paths.busy);
    c.fillStyle = p.panel; c.fill(paths.pickup); c.lineWidth = 1.5; c.strokeStyle = p.rider; c.stroke(paths.pickup);
    c.lineWidth = 2; c.strokeStyle = p.idle; c.stroke(paths.lost);
  }

  private line(pts: number[], colour: string, w: number, dash: number[] = []) {
    const c = this.g; c.beginPath(); for (let i = 0; i < pts.length; i += 2) { const x = this.sx(pts[i]!), y = this.sy(pts[i + 1]!); if (i) c.lineTo(x, y); else c.moveTo(x, y); }
    c.setLineDash([]); c.strokeStyle = this.p.panel; c.lineWidth = w + 3; c.stroke(); c.setLineDash(dash); c.strokeStyle = colour; c.lineWidth = w; c.stroke(); c.setLineDash([]);
  }
  private drawRoute() {
    if (!store.pick || store.past) return;
    const n = this.city.nodes, at = (v: number) => [n[v * 2]!, n[v * 2 + 1]!] as const, r = store.rider, o = store.order?.order;
    if (o && o.s < 2) { const a = at(this.city.stores[o.st]!.node), b = at(o.d); this.line([...a, ...b], this.p.ink2, 1.5, [3, 5]); }
    if (r && r.path.length > 2) { const m = this.movers.get(r.id); this.line(m ? [m.x, m.y, ...r.path] : r.path, this.p.ink, 2.4); }
    if (o && o.s < 2) { const [x, y] = this.node(this.city.stores[o.st]!.node); this.g.strokeStyle = this.p.ink; this.g.lineWidth = 2; this.g.strokeRect(x - 8, y - 8, 16, 16); }
  }

  private drawDrag() {
    const d = this.drag; if (!d) return; const c = this.g, p = this.p, o = store.live.orders.get(d.order); if (!o) return;
    const [x, y] = this.node(o.d), m = this.movers.get(d.over), ex = m ? this.sx(m.x) : d.x, ey = m ? this.sy(m.y) : d.y;
    c.font = `600 12px "Barlow Semi Condensed", sans-serif`; c.textAlign = "center"; c.textBaseline = "middle";
    for (const k of d.cand.slice(0, 5)) { const q = this.movers.get(k.c); if (!q) continue; const u = this.sx(q.x), v = this.sy(q.y); c.beginPath(); c.arc(u, v, 11, 0, 7); c.lineWidth = 1.5; c.strokeStyle = k.slack < 0 ? p.late : p.ok; c.stroke(); if (k.c !== d.over) this.tag(u, v - 22, k.slack < 0 ? `${mins(k.slack)} late` : `there in ${mins(k.freeIn + k.ride)}`); }
    c.setLineDash([6, 5]); c.lineWidth = 2; c.strokeStyle = p.ink; c.beginPath(); c.moveTo(x, y); c.lineTo(ex, ey); c.stroke(); c.setLineDash([]);
    const k = d.cand.find((q) => q.c === d.over);
    this.tag(ex, ey + 26, m ? `Give to ${this.city.couriers[d.over - 1]}${k ? `, ${k.slack < 0 ? `${mins(k.slack)} late` : `${mins(k.slack)} to spare`}` : ""}` : "Drop on a rider", p.ink, p.panel);
  }
  private drawPulses(t: number) {
    const c = this.g; this.pulses = this.pulses.filter((q) => t - q.at < 1400);
    for (const q of this.pulses) { const f = this.still.matches ? 0.3 : (t - q.at) / 1400; c.beginPath(); c.arc(this.sx(q.x), this.sy(q.y), 6 + f * 60, 0, 7); c.globalAlpha = 1 - f; c.lineWidth = 2.5; c.strokeStyle = this.p[q.c]; c.stroke(); c.globalAlpha = 1; }
  }
  private crosshair() {
    if (!this.cross || this.mode === "backdrop") return; const c = this.g, x = this.ox, y = this.oy;
    c.strokeStyle = this.p.ink; c.lineWidth = 2; c.beginPath(); c.moveTo(x - 12, y); c.lineTo(x - 4, y); c.moveTo(x + 4, y); c.lineTo(x + 12, y); c.moveTo(x, y - 12); c.lineTo(x, y - 4); c.moveTo(x, y + 4); c.lineTo(x, y + 12); c.stroke();
  }
  private drawTrack(t: number) {
    const tr = this.track; if (!tr) return; const c = this.g, p = this.p, m = this.movers.get(1);
    if (m && tr.path.length > 2) this.line([m.x, m.y, ...tr.path], p.ink, 3);
    const [sx, sy] = this.node(this.city.stores[tr.store]!.node), [x, y] = this.node(tr.drop);
    if (tr.status < 2) { c.fillStyle = p.panel; c.fillRect(sx - 9, sy - 9, 18, 18); c.fillStyle = p.store; c.fillRect(sx - 6, sy - 6, 12, 12); }
    if (tr.status < 3) { const f = this.still.matches ? 0.4 : (t / 1800) % 1; c.beginPath(); c.arc(x, y, 9 + f * 18, 0, 7); c.globalAlpha = 1 - f; c.lineWidth = 2; c.strokeStyle = p.ink; c.stroke(); c.globalAlpha = 1; }
    c.beginPath(); c.arc(x, y, 9, 0, 7); c.fillStyle = p.panel; c.fill(); c.beginPath(); c.arc(x, y, 6, 0, 7); c.fillStyle = tr.status === 3 ? p.ok : p.ink; c.fill();
    this.drawRiders();
  }

  // ---------------------------------------------------------------- pointer and keyboard
  private near(x: number, y: number, touch: boolean): Hover | null {
    const R = touch ? 24 : 13; let best: Hover | null = null, bd = R * R;
    const test = (kind: Hover["kind"], id: number, px: number, py: number, bonus = 0) => { const d = (px - x) ** 2 + (py - y) ** 2 - bonus; if (d < bd) { bd = d; best = { x: px, y: py, kind, id }; } };
    for (const o of store.view.orders.values()) if (o.s < 3) { const [px, py] = this.node(o.d); test("order", o.id, px, py, o.k * 14); }
    for (const [id, m] of this.movers) test("rider", id, this.sx(m.x), this.sy(m.y));
    if (!best) this.city.stores.forEach((s, i) => { const [px, py] = this.node(s.node); test("store", i, px, py); });
    return best;
  }
  private riderNear(x: number, y: number) { let b = 0, bd = 34 * 34; for (const [id, m] of this.movers) { if (m.lost) continue; const d = (this.sx(m.x) - x) ** 2 + (this.sy(m.y) - y) ** 2; if (d < bd) { bd = d; b = id; } } return b; }
  private setHover(h: Hover | null) { if (h?.kind === this.hover?.kind && h?.id === this.hover?.id) { if (h) this.hover = h; return; } this.hover = h; this.hooks.onHover(h); }
  private probe(x: number, y: number, touch: boolean) {
    if (this.mode !== "desk") return;
    const t = store.past ? "select" : store.tool, wx = this.wx(x), wy = this.wy(y);
    if (t === "select") this.setHover(this.near(x, y, touch));
    else if (t === "road") { const e = roadAt(this.city, wx, wy, 26 / this.k); this.setHover(e < 0 ? null : { x, y, kind: "road", id: e }); }
    else if (t === "drop") this.setHover(null);
    else { const z = zoneAt(this.city, wx, wy); this.setHover(z < 0 ? null : { x, y, kind: "zone", id: z }); }
  }
  private at(e: { clientX: number; clientY: number }) { const r = this.top.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  private pd = (e: PointerEvent) => {
    if (e.button || this.mode === "backdrop") return; const q = this.at(e); (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    this.ptrs.set(e.pointerId, q); this.goal = null;
    if (this.ptrs.size === 2) { const [a, b] = [...this.ptrs.values()] as [typeof q, typeof q]; this.pinch = Math.hypot(a.x - b.x, a.y - b.y); this.down = null; this.drag = null; return; }
    let order = 0;
    if (this.mode === "desk" && store.tool === "select" && store.role === "dispatcher" && !store.past) {
      const h = this.near(q.x, q.y, e.pointerType === "touch"); const o = h?.kind === "order" ? store.live.orders.get(h.id) : undefined;
      if (o && o.s < 2 && !o.h) order = o.id;
    }
    this.down = { ...q, moved: false, order };
  };
  private pm = (e: PointerEvent) => {
    const q = this.at(e), old = this.ptrs.get(e.pointerId);
    if (!old) { this.probe(q.x, q.y, false); return; }
    this.ptrs.set(e.pointerId, q);
    if (this.ptrs.size === 2) { const [a, b] = [...this.ptrs.values()] as [typeof q, typeof q], d = Math.hypot(a.x - b.x, a.y - b.y); if (this.pinch) this.zoom(d / this.pinch, (a.x + b.x) / 2, (a.y + b.y) / 2); this.pinch = d; return; }
    const dn = this.down; if (!dn) return;
    if (!dn.moved && Math.hypot(q.x - dn.x, q.y - dn.y) < 6) return;
    if (!dn.moved && dn.order) this.beginDrag(dn.order, q.x, q.y);
    dn.moved = true;
    if (this.drag) { this.drag.x = q.x; this.drag.y = q.y; this.drag.over = this.riderNear(q.x, q.y); return; }
    this.touched = true; this.follow = 0; this.cx -= (q.x - old.x) / this.k; this.cy -= (q.y - old.y) / this.k; this.clamp(); this.dirty = true; this.setHover(null);
  };
  private pu = (e: PointerEvent) => {
    const q = this.at(e), dn = this.down, d = this.drag; this.ptrs.delete(e.pointerId); this.down = null; this.drag = null; if (this.ptrs.size < 2) this.pinch = 0;
    if (d) { if (d.over) this.hooks.onAssign(d.order, d.over); return; }
    if (dn && !dn.moved && this.mode === "desk") this.act(q.x, q.y, e.pointerType === "touch");
  };
  private pc = (e: PointerEvent) => { this.ptrs.delete(e.pointerId); this.down = null; this.drag = null; };
  private act(x: number, y: number, touch: boolean) {
    this.probe(x, y, touch); const h = this.hover, t = store.past ? "select" : store.tool, wx = this.wx(x), wy = this.wy(y);
    if (t === "select") { if (h && (h.kind === "order" || h.kind === "rider")) this.hooks.onPick(h.kind, h.id); else this.hooks.onPick(null, 0); }
    else this.hooks.onUse(t, { x: Math.round(wx), y: Math.round(wy), road: h?.kind === "road" ? h.id : -1, zone: h?.kind === "zone" ? h.id : -1 });
    if (touch) this.setHover(null);
  }
  /** Start dragging an order from the list instead of the map. */
  beginDrag(order: number, x: number, y: number) {
    const d = { order, x, y, over: 0, cand: [] as Candidate[] }; this.drag = d; this.setHover(null);
    store.request<Candidate[]>("GET", `/api/orders/${order}/candidates`).then((c) => { d.cand = c; }, () => {});
  }
  outsideMove(clientX: number, clientY: number) { if (this.drag) { const q = this.at({ clientX, clientY }); this.drag.x = q.x; this.drag.y = q.y; this.drag.over = this.riderNear(q.x, q.y); } }
  outsideEnd(drop: boolean) { const d = this.drag; this.drag = null; if (d?.over && drop) this.hooks.onAssign(d.order, d.over); }

  private wheel = (e: WheelEvent) => { if (this.mode === "backdrop") return; e.preventDefault(); const q = this.at(e); this.follow = 0; this.zoom(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0016)), q.x, q.y); };
  private key = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return; const s = 70 / this.k; this.cross = true;
    const pan = (x: number, y: number) => { this.touched = true; this.follow = 0; this.goal = null; this.cx += x; this.cy += y; this.clamp(); this.dirty = true; };
    if (e.key === "ArrowLeft") pan(-s, 0); else if (e.key === "ArrowRight") pan(s, 0); else if (e.key === "ArrowUp") pan(0, -s); else if (e.key === "ArrowDown") pan(0, s);
    else if (e.key === "+" || e.key === "=") this.zoom(1.35); else if (e.key === "-") this.zoom(1 / 1.35); else if (e.key === "0") this.home();
    else if (e.key === "Enter" && this.mode === "desk") this.act(this.ox, this.oy, true);
    else return;
    e.preventDefault();
  };
}
export type { OrderView };
