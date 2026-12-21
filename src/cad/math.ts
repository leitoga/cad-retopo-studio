import type { Vec3 } from './types.ts';

export const EPS = 1e-6;
export const PLANAR_TOL = 1e-2; // 0.01 mm planarity tolerance for real STL/STEP retopo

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
  if (l > 1e-9) {
    return [nx / l, ny / l, nz / l];
  }
  // Fallback: find largest non-collinear triple (handles symmetric bowties where Newell sums to 0)
  let bestCross: Vec3 = [0, 0, 1];
  let bestLen = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (let k = j + 1; k < n; k++) {
        const c = vCross(vSub(pts[j], pts[i]), vSub(pts[k], pts[i]));
        const cl = vLen(c);
        if (cl > bestLen) {
          bestLen = cl;
          bestCross = c;
        }
      }
    }
  }
  return bestLen > 1e-9 ? vScale(bestCross, 1 / bestLen) : [0, 0, 1];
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
export function checkPlanarity(
  pts: Vec3[],
  tol = PLANAR_TOL
): { isPlanar: boolean; normal: Vec3; origin: Vec3; maxDev: number } {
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
  return (
    ((d1 > 1e-8 && d2 < -1e-8) || (d1 < -1e-8 && d2 > 1e-8)) &&
    ((d3 > 1e-8 && d4 < -1e-8) || (d3 < -1e-8 && d4 > 1e-8))
  );
}

/**
 * Ensures vertex order forms a non-self-intersecting loop when projected to its best-fit plane.
 * Uses 2-opt uncrossing instead of naive centroid-angle sorting, so concave 5+ vertex shapes
 * (L-shapes, U-shapes, notched brackets) are preserved faithfully instead of scrambled!
 */
export function untangleLoopOrder(vertexIds: number[], getPos: (id: number) => Vec3): number[] {
  if (vertexIds.length <= 3) return [...vertexIds];

  const order = [...vertexIds];
  const n = order.length;

  const projectCurrent = (): Array<[number, number]> => {
    const pts = order.map(getPos);
    const origin = vCentroid(pts);
    const normal = computeNewellNormal(pts);
    const { uAxis, vAxis } = buildOrthonormalBasis(normal);
    return pts.map((p) => {
      const d = vSub(p, origin);
      return [vDot(d, uAxis), vDot(d, vAxis)];
    });
  };

  // Iterative 2-opt uncrossing: only reverses crossed sub-chains, never alters clean concave loops!
  let improved = true;
  let guard = n * n * 2;
  while (improved && guard-- > 0) {
    improved = false;
    const proj = projectCurrent();
    for (let i = 0; i < n && !improved; i++) {
      const iNext = (i + 1) % n;
      for (let j = i + 2; j < n; j++) {
        const jNext = (j + 1) % n;
        if (i === 0 && j === n - 1) continue;
        if (segmentsIntersect2D(proj[i], proj[iNext], proj[j], proj[jNext])) {
          // Reverse sub-array order[i+1 .. j]
          let l = i + 1;
          let r = j;
          while (l < r) {
            const tmp = order[l];
            order[l] = order[r];
            order[r] = tmp;
            l++;
            r--;
          }
          improved = true;
          break;
        }
      }
    }
  }

  return order;
}

/**
 * Orders a set of vertices using existing undirected edges (e.g. from selected Guide Chains or CAD edges!).
 * Traces connected edges end-to-end so concave 5+, 6+, 8+ vertex shapes keep their exact CAD topology!
 */
