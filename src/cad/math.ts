import type { Vec3 } from './types.ts';

export const EPS = 1e-6;
export const PLANAR_TOL = 1e-3; // 0.001 mm planarity tolerance

export function vAdd(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function vSub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function vScale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function vDot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function vCross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function vLenSq(a: Vec3): number {
  return a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
}

export function vLen(a: Vec3): number {
  return Math.sqrt(vLenSq(a));
}

export function vDist(a: Vec3, b: Vec3): number {
  return vLen(vSub(a, b));
}

export function vDistSq(a: Vec3, b: Vec3): number {
  return vLenSq(vSub(a, b));
}

export function vNorm(a: Vec3): Vec3 {
  const l = vLen(a);
  if (l < 1e-12) return [0, 0, 1];
  return [a[0] / l, a[1] / l, a[2] / l];
}

export function vMid(a: Vec3, b: Vec3): Vec3 {
  return [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5];
}

export function vClone(a: Vec3): Vec3 {
  return [a[0], a[1], a[2]];
}

export function vCentroid(pts: Vec3[]): Vec3 {
  if (pts.length === 0) return [0, 0, 0];
  let x = 0, y = 0, z = 0;
  for (const p of pts) {
    x += p[0];
    y += p[1];
    z += p[2];
  }
  const inv = 1 / pts.length;
  return [x * inv, y * inv, z * inv];
}

/** Newell's method polygon normal (robust for planar & slightly non-planar N-gons). */
export function computeNewellNormal(pts: Vec3[]): Vec3 {
  let nx = 0, ny = 0, nz = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    nx += (curr[1] - next[1]) * (curr[2] + next[2]);
    ny += (curr[2] - next[2]) * (curr[0] + next[0]);
    nz += (curr[0] - next[0]) * (curr[1] + next[1]);
  }
  const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (l < 1e-12) return [0, 0, 1];
  return [nx / l, ny / l, nz / l];
}

/** Build an orthonormal basis (uAxis, vAxis, normal) from a unit normal. */
export function buildOrthonormalBasis(normal: Vec3): { uAxis: Vec3; vAxis: Vec3; normal: Vec3 } {
  const n = vNorm(normal);
  const ref: Vec3 = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const uAxis = vNorm(vCross(ref, n));
  const vAxis = vNorm(vCross(n, uAxis));
  return { uAxis, vAxis, normal: n };
}

/** Check if all points lie on a single plane within tolerance. */
export function checkPlanarity(pts: Vec3[], tol = PLANAR_TOL): { isPlanar: boolean; normal: Vec3; origin: Vec3; maxDev: number } {
  const origin = vCentroid(pts);
  const normal = computeNewellNormal(pts);
  if (pts.length <= 3) {
    return { isPlanar: true, normal, origin, maxDev: 0 };
  }
  let maxDev = 0;
  for (const p of pts) {
    const dev = Math.abs(vDot(vSub(p, origin), normal));
    if (dev > maxDev) maxDev = dev;
  }
  return { isPlanar: maxDev <= tol, normal, origin, maxDev };
}

/** Check if 2D segment (a,b) properly intersects (c,d). */
function segmentsIntersect2D(
  a: [number, number],
  b: [number, number],
  c: [number, number],
  d: [number, number]
): boolean {
  const ccw = (p1: [number, number], p2: [number, number], p3: [number, number]) =>
    (p3[1] - p1[1]) * (p2[0] - p1[0]) - (p2[1] - p1[1]) * (p3[0] - p1[0]);
  const d1 = ccw(a, b, c);
  const d2 = ccw(a, b, d);
  const d3 = ccw(c, d, a);
  const d4 = ccw(c, d, b);
  return ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) &&
         ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9));
}

/**
 * Ensures vertex order forms a non-self-intersecting loop when projected to its best-fit plane.
 * Crucial when users click 4 vertices in Z-pattern instead of circular order!
 */
export function untangleLoopOrder(vertexIds: number[], getPos: (id: number) => Vec3): number[] {
  if (vertexIds.length <= 3) return [...vertexIds];
  const pts = vertexIds.map(getPos);
  const origin = vCentroid(pts);
  // Best normal via PCA-like fallback if Newell collapses on bowtie quad
  let normal = computeNewellNormal(pts);
  if (vLen(vCross(vSub(pts[1], pts[0]), vSub(pts[2], pts[0]))) > 1e-9) {
    // Check if Newell collapsed (e.g. symmetric bowtie)
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < pts.length; i++) {
      const curr = pts[i];
      const next = pts[(i + 1) % pts.length];
      nx += (curr[1] - next[1]) * (curr[2] + next[2]);
      ny += (curr[2] - next[2]) * (curr[0] + next[0]);
      nz += (curr[0] - next[0]) * (curr[1] + next[1]);
    }
    if (Math.hypot(nx, ny, nz) < 1e-6) {
      normal = vNorm(vCross(vSub(pts[1], pts[0]), vSub(pts[2], pts[0])));
    }
  }
  const { uAxis, vAxis } = buildOrthonormalBasis(normal);
  const proj: Array<[number, number]> = pts.map((p) => {
    const d = vSub(p, origin);
    return [vDot(d, uAxis), vDot(d, vAxis)];
  });

  // Check if current order has any self-intersections
  let hasCrossing = false;
  const n = proj.length;
  for (let i = 0; i < n && !hasCrossing; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsIntersect2D(proj[i], proj[(i + 1) % n], proj[j], proj[(j + 1) % n])) {
        hasCrossing = true;
        break;
      }
    }
  }

  if (!hasCrossing) return [...vertexIds];

  // Reorder angularly around centroid
  const indexed = vertexIds.map((id, idx) => ({
    id,
    angle: Math.atan2(proj[idx][1], proj[idx][0]),
  }));
  indexed.sort((a, b) => a.angle - b.angle);
  return indexed.map((item) => item.id);
}

