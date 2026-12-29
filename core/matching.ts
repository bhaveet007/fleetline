/** Costs at or above this mean "not allowed". */
export const FORBIDDEN = 1e12;

/**
 * Minimum-cost assignment of n rows to m >= n columns (Hungarian method with potentials, O(n^2 m)).
 * cost is row-major. Returns the column for each row.
 */
export function minCostMatch(n: number, m: number, cost: ArrayLike<number>): Int32Array {
  const BIG = 1e15;
  const u = new Float64Array(n + 1), v = new Float64Array(m + 1);
  const p = new Int32Array(m + 1), way = new Int32Array(m + 1);
  const minv = new Float64Array(m + 1), used = new Uint8Array(m + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i; let j0 = 0;
    minv.fill(BIG); used.fill(0);
    do {
      used[j0] = 1;
      const i0 = p[j0]!, row = (i0 - 1) * m; let delta = BIG, j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = cost[row + j - 1]! - u[i0]! - v[j]!;
        if (cur < minv[j]!) { minv[j] = cur; way[j] = j0; }
        if (minv[j]! < delta) { delta = minv[j]!; j1 = j; }
      }
      for (let j = 0; j <= m; j++) if (used[j]) { u[p[j]!]! += delta; v[j]! -= delta; } else minv[j]! -= delta;
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]!; p[j0] = p[j1]!; j0 = j1; } while (j0);
  }
  const out = new Int32Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j]) out[p[j]! - 1] = j - 1;
  return out;
}

/** Baseline: orders in arrival order, each takes its cheapest column still free. */
export function greedyMatch(n: number, m: number, cost: ArrayLike<number>): Int32Array {
  const taken = new Uint8Array(m), out = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let b = -1;
    for (let j = 0; j < m; j++) if (!taken[j] && (b < 0 || cost[i * m + j]! < cost[i * m + b]!)) b = j;
    out[i] = b; if (b >= 0) taken[b] = 1;
  }
  return out;
}

export const totalCost = (m: number, cost: ArrayLike<number>, pick: ArrayLike<number>): number => {
  let s = 0;
  for (let i = 0; i < pick.length; i++) s += cost[i * m + pick[i]!]!;
  return s;
};
