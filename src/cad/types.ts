export type Vec3 = [number, number, number];

export interface CadVertex {
  id: number;
  pos: Vec3;
}

/**
 * Shared topological edge between vA and vB (canonical: vA < vB).
 * midOffset is the displacement from the chord midpoint (P_A + P_B) / 2
 * to the quadratic Bezier control point Q_mid.
 * When |midOffset| == 0, the edge is an exact straight LINE.
 * Otherwise it is an exact degree-2 B_SPLINE_CURVE_WITH_KNOTS.
 */
export interface CadEdge {
  key: string;
  vA: number;
  vB: number;
  midOffset: Vec3;
  /** True when user explicitly created this edge (so it stays alive even before belonging to a face) */
  standalone?: boolean;
}

/**
 * Real CAD B-Rep Face.
 * - Planar when all vertices are coplanar, all boundary edges are straight, and centerOffset == 0.
 * - Curved / Warped Quad (or Curved Triangle) -> exact degree 2x2 B_SPLINE_SURFACE_WITH_KNOTS.
 */
export interface CadFace {
  id: number;
  vertexIds: number[];
  /** Interior control point displacement relative to the natural Coons interior point. */
  centerOffset: Vec3;
}

export interface CadSnapshot {
  nextVertexId: number;
  nextFaceId: number;
  vertices: Array<{ id: number; pos: Vec3 }>;
  edges: Array<{ key: string; vA: number; vB: number; midOffset: Vec3; standalone?: boolean }>;
  faces: Array<{ id: number; vertexIds: number[]; centerOffset: Vec3 }>;
}

export interface BoundaryLoop {
  vertexIds: number[];
  edgeKeys: string[];
}

export interface TopologyStats {
  vertexCount: number;
  edgeCount: number;
  faceCount: number;
  curvedFaceCount: number;
  openEdgeCount: number;
  nonManifoldEdgeCount: number;
  holeLoops: BoundaryLoop[];
  isWatertight: boolean;
}

export interface FaceCurveMetrics {
  isPlanar: boolean;
  isCurved: boolean;
  /** Physical dome height at (u=0.5, v=0.5) along face normal, in mm */
  domeHeight: number;
  /** Physical arch height along U-edges (edges 0 & 2) along face normal, in mm */
  archU: number;
  /** Physical arch height along V-edges (edges 1 & 3) along face normal, in mm */
  archV: number;
  /** Surface center point (u=0.5, v=0.5) */
  surfaceCenter: Vec3;
  /** Base chord center (without dome) */
  baseCenter: Vec3;
  /** Outward unit normal */
  normal: Vec3;
}

export type ToolMode = 'vertex' | 'face' | 'guide-edge' | 'curve' | 'select';