/** Quadratic Bezier curve evaluation B(t) for t in [0, 1]. */
export function evalQuadBezier(p0: Vec3, p1: Vec3, p2: Vec3, t: number): Vec3 {
  const mt = 1 - t;
  const w0 = mt * mt;
  const w1 = 2 * mt * t;
  const w2 = t * t;
  return [
    w0 * p0[0] + w1 * p1[0] + w2 * p2[0],
    w0 * p0[1] + w1 * p1[1] + w2 * p2[1],
    w0 * p0[2] + w1 * p1[2] + w2 * p2[2],
  ];
}

/**
 * Evaluate a degree 2x2 tensor-product Bezier surface (3x3 control points grid[i][j], i=u, j=v).
 */
export function evalBezierPatch3x3(grid: Vec3[][], u: number, v: number): Vec3 {
  const mu = 1 - u;
  const mv = 1 - v;
  const bu = [mu * mu, 2 * mu * u, u * u];
  const bv = [mv * mv, 2 * mv * v, v * v];
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const w = bu[i] * bv[j];
      const p = grid[i][j];
      x += w * p[0];
      y += w * p[1];
      z += w * p[2];
    }
  }
  return [x, y, z];
}

/** Analytical unit normal of a 3x3 quadratic Bezier patch at (u, v). */
export function evalBezierPatchNormal(grid: Vec3[][], u: number, v: number): Vec3 {
  const mu = 1 - u;
  const mv = 1 - v;
  const bu = [mu * mu, 2 * mu * u, u * u];
  const bv = [mv * mv, 2 * mv * v, v * v];
  const dbu = [-2 * mu, 2 * (1 - 2 * u), 2 * u];
  const dbv = [-2 * mv, 2 * (1 - 2 * v), 2 * v];

  let dux = 0, duy = 0, duz = 0;
  let dvx = 0, dvy = 0, dvz = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const p = grid[i][j];
      const wu = dbu[i] * bv[j];
      const wv = bu[i] * dbv[j];
      dux += wu * p[0];
      duy += wu * p[1];
      duz += wu * p[2];
      dvx += wv * p[0];
      dvy += wv * p[1];
      dvz += wv * p[2];
    }
  }
  const c = vCross([dux, duy, duz], [dvx, dvy, dvz]);
  const l = vLen(c);
  if (l < 1e-10) {
    // Fallback slightly inside the patch (handles degenerate pole at v=1)
    if (v > 0.99 || v < 0.01 || u > 0.99 || u < 0.01) {
      const uc = Math.min(0.95, Math.max(0.05, u));
      const vc = Math.min(0.95, Math.max(0.05, v));
      return evalBezierPatchNormal(grid, uc, vc);
    }
    return [0, 0, 1];
  }
  return [c[0] / l, c[1] / l, c[2] / l];
}

/**
 * Simple ear-clipping triangulation for a 2D polygon (handles concave planar N-gons cleanly).
 * Returns triangle index triples referencing the input array.
 */
export function triangulatePlanarPolygon(pts: Vec3[], normal: Vec3): Array<[number, number, number]> {
  const n = pts.length;
  if (n < 3) return [];
  if (n === 3) return [[0, 1, 2]];

  const origin = vCentroid(pts);
  const { uAxis, vAxis } = buildOrthonormalBasis(normal);
  const p2d: Array<[number, number]> = pts.map((p) => {
    const d = vSub(p, origin);
    return [vDot(d, uAxis), vDot(d, vAxis)];
  });

  // Compute signed area to know winding in 2D
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const a = p2d[i];
    const b = p2d[(i + 1) % n];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  const ccwSign = area2 >= 0 ? 1 : -1;

  const indices = Array.from({ length: n }, (_, i) => i);
  const triangles: Array<[number, number, number]> = [];

  const cross2 = (a: [number, number], b: [number, number], c: [number, number]) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

  const pointInTri = (
    p: [number, number],
    a: [number, number],
    b: [number, number],
    c: [number, number]
  ) => {
    const c1 = cross2(a, b, p) * ccwSign;
    const c2 = cross2(b, c, p) * ccwSign;
    const c3 = cross2(c, a, p) * ccwSign;
    return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9;
  };

  let guard = n * n;
  while (indices.length > 3 && guard-- > 0) {
    let earFound = false;
    const m = indices.length;
    for (let i = 0; i < m; i++) {
      const prev = indices[(i - 1 + m) % m];
      const curr = indices[i];
      const next = indices[(i + 1) % m];
      const a = p2d[prev];
      const b = p2d[curr];
      const c = p2d[next];
      if (cross2(a, b, c) * ccwSign <= 1e-9) continue;

      let containsOther = false;
      for (let j = 0; j < m; j++) {
        const idx = indices[j];
        if (idx === prev || idx === curr || idx === next) continue;
        if (pointInTri(p2d[idx], a, b, c)) {
          containsOther = true;
          break;
        }
      }
      if (!containsOther) {
        triangles.push([prev, curr, next]);
        indices.splice(i, 1);
        earFound = true;
        break;
      }
    }
    if (!earFound) {
      // Fallback fan
      for (let i = 1; i < indices.length - 1; i++) {
        triangles.push([indices[0], indices[i], indices[i + 1]]);
      }
      return triangles;
    }
  }
  if (indices.length === 3) {
    triangles.push([indices[0], indices[1], indices[2]]);
  }
  return triangles;
}
