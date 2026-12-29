import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { map, rewind } from "../actions.ts";
import { store, useStore, type Tool } from "../store.ts";
import { riderName } from "../text.ts";
import { Icon, setTheme, themeNow } from "./bits.tsx";

export function Dialog({ title, close, children, className = "" }: { title: string; close: () => void; children: ReactNode; className?: string }) {
  const r = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = r.current!, back = document.activeElement as HTMLElement | null; d.showModal(); return () => { d.close(); back?.focus?.(); }; }, []);
  return <dialog ref={r} className={className} aria-label={title} onCancel={(e) => { e.preventDefault(); close(); }} onClick={(e) => { if (e.target === r.current) close(); }}>{children}</dialog>;
}
const shut = () => { store.dialog = ""; store.bump(); };

export function How() {
  const s = useStore(), local = s.link.kind === "worker", [sure, setSure] = useState(false);
  return (
    <Dialog title="How this demo works" close={shut} className="how">
      <button className="icon x" onClick={shut} aria-label="Close"><Icon n="close" /></button>
      <h2>How this demo works</h2>
      <p>{local ? <><b>This demo runs the backend in your browser.</b> The repository has the server version.</> : <><b>This page is connected to the Go server.</b> The hosted demo runs the same rules in the browser instead.</>} Calder Quay, its riders, stores and orders are made-up sample data.</p>
      <ul>
        <li><b>Riders are simulated; dispatch is not.</b> Simulated phones send positions and pickups through a network that repeats, delays and loses contact. The dispatcher only knows what those events tell it.</li>
        <li><b>Two versions, one set of rules.</b> The browser runs TypeScript, the server runs Go. Both must reproduce the same recorded 20-minute scenario, state for state, in the tests.</li>
        <li><b>The numbers are measured.</b> Latency is timed on every event as it passes through. Each worker is limited to 60 events per step, on purpose, so overload is something you can see.</li>
        <li><b>The city runs faster than life.</b> At 8×, a minute passes in 7.5 seconds.</li>
        <li><b>What's kept.</b> {local ? "The city is saved in this browser every few seconds, so a reload carries on. Replay covers the last 30 minutes of city time since the page loaded. Nothing you do leaves this device." : "The server saves the city and a journal of every change, and recovers from both after a crash."}</li>
      </ul>
      <h3>Keys</h3>
      <p className="keys"><kbd>O</kbd> order <kbd>C</kbd> close road <kbd>R</kbd> rain <kbd>S</kbd> signal <kbd>Space</kbd> pause <kbd>T</kbd> day or night <kbd>Ctrl K</kbd> find. On the map: arrows, <kbd>+</kbd> <kbd>-</kbd> <kbd>0</kbd>, <kbd>Enter</kbd>.</p>
      {local && <div className="acts">{sure ? <><span>This clears the saved city in this browser.</span><button className="danger" onClick={() => void s.reset()}>Start over</button><button onClick={() => setSure(false)}>Keep it</button></> : <button onClick={() => setSure(true)}>Reset the demo</button>}</div>}
    </Dialog>
  );
}

interface Item { name: string; hint: string; run: () => void }
export function Palette({ tools, pickTool }: { tools: { id: Tool; name: string; key: string }[]; pickTool: (t: Tool) => void }) {
  const s = useStore(), [q, setQ] = useState(""), [i, setI] = useState(0), c = s.city;
  const items = useMemo(() => {
    const t = q.trim().toLowerCase();
    const base: Item[] = [
      ...tools.map((x) => ({ name: x.name, hint: x.key, run: () => pickTool(x.id) })),
      { name: "Replay the last 3 minutes", hint: "", run: () => void rewind() }, { name: s.speed ? "Pause the city" : "Resume the city", hint: "Space", run: () => void s.setSpeed(s.speed ? 0 : 8) },
      { name: "Show the whole city", hint: "0", run: () => map.current?.home() }, { name: "Switch day or night", hint: "T", run: () => setTheme(themeNow() === "day" ? "night" : "day") },
      { name: "How this demo works", hint: "?", run: () => { s.dialog = "how"; } }, { name: "Change role", hint: "", run: s.signOut },
    ];
    if (!t) return base;
    const hit: Item[] = base.filter((x) => x.name.toLowerCase().includes(t));
    for (const o of s.live.orders.values()) if (hit.length < 12 && String(o.id).includes(t)) hit.push({ name: `Order ${o.id}`, hint: c.zones[c.nodeZone[o.d]!]!.name, run: () => { s.select({ kind: "order", id: o.id }); map.current?.goToNode(o.d); } });
    c.zones.forEach((z, n) => { if (hit.length < 14 && z.name.toLowerCase().includes(t)) hit.push({ name: z.name, hint: "zone", run: () => { const p = z.cells[Math.floor(z.cells.length / 2)]!; map.current?.goTo(p[0]!, p[1]!); void n; } }); });
    c.stores.forEach((z) => { if (hit.length < 14 && z.name.toLowerCase().includes(t)) hit.push({ name: z.name, hint: "store", run: () => map.current?.goToNode(z.node, 0.06) }); });
    for (const r of s.live.couriers.values()) if (hit.length < 18 && riderName(c, r[0]).toLowerCase().includes(t)) hit.push({ name: riderName(c, r[0]), hint: r[6] ? "out of contact" : r[4] ? `order ${r[4]}` : "rider", run: () => { s.select({ kind: "rider", id: r[0] }); map.current?.goTo(r[1], r[2]); } });
    return hit;
  }, [q]);
  const go = (x: Item | undefined) => { if (!x) return; s.dialog = ""; x.run(); s.bump(); };
  return (
    <Dialog title="Find or do" close={shut} className="palette">
      <input autoFocus value={q} placeholder="Order number, rider, store, zone or action" aria-label="Find or do" role="combobox" aria-expanded="true" aria-controls="pal" aria-activedescendant={`pal-${i}`}
        onChange={(e) => { setQ(e.target.value); setI(0); }} onKeyDown={(e) => { if (e.key === "ArrowDown") { e.preventDefault(); setI((i + 1) % Math.max(1, items.length)); } else if (e.key === "ArrowUp") { e.preventDefault(); setI((i - 1 + items.length) % Math.max(1, items.length)); } else if (e.key === "Enter") go(items[i]); }} />
      <ul id="pal" role="listbox">{items.map((x, n) => <li key={n} id={`pal-${n}`} role="option" aria-selected={n === i} onPointerMove={() => setI(n)} onClick={() => go(x)}><span>{x.name}</span><small>{x.hint}</small></li>)}</ul>
      {!items.length && <p className="empty">Nothing matches “{q}”.</p>}
    </Dialog>
  );
}
