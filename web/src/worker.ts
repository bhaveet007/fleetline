/// <reference lib="webworker" />
// The backend, running in this browser. Same core and same contract as the Go server.
import { Backend, type Frame, type Request, type Response } from "../../core/api.ts";
import type { City } from "../../core/city.ts";
import type { State } from "../../core/types.ts";
import cityUrl from "../../shared/city.json?url";

export type ToWorker =
  | { t: "req"; id: number; req: Request }
  | { t: "open"; id: number; token: string; since: number; epoch: string }
  | { t: "close"; id: number }
  | { t: "reset"; id: number };
export type FromWorker =
  | { t: "ready" } | { t: "fatal"; message: string }
  | { t: "res"; id: number; res: Response }
  | { t: "frame"; id: number; f: Frame } | { t: "ended"; id: number; status: number };

const post = (m: FromWorker) => postMessage(m);
const SAVE_EVERY = 5000, KEY = "city-v2";

// ---- IndexedDB: one record holding the engine state and the signing secret ----
const db = new Promise<IDBDatabase | null>((ok) => {
  try {
    const r = indexedDB.open("fleetline", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => ok(r.result); r.onerror = () => ok(null);
  } catch { ok(null); } // private windows: run without saving
});
async function kv<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest): Promise<T | undefined> {
  const d = await db; if (!d) return undefined;
  return new Promise((ok) => { const r = f(d.transaction("kv", mode).objectStore("kv")); r.onsuccess = () => ok(r.result as T); r.onerror = () => ok(undefined); });
}
interface Saved { state: State; secret: string }

/** Keyed hash for session tokens. Enough inside one browser; the Go server uses HMAC-SHA256. */
function signer(secret: string) {
  return (text: string) => {
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (const ch of `${secret}|${text}|${secret}`) { const c = ch.charCodeAt(0); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
  };
}
const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => x.toString(16).padStart(2, "0")).join("");

let backend: Backend, secret = "", saving = false;
const open = new Map<number, () => void>();

async function boot() {
  const res = await fetch(cityUrl);
  if (!res.ok) throw new Error("The city map didn't load.");
  const city = (await res.json()) as City;
  const saved = await kv<Saved>("readonly", (s) => s.get(KEY));
  secret = saved?.secret ?? hex(16);
  const make = (state: State | null) => new Backend(city, state, { epoch: hex(6), sign: signer(secret), clock: () => performance.now(), engineName: "This browser", warm: 900 });
  try { backend = make(saved?.state ?? null); } catch { backend = make(null); } // an unreadable save starts a fresh city
  if (!saved) await save(); // the signing secret must be stored before anyone signs in, or an early reload signs them out
  post({ t: "ready" });
  loop(); setInterval(() => backend.report(), 1000); setInterval(() => void save(), SAVE_EVERY);
}

let due = 0;
function loop() {
  const now = performance.now();
  if (backend.speed > 0) {
    const gap = 1000 / backend.speed;
    if (due < now - 1000) due = now; // after sleep, carry on from here instead of racing to catch up
    for (let i = 0; i < 4 && due <= now; i++) { backend.advance(); due += gap; }
    setTimeout(loop, Math.max(1, due - performance.now()));
  } else { due = now; setTimeout(loop, 60); }
}

async function save() {
  if (saving) return; saving = true;
  await kv("readwrite", (s) => s.put({ state: backend.engine.s, secret } satisfies Saved, KEY));
  saving = false;
}

const ready = boot().catch((e: unknown) => post({ t: "fatal", message: e instanceof Error ? e.message : "The demo couldn't start." }));

onmessage = async (ev: MessageEvent<ToWorker>) => {
  await ready; const m = ev.data;
  if (!backend) return;
  if (m.t === "req") {
    const res = await backend.handle(m.req);
    post({ t: "res", id: m.id, res });
    if (m.req.path.startsWith("/api/commands")) void save();
  } else if (m.t === "open") {
    const stop = backend.subscribe(m.token, m.since, m.epoch, (f) => post({ t: "frame", id: m.id, f }));
    if (stop) open.set(m.id, stop); else post({ t: "ended", id: m.id, status: 401 });
  } else if (m.t === "close") { open.get(m.id)?.(); open.delete(m.id); }
  else { saving = true; await kv("readwrite", (s) => s.delete(KEY)); post({ t: "res", id: m.id, res: { status: 200, body: {} } }); }
};
