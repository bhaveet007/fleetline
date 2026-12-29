import type { Frame } from "../../core/api.ts";
import type { FromWorker, ToWorker } from "./worker.ts";

export class ApiError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

export interface Link {
  kind: "worker" | "http";
  request<T>(method: "GET" | "POST", path: string, body?: unknown, token?: string): Promise<T>;
  /** Streams frames until closed. `onEnd` fires once, only when the other side ended it. */
  stream(token: string, since: number, epoch: string, onFrame: (f: Frame) => void, onEnd: (status: number) => void): () => void;
  reset(): Promise<void>;
  dispose(): void;
}

const unwrap = <T,>(status: number, body: unknown): T => {
  if (status < 300) return body as T;
  const e = (body as { error?: { code?: string; message?: string } } | null)?.error;
  throw new ApiError(status, e?.code ?? "unknown", e?.message ?? "Something went wrong. Try again.");
};

export function httpLink(): Link {
  return {
    kind: "http",
    async request(method, path, body, token) {
      let r: globalThis.Response;
      try {
        r = await fetch(path, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : null });
      } catch { throw new ApiError(0, "offline", "Can't reach the server. Trying again."); }
      return unwrap(r.status, await r.json().catch(() => null));
    },
    stream(token, since, epoch, onFrame, onEnd) {
      const stop = new AbortController();
      // Read the event stream with fetch so the session travels in a header, not in the address.
      void (async () => {
        let status = 0;
        try {
          const r = await fetch(`/api/stream?since=${since}&epoch=${epoch}`, { headers: { Authorization: `Bearer ${token}` }, signal: stop.signal });
          status = r.status;
          if (r.ok && r.body) {
            const reader = r.body.pipeThrough(new TextDecoderStream()).getReader(); let buf = "";
            for (;;) {
              const { value, done } = await reader.read(); if (done) break;
              buf += value; const parts = buf.split("\n\n"); buf = parts.pop()!;
              for (const p of parts) if (p.startsWith("data: ")) onFrame(JSON.parse(p.slice(6)) as Frame);
            }
          }
        } catch { /* reported below */ }
        if (!stop.signal.aborted) onEnd(status);
      })();
      return () => stop.abort();
    },
    async reset() { /* the server's city is shared; there is nothing local to clear */ },
    dispose() {},
  };
}

export function workerLink(onFatal: (message: string) => void): Link {
  const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  const wait = new Map<number, (r: { status: number; body: unknown }) => void>(), streams = new Map<number, { f: (f: Frame) => void; end: (s: number) => void }>();
  let n = 0; const send = (m: ToWorker) => w.postMessage(m);
  w.onerror = () => onFatal("The demo stopped unexpectedly. Reload the page to carry on.");
  w.onmessage = (ev: MessageEvent<FromWorker>) => {
    const m = ev.data;
    if (m.t === "res") { wait.get(m.id)?.(m.res); wait.delete(m.id); }
    else if (m.t === "frame") streams.get(m.id)?.f(m.f);
    else if (m.t === "ended") { streams.get(m.id)?.end(m.status); streams.delete(m.id); }
    else if (m.t === "fatal") onFatal(m.message);
  };
  return {
    kind: "worker",
    async request(method, path, body, token) {
      const id = ++n;
      const r = await new Promise<{ status: number; body: unknown }>((ok) => { wait.set(id, ok); send({ t: "req", id, req: { method, path, body, ...(token ? { token } : {}) } }); });
      return unwrap(r.status, r.body);
    },
    stream(token, since, epoch, f, end) {
      const id = ++n; streams.set(id, { f, end }); send({ t: "open", id, token, since, epoch });
      return () => { streams.delete(id); send({ t: "close", id }); };
    },
    async reset() { const id = ++n; await new Promise((ok) => { wait.set(id, ok); send({ t: "reset", id }); }); },
    dispose() { w.terminate(); },
  };
}

export const backendKind = (): "worker" | "http" =>
  document.querySelector<HTMLMetaElement>('meta[name="fleetline-backend"]')?.content === "http" ? "http" : "worker";
