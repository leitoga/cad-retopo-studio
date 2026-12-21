import {
  EPS,
  PLANAR_TOL,
  checkPlanarity,
  computeNewellNormal,
  decomposePolygonToQuadsAndTris,
  evalBezierPatch3x3,
  evalBezierPatchNormal,
  evalQuadBezier,
  orderVerticesFromEdges,
  triangulatePlanarPolygon,
  untangleLoopOrder,
  vAdd,
  vCentroid,
  vClone,
  vCross,
  vDot,
  vLen,
  vMid,
  vNorm,
  vScale,
  vSub,
} from './math.ts';
import type {
  BoundaryLoop,
  CadEdge,
  CadFace,
  CadSnapshot,
  CadVertex,
  FaceCurveMetrics,
  TopologyStats,
  Vec3,
} from './types.ts';

export function makeEdgeKey(a: number, b: number): string {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

export interface TessellatedFace {
  faceId: number;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

export class CadModel {
  vertices = new Map<number, CadVertex>();
  edges = new Map<string, CadEdge>();
  faces = new Map<number, CadFace>();

  private nextVertexId = 1;
  private nextFaceId = 1;
  private undoStack: CadSnapshot[] = [];
  private redoStack: CadSnapshot[] = [];
  private maxHistory = 60;

  clear(): void {
    this.pushUndo();
    this.vertices.clear();
    this.edges.clear();
    this.faces.clear();
    this.nextVertexId = 1;
    this.nextFaceId = 1;
  }

  resetEmpty(): void {
    this.vertices.clear();
    this.edges.clear();
    this.faces.clear();
    this.nextVertexId = 1;
    this.nextFaceId = 1;
    this.undoStack = [];
    this.redoStack = [];
  }

  snapshot(): CadSnapshot {
    return {
      nextVertexId: this.nextVertexId,
      nextFaceId: this.nextFaceId,
      vertices: Array.from(this.vertices.values()).map((v) => ({
        id: v.id,
        pos: vClone(v.pos),
      })),
      edges: Array.from(this.edges.values()).map((e) => ({
        key: e.key,
        vA: e.vA,
        vB: e.vB,
        midOffset: vClone(e.midOffset),
        standalone: e.standalone,
      })),
      faces: Array.from(this.faces.values()).map((f) => ({
        id: f.id,
        vertexIds: [...f.vertexIds],
        centerOffset: vClone(f.centerOffset),
      })),
    };
  }

  private restoreSnapshot(snap: CadSnapshot): void {
    this.nextVertexId = snap.nextVertexId;
    this.nextFaceId = snap.nextFaceId;
    this.vertices.clear();
    for (const v of snap.vertices) {
      this.vertices.set(v.id, { id: v.id, pos: vClone(v.pos) });
    }
    this.edges.clear();
    for (const e of snap.edges) {
      this.edges.set(e.key, {
        key: e.key,
        vA: e.vA,
        vB: e.vB,
        midOffset: vClone(e.midOffset),
        standalone: e.standalone,
      });
    }
    this.faces.clear();
    for (const f of snap.faces) {
      this.faces.set(f.id, {
        id: f.id,
        vertexIds: [...f.vertexIds],
        centerOffset: vClone(f.centerOffset),
      });
    }
  }

  pushUndo(): void {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(): boolean {
    const snap = this.undoStack.pop();
    if (!snap) return false;
    this.redoStack.push(this.snapshot());
    this.restoreSnapshot(snap);
    return true;
  }

  redo(): boolean {
    const snap = this.redoStack.pop();
    if (!snap) return false;
    this.undoStack.push(this.snapshot());
    this.restoreSnapshot(snap);
    return true;
  }

  getVertexPos(id: number): Vec3 {
    const v = this.vertices.get(id);
    if (!v) throw new Error(`Vertex ${id} not found`);
    return v.pos;
  }

  addVertex(pos: Vec3, recordUndo = true): CadVertex {
    // Reuse existing vertex if practically identical (< 0.0005 mm)
    for (const existing of this.vertices.values()) {
      if (vLen(vSub(existing.pos, pos)) < 5e-4) {
        return existing;
      }
    }
    if (recordUndo) this.pushUndo();
    const v: CadVertex = { id: this.nextVertexId++, pos: vClone(pos) };
    this.vertices.set(v.id, v);
    return v;
  }

  moveVertex(id: number, newPos: Vec3, recordUndo = true): boolean {
    const v = this.vertices.get(id);
    if (!v) return false;
    if (recordUndo) this.pushUndo();
    v.pos = vClone(newPos);
    return true;
  }

  ensureEdge(a: number, b: number): CadEdge {
    const vA = Math.min(a, b);
    const vB = Math.max(a, b);
    const key = `${vA}_${vB}`;
    let edge = this.edges.get(key);
    if (!edge) {
      edge = { key, vA, vB, midOffset: [0, 0, 0] };
      this.edges.set(key, edge);
    }
    return edge;
  }

  /**
   * Explicitly creates (or updates) a CAD Edge between 2 vertices, optionally curved with midOffset.
   * Marked standalone=true so it persists even before faces are built on top of it!
   */
  addEdge(a: number, b: number, midOffset?: Vec3, recordUndo = true): CadEdge | null {
    if (a === b || !this.vertices.has(a) || !this.vertices.has(b)) return null;
    if (recordUndo) this.pushUndo();
    const edge = this.ensureEdge(a, b);
    edge.standalone = true;
    if (midOffset) {
      edge.midOffset = vClone(midOffset);
    }
    return edge;
  }

  removeEdge(key: string, recordUndo = true): boolean {
    const edge = this.edges.get(key);
    if (!edge) return false;
    if (recordUndo) this.pushUndo();
    // Remove faces using this edge too
    for (const [fId, f] of Array.from(this.faces.entries())) {
      const n = f.vertexIds.length;
      for (let i = 0; i < n; i++) {
        if (makeEdgeKey(f.vertexIds[i], f.vertexIds[(i + 1) % n]) === key) {
          this.faces.delete(fId);
          break;
        }
      }
    }
    this.edges.delete(key);
    this.pruneOrphanEdges();
    return true;
  }

  getEdgeControlPoint(a: number, b: number): Vec3 {
    const pA = this.getVertexPos(a);
    const pB = this.getVertexPos(b);
    const mid = vMid(pA, pB);
    const edge = this.edges.get(makeEdgeKey(a, b));
    if (!edge) return mid;
    return vAdd(mid, edge.midOffset);
  }

  isEdgeCurved(a: number, b: number): boolean {
    const edge = this.edges.get(makeEdgeKey(a, b));
    return !!edge && vLen(edge.midOffset) > 1e-5;
  }

  /** Sample points along an edge from a -> b */
  sampleEdge(a: number, b: number, segments = 16): Vec3[] {
    const pA = this.getVertexPos(a);
    const pB = this.getVertexPos(b);
    if (!this.isEdgeCurved(a, b)) {
      return [vClone(pA), vClone(pB)];
    }
    const ctrl = this.getEdgeControlPoint(a, b);
    const pts: Vec3[] = [];
    for (let i = 0; i <= segments; i++) {
      pts.push(evalQuadBezier(pA, ctrl, pB, i / segments));
    }
    return pts;
  }

  addFace(
    rawVertexIds: number[],
    referenceNormal?: Vec3,
    recordUndo = true,
    resolveNewEdgeOffset?: (vA: number, vB: number) => Vec3 | null
  ): CadFace | null {
    // Deduplicate while keeping order
    const unique: number[] = [];
    const seen = new Set<number>();
    for (const id of rawVertexIds) {
      if (!this.vertices.has(id)) continue;
      if (!seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    if (unique.length < 3) return null;

    // Prevent duplicate face with identical vertex set
    const sortedSig = [...unique].sort((a, b) => a - b).join(',');
    for (const f of this.faces.values()) {
      const fSig = [...f.vertexIds].sort((a, b) => a - b).join(',');
      if (fSig === sortedSig) return null;
    }

    // If existing CAD edges connect all these vertices into a single loop/chain, trace them first
    // so concave 5+ vertex shapes NEVER get scrambled!
    const subEdges: Array<[number, number]> = [];
    for (let i = 0; i < unique.length; i++) {
      for (let j = i + 1; j < unique.length; j++) {
        if (this.edges.has(makeEdgeKey(unique[i], unique[j]))) {
          subEdges.push([unique[i], unique[j]]);
        }
      }
    }
    let ordered: number[];
    if (subEdges.length >= unique.length - 1) {
      const traced = orderVerticesFromEdges(subEdges, (id) => this.getVertexPos(id));
      ordered =
        traced.length === unique.length
          ? untangleLoopOrder(traced, (id) => this.getVertexPos(id))
          : untangleLoopOrder(unique, (id) => this.getVertexPos(id));
    } else {
      // Trust user click order; only 2-opt uncross if edges actually cross
      ordered = untangleLoopOrder(unique, (id) => this.getVertexPos(id));
    }

    // Align winding with adjacent faces if sharing an edge, else referenceNormal
    let matchOpposite = 0;
    let matchSame = 0;
    for (const existing of this.faces.values()) {
      const ev = existing.vertexIds;
      const en = ev.length;
      for (let i = 0; i < ordered.length; i++) {
        const u = ordered[i];
        const v = ordered[(i + 1) % ordered.length];
        for (let j = 0; j < en; j++) {
          const eu = ev[j];
          const ev2 = ev[(j + 1) % en];
          if (eu === v && ev2 === u) matchOpposite++;
          else if (eu === u && ev2 === v) matchSame++;
        }
      }
    }

    if (matchSame > matchOpposite) {
      ordered = [...ordered].reverse();
    } else if (matchSame === 0 && matchOpposite === 0 && referenceNormal) {
      const n = computeNewellNormal(ordered.map((id) => this.getVertexPos(id)));
      if (vDot(n, referenceNormal) < 0) {
        ordered = [...ordered].reverse();
      }
    }

    if (recordUndo) this.pushUndo();

    // Ensure all boundary edges exist (preserving any existing curved edges)
    for (let i = 0; i < ordered.length; i++) {
      const u = ordered[i];
      const v = ordered[(i + 1) % ordered.length];
      const key = makeEdgeKey(u, v);
      const existed = this.edges.has(key);
      const edge = this.ensureEdge(u, v);
      if (!existed && resolveNewEdgeOffset) {
        const autoOffset = resolveNewEdgeOffset(u, v);
        if (autoOffset) {
          edge.midOffset = vClone(autoOffset);
        }
      }
    }

    // For N >= 5 vertices: check whether all corners + curved boundary edges lie in ONE plane.
    // - If coplanar -> 1 clean planar CAD N-gon face (PLANE)!
    // - If NON-PLANAR in 3D -> cleanly decompose into valid 3- and 4-sided CAD B-Rep faces (Quads + Tris)
    //   so it NEVER produces broken/twisted faces or invalid STEP geometry!
    if (ordered.length >= 5) {
      const checkPts: Vec3[] = ordered.map((id) => this.getVertexPos(id));
      for (let i = 0; i < ordered.length; i++) {
        const u = ordered[i];
        const v = ordered[(i + 1) % ordered.length];
        if (this.isEdgeCurved(u, v)) {
          checkPts.push(this.getEdgeControlPoint(u, v));
        }
      }
      const planarity = checkPlanarity(checkPts, PLANAR_TOL * 3);
      if (!planarity.isPlanar) {
        const subPolys = decomposePolygonToQuadsAndTris(ordered, (id) => this.getVertexPos(id));
        let firstFace: CadFace | null = null;
        for (const poly of subPolys) {
          const f = this.addFaceExactOrder(poly);
          if (f && !firstFace) firstFace = f;
        }
        return firstFace;
      }
    }

    const face: CadFace = {
      id: this.nextFaceId++,
      vertexIds: ordered,
      centerOffset: [0, 0, 0],
    };
    this.faces.set(face.id, face);
    return face;
  }

  removeFaces(faceIds: number[], recordUndo = true): number {
    const valid = faceIds.filter((id) => this.faces.has(id));
    if (valid.length === 0) return 0;
    if (recordUndo) this.pushUndo();
    for (const id of valid) {
      this.faces.delete(id);
    }
    this.pruneOrphanEdges();
    return valid.length;
  }

  removeVertices(vertexIds: number[], recordUndo = true): number {
    const toRemove = new Set(vertexIds.filter((id) => this.vertices.has(id)));
    if (toRemove.size === 0) return 0;
    if (recordUndo) this.pushUndo();
    for (const id of toRemove) {
      this.vertices.delete(id);
    }
    for (const [fId, f] of Array.from(this.faces.entries())) {
      if (f.vertexIds.some((v) => toRemove.has(v))) {
        this.faces.delete(fId);
      }
    }
    this.pruneOrphanEdges();
    return toRemove.size;
  }

  private pruneOrphanEdges(): void {
    const used = new Set<string>();
    for (const f of this.faces.values()) {
      const n = f.vertexIds.length;
      for (let i = 0; i < n; i++) {
        used.add(makeEdgeKey(f.vertexIds[i], f.vertexIds[(i + 1) % n]));
      }
    }
    for (const [key, edge] of Array.from(this.edges.entries())) {
      const vertsValid = this.vertices.has(edge.vA) && this.vertices.has(edge.vB);
      if (!vertsValid || (!used.has(key) && !edge.standalone)) {
        this.edges.delete(key);
      }
    }
  }

  flipFaceNormal(faceId: number, recordUndo = true): boolean {
    const f = this.faces.get(faceId);
    if (!f) return false;
    if (recordUndo) this.pushUndo();
    f.vertexIds.reverse();
    return true;
  }

  /**
   * Determines whether a face is strictly planar (exact PLANE in STEP) or curved/warped (B-Spline NURBS).
   * Note: a planar N-gon with in-plane curved 2D edges (e.g. a flat wall with an arched top) IS planar!
   */
  isFaceStrictlyPlanar(face: CadFace): boolean {
    if (vLen(face.centerOffset) > 1e-5) return false;
    const pts: Vec3[] = face.vertexIds.map((id) => this.getVertexPos(id));
    const n = face.vertexIds.length;
    let hasCurvedEdge = false;
    for (let i = 0; i < n; i++) {
      const u = face.vertexIds[i];
      const v = face.vertexIds[(i + 1) % n];
      if (this.isEdgeCurved(u, v)) {
        hasCurvedEdge = true;
        pts.push(this.getEdgeControlPoint(u, v));
      }
    }
    // For 3- or 4-sided faces with curved edges, only treat as PLANE if 100% coplanar (like a flat wall with an arch);
    // for 5+ vertex faces, check all corners + edge control points together!
    const res = checkPlanarity(pts, PLANAR_TOL * 2);
    if (!res.isPlanar) return false;
    // Keep 4-sided faces with curved edges in NURBS mode only if their edges bend out-of-plane;
    // if edges bend strictly IN-PLANE (like the flat front wall of an arch), PLANE is exact AND cleaner in STEP!
    void hasCurvedEdge;
    return true;
  }

  /**
   * Builds the exact 3x3 quadratic Bezier control point grid for a 4-vertex (or 3-vertex pole) face.
   * Boundary curves match the shared CadEdge curves bit-for-bit!
   */
  getFaceBezierGrid(face: CadFace): Vec3[][] | null {
    const ids = face.vertexIds;
    if (ids.length === 4) {
      const p00 = this.getVertexPos(ids[0]);
      const p20 = this.getVertexPos(ids[1]);
      const p22 = this.getVertexPos(ids[2]);
      const p02 = this.getVertexPos(ids[3]);

      const p10 = this.getEdgeControlPoint(ids[0], ids[1]); // v=0
      const p21 = this.getEdgeControlPoint(ids[1], ids[2]); // u=1
      const p12 = this.getEdgeControlPoint(ids[2], ids[3]); // v=1
      const p01 = this.getEdgeControlPoint(ids[3], ids[0]); // u=0

      // Natural Coons interior control point (reduces to exact bilinear ruled surface when edges are straight)
      const sumMids = vAdd(vAdd(p10, p12), vAdd(p01, p21));
      const sumCorners = vAdd(vAdd(p00, p20), vAdd(p22, p02));
      const pCoons = vSub(vScale(sumMids, 0.5), vScale(sumCorners, 0.25));
      const p11 = vAdd(pCoons, face.centerOffset);

      return [
        [p00, p01, p02], // i = 0 (u = 0)
        [p10, p11, p12], // i = 1 (u = 0.5)
        [p20, p21, p22], // i = 2 (u = 1)
      ];
    }

    if (ids.length === 3) {
      // Degenerate pole at v = 1 -> V2 (exact boundaries on v=0, u=1, u=0)
      const p00 = this.getVertexPos(ids[0]);
      const p20 = this.getVertexPos(ids[1]);
      const pTop = this.getVertexPos(ids[2]);

      const p10 = this.getEdgeControlPoint(ids[0], ids[1]); // edge 0->1 (v=0)
      const p21 = this.getEdgeControlPoint(ids[1], ids[2]); // edge 1->2 (u=1)
      const p01 = this.getEdgeControlPoint(ids[2], ids[0]); // edge 2->0 (u=0)

      const sumMids = vAdd(vAdd(p10, pTop), vAdd(p01, p21));
      const sumCorners = vAdd(vAdd(p00, p20), vAdd(pTop, pTop));
      const pCoons = vSub(vScale(sumMids, 0.5), vScale(sumCorners, 0.25));
      const p11 = vAdd(pCoons, face.centerOffset);

      return [
        [p00, p01, pTop],
        [p10, p11, pTop],
        [p20, p21, pTop],
      ];
    }

    return null;
  }

  getFaceCurveMetrics(faceId: number): FaceCurveMetrics | null {
    const face = this.faces.get(faceId);
    if (!face) return null;
    const pts = face.vertexIds.map((id) => this.getVertexPos(id));
    const normal = computeNewellNormal(pts);
    const baseCenter = vCentroid(pts);
    const isPlanar = this.isFaceStrictlyPlanar(face);
    const grid = this.getFaceBezierGrid(face);

    let surfaceCenter = baseCenter;
    let domeHeight = 0;
    let archU = 0;
    let archV = 0;

    if (grid) {
      surfaceCenter = evalBezierPatch3x3(grid, 0.5, 0.5);
      // Physical dome offset from centerOffset is 0.25 * dot(centerOffset, normal)
      domeHeight = 0.25 * vDot(face.centerOffset, normal);
      if (face.vertexIds.length === 4) {
        const e0 = this.edges.get(makeEdgeKey(face.vertexIds[0], face.vertexIds[1]));
        const e2 = this.edges.get(makeEdgeKey(face.vertexIds[2], face.vertexIds[3]));
        const e1 = this.edges.get(makeEdgeKey(face.vertexIds[1], face.vertexIds[2]));
        const e3 = this.edges.get(makeEdgeKey(face.vertexIds[3], face.vertexIds[0]));
        const u0 = e0 ? 0.5 * vDot(e0.midOffset, normal) : 0;
        const u2 = e2 ? 0.5 * vDot(e2.midOffset, normal) : 0;
        const v1 = e1 ? 0.5 * vDot(e1.midOffset, normal) : 0;
        const v3 = e3 ? 0.5 * vDot(e3.midOffset, normal) : 0;
        archU = 0.5 * (u0 + u2);
        archV = 0.5 * (v1 + v3);
      } else if (face.vertexIds.length === 3) {
        const e0 = this.edges.get(makeEdgeKey(face.vertexIds[0], face.vertexIds[1]));
        const e1 = this.edges.get(makeEdgeKey(face.vertexIds[1], face.vertexIds[2]));
        const e2 = this.edges.get(makeEdgeKey(face.vertexIds[2], face.vertexIds[0]));
        archU = e0 ? 0.5 * vDot(e0.midOffset, normal) : 0;
        archV = 0.5 * ((e1 ? 0.5 * vDot(e1.midOffset, normal) : 0) + (e2 ? 0.5 * vDot(e2.midOffset, normal) : 0));
      }
    }

    return {
      isPlanar,
      isCurved: !isPlanar,
      domeHeight,
      archU,
      archV,
      surfaceCenter,
      baseCenter,
      normal,
    };
  }

  /**
   * Sets dome bulge height (in mm along face normal) while keeping all boundary edges untouched.
   */
  setFaceDome(faceId: number, domeHeightMm: number, recordUndo = true): boolean {
    const face = this.faces.get(faceId);
    if (!face || face.vertexIds.length > 4) return false;
    if (recordUndo) this.pushUndo();
    const pts = face.vertexIds.map((id) => this.getVertexPos(id));
    const normal = computeNewellNormal(pts);
    // B1(0.5)*B1(0.5) = 0.25 -> control point needs 4x the physical surface peak displacement
    face.centerOffset = vScale(normal, domeHeightMm * 4);
    return true;
  }

  /**
   * Curves opposite edges of a face into an arch (cylindrical/barrel bend) along face normal.
   * Updates shared CadEdge objects so adjacent faces stay stitched seamlessly!
   */
  setFaceArch(faceId: number, archUMm: number, archVMm: number, recordUndo = true): boolean {
    const face = this.faces.get(faceId);
    if (!face || face.vertexIds.length > 4) return false;
    if (recordUndo) this.pushUndo();
    const pts = face.vertexIds.map((id) => this.getVertexPos(id));
    const normal = computeNewellNormal(pts);

    if (face.vertexIds.length === 4) {
      const e0 = this.ensureEdge(face.vertexIds[0], face.vertexIds[1]);
      const e2 = this.ensureEdge(face.vertexIds[2], face.vertexIds[3]);
      const e1 = this.ensureEdge(face.vertexIds[1], face.vertexIds[2]);
      const e3 = this.ensureEdge(face.vertexIds[3], face.vertexIds[0]);
      // On quadratic Bezier curve, B(0.5) displacement = 0.5 * midOffset -> midOffset = 2 * sagitta
      e0.midOffset = vScale(normal, archUMm * 2);
      e2.midOffset = vScale(normal, archUMm * 2);
      e1.midOffset = vScale(normal, archVMm * 2);
      e3.midOffset = vScale(normal, archVMm * 2);
    } else if (face.vertexIds.length === 3) {
      const e0 = this.ensureEdge(face.vertexIds[0], face.vertexIds[1]);
      const e1 = this.ensureEdge(face.vertexIds[1], face.vertexIds[2]);
      const e2 = this.ensureEdge(face.vertexIds[2], face.vertexIds[0]);
      e0.midOffset = vScale(normal, archUMm * 2);
      e1.midOffset = vScale(normal, archVMm * 2);
      e2.midOffset = vScale(normal, archVMm * 2);
    }
    return true;
  }

  setFaceCenterOffset(faceId: number, centerOffset: Vec3, recordUndo = true): boolean {
    const face = this.faces.get(faceId);
    if (!face || face.vertexIds.length > 4) return false;
    if (recordUndo) this.pushUndo();
    face.centerOffset = vClone(centerOffset);
    return true;
  }

  setEdgeMidOffset(edgeKey: string, midOffset: Vec3, recordUndo = true): boolean {
    const edge = this.edges.get(edgeKey);
    if (!edge) return false;
    if (recordUndo) this.pushUndo();
    edge.midOffset = vClone(midOffset);
    return true;
  }

  flattenFace(faceId: number, straightenEdges = true, recordUndo = true): boolean {
    const face = this.faces.get(faceId);
    if (!face) return false;
    if (recordUndo) this.pushUndo();
    face.centerOffset = [0, 0, 0];
    if (straightenEdges) {
      const n = face.vertexIds.length;
      for (let i = 0; i < n; i++) {
        const edge = this.edges.get(makeEdgeKey(face.vertexIds[i], face.vertexIds[(i + 1) % n]));
        if (edge) edge.midOffset = [0, 0, 0];
      }
    }
    return true;
  }

  /**
   * Fits a selected 3- or 4-sided CAD face's curve (edges + center) to the locked guide surface!
   * `projectPointToGuide(origin, dir)` should return the nearest intersection on the guide along ±dir, or null.
   */
  fitFaceToGuide(
    faceId: number,
    projectPointToGuide: (origin: Vec3, dir: Vec3) => Vec3 | null,
    recordUndo = true
  ): boolean {
    const face = this.faces.get(faceId);
    if (!face || face.vertexIds.length > 4) return false;

    const pts = face.vertexIds.map((id) => this.getVertexPos(id));
    const normal = computeNewellNormal(pts);
    const n = face.vertexIds.length;

    let changed = false;
    const newEdgeOffsets: Array<{ key: string; offset: Vec3 }> = [];

    for (let i = 0; i < n; i++) {
      const a = face.vertexIds[i];
      const b = face.vertexIds[(i + 1) % n];
      const mid = vMid(this.getVertexPos(a), this.getVertexPos(b));
      const hit = projectPointToGuide(mid, normal);
      if (hit) {
        const delta = vSub(hit, mid);
        // Limit to reasonable curvature so we don't snap to the opposite side of a thin part
        const edgeLen = vLen(vSub(this.getVertexPos(a), this.getVertexPos(b)));
        if (vLen(delta) < edgeLen * 0.75) {
          newEdgeOffsets.push({ key: makeEdgeKey(a, b), offset: vScale(delta, 2) });
          changed = true;
        }
      }
    }

    if (recordUndo) this.pushUndo();

    for (const item of newEdgeOffsets) {
      const edge = this.edges.get(item.key);
      if (edge) edge.midOffset = item.offset;
    }

    // Now fit interior center point so S(0.5, 0.5) hits the guide
    face.centerOffset = [0, 0, 0];
    const grid = this.getFaceBezierGrid(face);
    if (grid) {
      const currCenter = evalBezierPatch3x3(grid, 0.5, 0.5);
      const hitCenter = projectPointToGuide(currCenter, normal);
      if (hitCenter) {
        const delta = vSub(hitCenter, currCenter);
        const diag = vLen(vSub(pts[2], pts[0]));
        if (vLen(delta) < diag * 0.75) {
          face.centerOffset = vScale(delta, 4);
          changed = true;
        }
      }
    }

    return changed;
  }

  /** Tessellate a CAD face for clean WebGL visualization. */
  tessellateFace(face: CadFace, curveSubdiv = 14): TessellatedFace {
    const ids = face.vertexIds;
    if (this.isFaceStrictlyPlanar(face) || ids.length > 4) {
      // Sample boundary edges (including any in-plane curved Bezier edges!) so planar faces hug curves cleanly!
      const outline: Vec3[] = [];
      for (let i = 0; i < ids.length; i++) {
        const u = ids[i];
        const v = ids[(i + 1) % ids.length];
        if (this.isEdgeCurved(u, v)) {
          const samples = this.sampleEdge(u, v, curveSubdiv);
          for (let s = 0; s < samples.length - 1; s++) {
            outline.push(samples[s]);
          }
        } else {
          outline.push(this.getVertexPos(u));
        }
      }

      const normal = computeNewellNormal(outline);
      const tris = triangulatePlanarPolygon(outline, normal);
      const positions = new Float32Array(outline.length * 3);
      const normals = new Float32Array(outline.length * 3);
      for (let i = 0; i < outline.length; i++) {
        positions[i * 3] = outline[i][0];
        positions[i * 3 + 1] = outline[i][1];
        positions[i * 3 + 2] = outline[i][2];
        normals[i * 3] = normal[0];
        normals[i * 3 + 1] = normal[1];
        normals[i * 3 + 2] = normal[2];
      }
      const indices = new Uint32Array(tris.length * 3);
      for (let i = 0; i < tris.length; i++) {
        indices[i * 3] = tris[i][0];
        indices[i * 3 + 1] = tris[i][1];
        indices[i * 3 + 2] = tris[i][2];
      }
      return { faceId: face.id, positions, normals, indices };
    }

    const grid = this.getFaceBezierGrid(face)!;
    const N = curveSubdiv;
    const stride = N + 1;
    const positions = new Float32Array(stride * stride * 3);
    const normals = new Float32Array(stride * stride * 3);

    for (let iv = 0; iv <= N; iv++) {
      const v = iv / N;
      for (let iu = 0; iu <= N; iu++) {
        const u = iu / N;
        const p = evalBezierPatch3x3(grid, u, v);
        const n = evalBezierPatchNormal(grid, u, v);
        const idx = (iv * stride + iu) * 3;
        positions[idx] = p[0];
        positions[idx + 1] = p[1];
        positions[idx + 2] = p[2];
        normals[idx] = n[0];
        normals[idx + 1] = n[1];
        normals[idx + 2] = n[2];
      }
    }

    const triList: number[] = [];
    for (let iv = 0; iv < N; iv++) {
      for (let iu = 0; iu < N; iu++) {
        const a = iv * stride + iu;
        const b = iv * stride + (iu + 1);
        const c = (iv + 1) * stride + (iu + 1);
        const d = (iv + 1) * stride + iu;
        triList.push(a, b, c);
        // Skip degenerate top triangle on 3-sided pole patches
        if (!(ids.length === 3 && iv === N - 1)) {
          triList.push(a, c, d);
        }
      }
    }

    return {
      faceId: face.id,
      positions,
      normals,
      indices: new Uint32Array(triList),
    };
  }

  /**
   * Analyzes topological edges and detects all boundary loops (open holes).
   */
  analyzeTopology(): TopologyStats {
    const edgeUseCount = new Map<string, number>();
    const halfEdges = new Map<string, { from: number; to: number; faceId: number }[]>();

    let curvedFaceCount = 0;
    for (const face of this.faces.values()) {
      if (!this.isFaceStrictlyPlanar(face)) curvedFaceCount++;
      const ids = face.vertexIds;
      const n = ids.length;
      for (let i = 0; i < n; i++) {
        const u = ids[i];
        const v = ids[(i + 1) % n];
        const key = makeEdgeKey(u, v);
        edgeUseCount.set(key, (edgeUseCount.get(key) ?? 0) + 1);
        const dirKey = `${u}->${v}`;
        const list = halfEdges.get(dirKey) ?? [];
        list.push({ from: u, to: v, faceId: face.id });
        halfEdges.set(dirKey, list);
      }
    }

    let openEdgeCount = 0;
    let nonManifoldEdgeCount = 0;
    // Open boundary directed edges (oriented to close the hole: if face uses u->v, hole boundary needs v->u)
    const openNext = new Map<number, number[]>();

    for (const [key, count] of edgeUseCount.entries()) {
      if (count === 1) {
        openEdgeCount++;
      } else if (count > 2) {
        nonManifoldEdgeCount++;
      }
    }

    for (const face of this.faces.values()) {
      const ids = face.vertexIds;
      const n = ids.length;
      for (let i = 0; i < n; i++) {
        const u = ids[i];
        const v = ids[(i + 1) % n];
        const key = makeEdgeKey(u, v);
        if (edgeUseCount.get(key) === 1) {
          // To cap the hole consistently with face's u->v, the cap must traverse v->u
          const arr = openNext.get(v) ?? [];
          arr.push(u);
          openNext.set(v, arr);
        }
      }
    }

    // Trace closed loops from openNext
    const usedDir = new Set<string>();
    const holeLoops: BoundaryLoop[] = [];

    for (const [start, neighbors] of openNext.entries()) {
      for (const firstNext of neighbors) {
        const startDir = `${start}->${firstNext}`;
        if (usedDir.has(startDir)) continue;

        const loop: number[] = [start];
        const edgeKeys: string[] = [];
        let curr = start;
        let next: number | undefined = firstNext;
        let closed = false;
        let guard = 10000;

        while (next !== undefined && guard-- > 0) {
          const dk = `${curr}->${next}`;
          if (usedDir.has(dk)) break;
          usedDir.add(dk);
          edgeKeys.push(makeEdgeKey(curr, next));
          if (next === start) {
            closed = true;
            break;
          }
          if (loop.includes(next)) {
            // Pinch vertex (figure-8 hole) -> extract sub-loop cleanly
            const idx = loop.indexOf(next);
            const subLoop = loop.slice(idx);
            const subKeys = edgeKeys.slice(idx);
            if (subLoop.length >= 3) {
              holeLoops.push({ vertexIds: subLoop, edgeKeys: subKeys });
            }
            break;
          }
          loop.push(next);
          curr = next;
          const cands = openNext.get(curr) ?? [];
          next = cands.find((c) => !usedDir.has(`${curr}->${c}`));
        }

        if (closed && loop.length >= 3) {
          holeLoops.push({ vertexIds: loop, edgeKeys });
        }
      }
    }

    const isWatertight =
      this.faces.size >= 4 && openEdgeCount === 0 && nonManifoldEdgeCount === 0;

    return {
      vertexCount: this.vertices.size,
      edgeCount: this.edges.size,
      faceCount: this.faces.size,
      curvedFaceCount,
      openEdgeCount,
      nonManifoldEdgeCount,
      holeLoops,
      isWatertight,
    };
  }

  /**
   * Automatically caps all open boundary loops with real CAD faces and ensures consistent outward orientation!
   */
  closeAllHoles(): { closedCount: number; createdFaces: number; isWatertight: boolean } {
    const before = this.analyzeTopology();
    if (before.holeLoops.length === 0) {
      this.orientConsistentlyOutward(false);
      return { closedCount: 0, createdFaces: 0, isWatertight: before.isWatertight };
    }

    this.pushUndo();
    let closedCount = 0;
    let createdFaces = 0;

    for (const loop of before.holeLoops) {
      const ids = loop.vertexIds;
      if (ids.length < 3) continue;

      const pts = ids.map((id) => this.getVertexPos(id));
      const { isPlanar } = checkPlanarity(pts, PLANAR_TOL * 5);
      const anyCurved = ids.some((id, i) =>
        this.isEdgeCurved(id, ids[(i + 1) % ids.length])
      );

      if (ids.length <= 4 || (isPlanar && !anyCurved)) {
        // Direct single CAD face (planar N-gon, planar triangle/quad, or exact Coons NURBS quad!)
        const f = this.addFaceExactOrder(ids);
        if (f) {
          createdFaces++;
          closedCount++;
        }
      } else {
        // Non-planar N-gon hole (N >= 5): close via clean fan from loop centroid vertex (guaranteed watertight)
        const centerPos = vCentroid(pts);
        const centerV = this.addVertex(centerPos, false);
        let fanCreated = 0;
        for (let i = 0; i < ids.length; i++) {
          const u = ids[i];
          const v = ids[(i + 1) % ids.length];
          const f = this.addFaceExactOrder([u, v, centerV.id]);
          if (f) fanCreated++;
        }
        if (fanCreated > 0) {
          createdFaces += fanCreated;
          closedCount++;
        }
      }
    }

    this.orientConsistentlyOutward(false);
    const after = this.analyzeTopology();
    return { closedCount, createdFaces, isWatertight: after.isWatertight };
  }

  private addFaceExactOrder(vertexIds: number[]): CadFace | null {
    if (vertexIds.length < 3) return null;
    for (let i = 0; i < vertexIds.length; i++) {
      this.ensureEdge(vertexIds[i], vertexIds[(i + 1) % vertexIds.length]);
    }
    const face: CadFace = {
      id: this.nextFaceId++,
      vertexIds: [...vertexIds],
      centerOffset: [0, 0, 0],
    };
    this.faces.set(face.id, face);
    return face;
  }

  /**
   * BFS over face adjacency graph to make all connected faces consistently oriented,
   * then ensures positive signed volume (outward normals) for closed shells!
   */
  orientConsistentlyOutward(recordUndo = true): void {
    if (this.faces.size === 0) return;
    if (recordUndo) this.pushUndo();

    // Build edge -> list of (faceId, dir: +1 if vA->vB else -1)
    const adj = new Map<string, Array<{ faceId: number; dir: number }>>();
    for (const f of this.faces.values()) {
      const ids = f.vertexIds;
      for (let i = 0; i < ids.length; i++) {
        const u = ids[i];
        const v = ids[(i + 1) % ids.length];
        const key = makeEdgeKey(u, v);
        const dir = u < v ? 1 : -1;
        const arr = adj.get(key) ?? [];
        arr.push({ faceId: f.id, dir });
        adj.set(key, arr);
      }
    }

    const visited = new Set<number>();

    for (const startFace of this.faces.values()) {
      if (visited.has(startFace.id)) continue;

      const comp: number[] = [];
      const queue: number[] = [startFace.id];
      visited.add(startFace.id);

      while (queue.length > 0) {
        const fId = queue.shift()!;
        comp.push(fId);
        const f = this.faces.get(fId)!;
        const ids = f.vertexIds;
        for (let i = 0; i < ids.length; i++) {
          const u = ids[i];
          const v = ids[(i + 1) % ids.length];
          const key = makeEdgeKey(u, v);
          const myDir = u < v ? 1 : -1;
          const neighbors = adj.get(key) ?? [];
          if (neighbors.length !== 2) continue;
          for (const nb of neighbors) {
            if (nb.faceId === fId || visited.has(nb.faceId)) continue;
            const nbFace = this.faces.get(nb.faceId)!;
            // Recompute neighbor's current direction along this edge
            let nbDir = 0;
            for (let j = 0; j < nbFace.vertexIds.length; j++) {
              const nu = nbFace.vertexIds[j];
              const nv = nbFace.vertexIds[(j + 1) % nbFace.vertexIds.length];
              if (makeEdgeKey(nu, nv) === key) {
                nbDir = nu < nv ? 1 : -1;
                break;
              }
            }
            // Adjacent faces MUST traverse shared edge in OPPOSITE directions
            if (nbDir === myDir) {
              nbFace.vertexIds.reverse();
            }
            visited.add(nb.faceId);
            queue.push(nb.faceId);
          }
        }
      }

      // Check signed volume of this component (if closed, volume > 0 means outward normals)
      let vol6 = 0;
      for (const fId of comp) {
        const f = this.faces.get(fId)!;
        const tess = this.tessellateFace(f, 4);
        for (let i = 0; i < tess.indices.length; i += 3) {
          const ia = tess.indices[i] * 3;
          const ib = tess.indices[i + 1] * 3;
          const ic = tess.indices[i + 2] * 3;
          const a: Vec3 = [tess.positions[ia], tess.positions[ia + 1], tess.positions[ia + 2]];
          const b: Vec3 = [tess.positions[ib], tess.positions[ib + 1], tess.positions[ib + 2]];
          const c: Vec3 = [tess.positions[ic], tess.positions[ic + 1], tess.positions[ic + 2]];
          vol6 += vDot(a, vCross(b, c));
        }
      }

      // Only flip based on volume if component looks closed (no open edges inside component)
      let compHasOpen = false;
      for (const fId of comp) {
        const f = this.faces.get(fId)!;
        for (let i = 0; i < f.vertexIds.length; i++) {
          const key = makeEdgeKey(f.vertexIds[i], f.vertexIds[(i + 1) % f.vertexIds.length]);
          if ((adj.get(key)?.length ?? 0) !== 2) {
            compHasOpen = true;
            break;
          }
        }
        if (compHasOpen) break;
      }

      if (!compHasOpen && vol6 < -EPS) {
        for (const fId of comp) {
          this.faces.get(fId)!.vertexIds.reverse();
        }
      }
    }
  }
}
