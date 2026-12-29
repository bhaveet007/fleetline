import { writeFileSync } from "node:fs";
import { build, loadCity } from "./vectors.ts";
const v = build(loadCity());
writeFileSync(new URL("../shared/vectors.json", import.meta.url), JSON.stringify(v));
console.log(v.scenario.results.join(" "), v.scenario.counters);
