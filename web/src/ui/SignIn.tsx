import { useEffect, useState } from "react";
import type { Role } from "../../../core/types.ts";
import { map } from "../actions.ts";
import { useStore } from "../store.ts";
import { Credits, ThemeButton } from "./bits.tsx";
import { MapView } from "./MapView.tsx";

const ROLES: { role: Role; name: string; can: string }[] = [
  { role: "dispatcher", name: "Dispatcher", can: "Run the evening: orders, riders, roads and weather" },
  { role: "ops", name: "Ops lead", can: "Watch the platform, break parts of it, compare rules" },
  { role: "customer", name: "Customer", can: "Order something and follow it to your door" },
];
export function SignIn() {
  const s = useStore(), [busy, setBusy] = useState<Role | null>(null), narrow = innerWidth < 760;
  useEffect(() => { let on = true; const get = () => s.link.request<number[]>("GET", "/api/preview").then((p) => { if (on) map.current?.setPreview(p); }, () => {}); void get(); const t = setInterval(get, 500); return () => { on = false; clearInterval(t); }; }, []);
  return (
    <div className="signin">
      <MapView mode="backdrop" inset={narrow ? { l: 0, r: 0, t: 0, b: 360 } : { l: 460, r: 0, t: 0, b: 0 }} label="" />
      <main>
        <div className="bar"><span className="mark-word">Fleetline</span><ThemeButton /></div>
        <h1>Dispatch that explains itself</h1>
        <p>220 riders are working {s.city.name} right now. Take a seat, break something, and watch the plan change.</p>
        <div className="roles" aria-label="Choose a role">{ROLES.map((r) => <button key={r.role} disabled={!!busy} onClick={() => { setBusy(r.role); void s.signIn(r.role).finally(() => setBusy(null)); }}><b>Explore as {r.name}</b><span>{r.can}</span></button>)}</div>
        <p className="fine">No account or password. A made-up city with sample data{s.link.kind === "worker" ? "; the backend runs in this browser" : ""}.</p>
        {s.toasts.map((t) => <p key={t.id} className="note" role="alert">{t.text}</p>)}
        <Credits />
      </main>
    </div>
  );
}