export function orderVerticesFromEdges(
  edges: Array<[number, number]>,
  getPos: (id: number) => Vec3
): number[] {
  if (edges.length === 0) return [];

  // Build adjacency map
  const adj = new Map<number, number[]>();
  const addAdj = (u: number, v: number) => {
    const arr = adj.get(u) ?? [];
    if (!arr.includes(v)) arr.push(v);
    adj.set(u, arr);
  };
  for (const [a, b] of edges) {
    if (a === b) continue;
    addAdj(a, b);
    addAdj(b, a);
  }

  // Decompose into connected chains/loops
  const visitedEdge = new Set<string>();
  const ek = (a: number, b: number) => (a < b ? `${a}_${b}` : `${b}_${a}`);
  const chains: number[][] = [];

  // 1) Start from degree-1 endpoints (open chains)
  for (const [u, nbs] of adj.entries()) {
    if (nbs.length !== 1) continue;
    const first = nbs[0];
    if (visitedEdge.has(ek(u, first))) continue;
    const seq = [u];
    let curr = u;
    let next: number | undefined = first;
    while (next !== undefined) {
      visitedEdge.add(ek(curr, next));
      seq.push(next);
      const prev = curr;
      curr = next;
      next = (adj.get(curr) ?? []).find((x) => x !== prev && !visitedEdge.has(ek(curr, x)));
    }
    chains.push(seq);
  }

  // 2) Trace any remaining closed loops
  for (const [start, nbs] of adj.entries()) {
    for (const first of nbs) {
      if (visitedEdge.has(ek(start, first))) continue;
      const seq = [start];
      let curr = start;
      let next: number | undefined = first;
      while (next !== undefined) {
        visitedEdge.add(ek(curr, next));
        if (next === start) break;
        seq.push(next);
        const prev = curr;
        curr = next;
        next = (adj.get(curr) ?? []).find((x) => x !== prev && !visitedEdge.has(ek(curr, x)));
      }
      chains.push(seq);
    }
  }

  if (chains.length === 0) return [];
  if (chains.length === 1) return chains[0];

  // Stitch multiple open chains greedily by shortest bridge distance (e.g. 2 opposite arches!)
  const remaining = chains.map((c) => [...c]);
  let result = remaining.shift()!;

  while (remaining.length > 0) {
    const tailPos = getPos(result[result.length - 1]);
    let bestIdx = 0;
    let bestReverse = false;
    let bestDist = Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const ch = remaining[i];
      const dStart = vDist(tailPos, getPos(ch[0]));
      const dEnd = vDist(tailPos, getPos(ch[ch.length - 1]));
      if (dStart < bestDist) {
        bestDist = dStart;
        bestIdx = i;
        bestReverse = false;
      }
      if (dEnd < bestDist) {
        bestDist = dEnd;
        bestIdx = i;
        bestReverse = true;
      }
    }

    const nextChain = remaining.splice(bestIdx, 1)[0];
    if (bestReverse) nextChain.reverse();
    for (const vid of nextChain) {
      if (!result.includes(vid)) result.push(vid);
    }
  }

  return result;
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
 * Robust ear-clipping triangulation for arbitrary 2D-projected polygons (convex, concave,
 * L-shaped, U-shaped, or polygons with collinear midpoint vertices!).
 * Picks the highest-quality ear (shortest diagonal) at each step to prevent skinny slivers.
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

  // Compute signed area to know polygon winding in 2D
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

  const dist2Sq = (a: [number, number], b: [number, number]) =>
    (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;

  const samePt = (a: [number, number], b: [number, number]) => dist2Sq(a, b) < 1e-10;

  // Strictly checks whether vertex p lies inside triangle (a, b, c) or on the open diagonal (c -> a)
  const pointBlocksEar = (
    p: [number, number],
    a: [number, number],
    b: [number, number],
    c: [number, number]
  ) => {
    if (samePt(p, a) || samePt(p, b) || samePt(p, c)) return false;
    const c1 = cross2(a, b, p) * ccwSign;
    const c2 = cross2(b, c, p) * ccwSign;
    const c3 = cross2(c, a, p) * ccwSign;
    // Allow collinear points lying strictly on outer edges (a-b) or (b-c) unless they also intrude
    if (c1 < -1e-7 || c2 < -1e-7 || c3 < -1e-7) return false;
    // Inside or on diagonal c-a
    return true;
  };

  let guard = n * n + 10;
  while (indices.length > 3 && guard-- > 0) {
    const m = indices.length;

    // First remove any strictly collinear vertex (zero-area ear that doesn't affect shape)
    let removedCollinear = false;
    for (let i = 0; i < m; i++) {
      const prev = indices[(i - 1 + m) % m];
      const curr = indices[i];
      const next = indices[(i + 1) % m];
      const area = Math.abs(cross2(p2d[prev], p2d[curr], p2d[next]));
      if (area <= 1e-7) {
        // Check curr lies between prev and next (not a 180° spike)
        const dotDir =
          (p2d[curr][0] - p2d[prev][0]) * (p2d[next][0] - p2d[curr][0]) +
          (p2d[curr][1] - p2d[prev][1]) * (p2d[next][1] - p2d[curr][1]);
        if (dotDir >= -1e-7) {
          indices.splice(i, 1);
          removedCollinear = true;
          break;
        }
      }
    }
    if (removedCollinear) continue;

    // Pick best valid convex ear (shortest diagonal -> clean triangulation!)
    let bestEarIdx = -1;
    let bestDiagSq = Infinity;

    for (let i = 0; i < m; i++) {
      const prev = indices[(i - 1 + m) % m];
      const curr = indices[i];
      const next = indices[(i + 1) % m];
      const a = p2d[prev];
      const b = p2d[curr];
      const c = p2d[next];
      if (cross2(a, b, c) * ccwSign <= 1e-7) continue;

      let blocked = false;
      for (let j = 0; j < m; j++) {
        const idx = indices[j];
        if (idx === prev || idx === curr || idx === next) continue;
        if (pointBlocksEar(p2d[idx], a, b, c)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        const dSq = dist2Sq(a, c);
        if (dSq < bestDiagSq) {
          bestDiagSq = dSq;
          bestEarIdx = i;
        }
      }
    }

    if (bestEarIdx !== -1) {
      const prev = indices[(bestEarIdx - 1 + m) % m];
      const curr = indices[bestEarIdx];
      const next = indices[(bestEarIdx + 1) % m];
      triangles.push([prev, curr, next]);
      indices.splice(bestEarIdx, 1);
    } else {
      // Relaxed pass: pick the convex ear with shortest diagonal even if near-degenerate
      let fallbackIdx = -1;
      let fallbackScore = Infinity;
      for (let i = 0; i < m; i++) {
        const prev = indices[(i - 1 + m) % m];
        const curr = indices[i];
        const next = indices[(i + 1) % m];
        if (cross2(p2d[prev], p2d[curr], p2d[next]) * ccwSign > -1e-6) {
          const dSq = dist2Sq(p2d[prev], p2d[next]);
          if (dSq < fallbackScore) {
            fallbackScore = dSq;
            fallbackIdx = i;
          }
        }
      }
      const pick = fallbackIdx !== -1 ? fallbackIdx : 0;
      const prev = indices[(pick - 1 + m) % m];
      const curr = indices[pick];
      const next = indices[(pick + 1) % m];
      triangles.push([prev, curr, next]);
      indices.splice(pick, 1);
    }
  }

  if (indices.length === 3) {
    triangles.push([indices[0], indices[1], indices[2]]);
  }
  return triangles;
}

/**
 * Decomposes an ordered 5+ vertex polygon into clean 3- and 4-sided sub-polygons (Quads + Tris)
 * by ear-clipping and merging adjacent triangles whose shared diagonal is cleanest!
 * Used automatically when a 5+ vertex face is non-planar in 3D so every face is a valid B-Rep patch!
 */
export function decomposePolygonToQuadsAndTris(
  vertexIds: number[],
  getPos: (id: number) => Vec3
): number[][] {
  if (vertexIds.length <= 4) return [[...vertexIds]];
  const pts = vertexIds.map(getPos);
  const normal = computeNewellNormal(pts);
  const tris = triangulatePlanarPolygon(pts, normal);
  if (tris.length === 0) return [[...vertexIds]];

  // Convert local index triangles to vertex ID polygons
  const polys: number[][] = tris.map(([a, b, c]) => [
    vertexIds[a],
    vertexIds[b],
    vertexIds[c],
  ]);

  // Greedily merge pairs of triangles sharing an internal edge into clean quads!
  const used = new Uint8Array(polys.length);
  const result: number[][] = [];

  for (let i = 0; i < polys.length; i++) {
    if (used[i]) continue;
    const t1 = polys[i];
    let merged = false;

    for (let j = i + 1; j < polys.length; j++) {
      if (used[j]) continue;
      const t2 = polys[j];

      // Check if t1 and t2 share exactly 2 vertices (an internal diagonal)
      const shared: number[] = [];
      for (const v of t1) {
        if (t2.includes(v)) shared.push(v);
      }
      if (shared.length !== 2) continue;

      // Combine into 4-vertex loop in consistent winding order
      const opp1 = t1.find((v) => !shared.includes(v))!;
      const opp2 = t2.find((v) => !shared.includes(v))!;
      const iOpp1 = t1.indexOf(opp1);
      const sA = t1[(iOpp1 + 1) % 3];
      const sB = t1[(iOpp1 + 2) % 3];
      const quad = [opp1, sA, opp2, sB];

      // Verify the merged quad doesn't self-intersect in 2D
      const qPts = quad.map(getPos);
      const qN = computeNewellNormal(qPts);
      const { uAxis, vAxis } = buildOrthonormalBasis(qN);
      const orig = vCentroid(qPts);
      const q2d = qPts.map((p) => {
        const d = vSub(p, orig);
        return [vDot(d, uAxis), vDot(d, vAxis)] as [number, number];
      });
      const crosses =
        segmentsIntersect2D(q2d[0], q2d[1], q2d[2], q2d[3]) ||
        segmentsIntersect2D(q2d[1], q2d[2], q2d[3], q2d[0]);
      if (crosses) continue;

      used[i] = 1;
      used[j] = 1;
      result.push(quad);
      merged = true;
      break;
    }

    if (!merged) {
      used[i] = 1;
      result.push(t1);
    }
  }

  return result;
}
