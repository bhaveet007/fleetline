import { useEffect, useRef, useState } from "react";
import type { Track } from "../../../core/api.ts";
import { assign, dropOrder, map, setRain, setRoad, setSignal } from "../actions.ts";
import { CityMap, type Hover } from "../map/CityMap.ts";
import { store } from "../store.ts";
import { riderName, spare, statusText, storeName } from "../text.ts";

export interface Inset { l: number; r: number; t: number; b: number }

export function MapView({ mode, inset, track, label }: { mode: "desk" | "backdrop" | "customer"; inset: Inset; track?: Track | null; label: string }) {
  const host = useRef<HTMLDivElement>(null), [hover, setHover] = useState<Hover | null>(null);
  useEffect(() => {
    const m = new CityMap(host.current!, store.city, {
      onHover: setHover,
      onPick: (kind, id) => store.select(kind ? { kind, id } : null),
      onAssign: (o, r) => void assign(o, r),
      onUse: (tool, at) => {
        if (tool === "drop") void dropOrder(at.x, at.y);
        else if (tool === "road" && at.road >= 0) void setRoad(at.road, store.live.closed.includes(at.road));
        else if (tool === "rain" && at.zone >= 0) void setRain(at.zone, !store.live.rain.includes(at.zone));
        else if (tool === "signal" && at.zone >= 0) void setSignal(at.zone, store.live.offline.includes(at.zone));
      },
    });
    m.mode = mode; map.current = m; store.onMotion = () => m.sync(); m.sync();
    const theme = () => m.theme(); window.addEventListener("fleetline-theme", theme); void document.fonts.ready.then(theme);
    const t = setInterval(() => { const s = m.stats(); if (s) store.map = s; }, 1000);
    return () => { clearInterval(t); window.removeEventListener("fleetline-theme", theme); store.onMotion = null; map.current = null; m.destroy(); };
  }, [mode]);
  useEffect(() => { map.current?.setInset(inset); }, [inset.l, inset.r, inset.t, inset.b, mode]);
  useEffect(() => { if (map.current && track !== undefined) { map.current.track = track; map.current.sync(); } }, [track]);
  return (
    <div className="map" data-mode={mode} data-tool={store.past ? "select" : store.tool}>
      <div ref={host} className="canvas" tabIndex={mode === "backdrop" ? -1 : 0} role="application" aria-label={label} />
      {hover && <Tip h={hover} />}
    </div>
  );
}

function Tip({ h }: { h: Hover }) {
  const c = store.city, v = store.view; let a = "", b = "";
  if (h.kind === "order") { const o = v.orders.get(h.id); if (!o) return null; a = `Order ${o.id}, ${spare(o.p - o.e)}`; b = `${statusText(o)}${o.s < 2 && store.role === "dispatcher" && !store.past ? ". Drag onto a rider to reassign" : ""}`; }
  else if (h.kind === "rider") { const r = v.couriers.get(h.id); if (!r) return null; a = riderName(c, h.id); b = r[6] ? "Out of contact; last known position" : r[4] ? `Carrying order ${r[4]}${r[5] ? `, then ${r[5]}` : ""}` : r[5] ? `Collecting order ${r[5]}` : "Free"; }
  else if (h.kind === "store") { a = storeName(c, h.id); b = `${[...v.orders.values()].filter((o) => o.st === h.id && o.s < 2).length} orders to collect`; }
  else if (h.kind === "road") { a = c.names[c.edges[h.id]![4]]!; b = v.closed.includes(h.id) ? "Click to reopen" : "Click to close"; }
  else { a = c.zones[h.id]!.name; const rain = store.tool === "rain"; b = rain ? (v.rain.includes(h.id) ? "Click to stop the rain" : "Click for 10 minutes of rain") : v.offline.includes(h.id) ? "Click to restore the signal" : "Click to cut the signal"; }
  return <div className="tip" style={{ left: h.x, top: h.y }}><b>{a}</b><span>{b}</span></div>;
}
