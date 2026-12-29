import { idiv } from "./city.ts";

/** Uniform grid over the city. Moving a rider is O(1); a nearest search widens ring by ring. */
export class GridIndex {
  private cols: number; private rows: number; private cell: number;
  private cells: number[][]; private where: Int32Array;
  readonly x: Int32Array; readonly y: Int32Array;

  constructor(width: number, height: number, cell: number, capacity: number) {
    this.cell = cell; this.cols = idiv(width, cell) + 1; this.rows = idiv(height, cell) + 1;
    this.cells = Array.from({ length: this.cols * this.rows }, () => []);
    this.where = new Int32Array(capacity).fill(-1);
    this.x = new Int32Array(capacity); this.y = new Int32Array(capacity);
  }
  private col(x: number) { return Math.min(this.cols - 1, Math.max(0, idiv(x, this.cell))); }
  private row(y: number) { return Math.min(this.rows - 1, Math.max(0, idiv(y, this.cell))); }

  set(id: number, x: number, y: number) {
    this.x[id] = x; this.y[id] = y;
    const c = this.row(y) * this.cols + this.col(x), old = this.where[id]!;
    if (c === old) return;
    if (old >= 0) { const l = this.cells[old]!; l.splice(l.indexOf(id), 1); }
    this.cells[c]!.push(id); this.where[id] = c;
  }

  /** The k nearest ids accepted by `ok`, nearest first, ties by id. */
  nearest(x: number, y: number, k: number, ok: (id: number) => boolean): number[] {
    const cx = this.col(x), cy = this.row(y), found: [number, number][] = [];
    // Points outside the map sit in edge cells, so a ring's guaranteed radius starts from the clamped point.
    const px = Math.min(this.cols * this.cell - 1, Math.max(0, x)), py = Math.min(this.rows * this.cell - 1, Math.max(0, y));
    const slack = Math.max(Math.abs(px - x), Math.abs(py - y));
    for (let r = 0; r <= Math.max(this.cols, this.rows); r++) {
      for (let j = cy - r; j <= cy + r; j++) {
        if (j < 0 || j >= this.rows) continue;
        const step = j === cy - r || j === cy + r ? 1 : 2 * r;
        for (let i = cx - r; i <= cx + r; i += step || 1) {
          if (i < 0 || i >= this.cols) continue;
          for (const id of this.cells[j * this.cols + i]!) {
            if (!ok(id)) continue;
            const dx = this.x[id]! - x, dy = this.y[id]! - y;
            found.push([dx * dx + dy * dy, id]);
          }
        }
      }
      if (found.length >= k) {
        found.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
        const safe = r * this.cell - slack;
        if (safe > 0 && found[k - 1]![0] <= safe * safe) break;
      }
    }
    found.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    return found.slice(0, k).map((f) => f[1]);
  }
}
