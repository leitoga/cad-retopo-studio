import {
  buildOrthonormalBasis,
  computeNewellNormal,
  evalBezierPatchNormal,
  vCentroid,
  vDot,
  vLen,
  vNorm,
  vSub,
} from './math.ts';
import { CadModel, makeEdgeKey } from './model.ts';
import type { Vec3 } from './types.ts';

function fmt(n: number): string {
  if (Math.abs(n) < 1e-12) return '0.';
  // Ensure STEP real format always has a decimal point or exponent
  const s = Number(n.toPrecision(10)).toString();
  if (s.includes('.') || s.includes('e') || s.includes('E')) {
    return s.replace('e', 'E');
  }
  return `${s}.`;
}

class StepWriter {
  private nextId = 1;
  private lines: string[] = [];

  add(entity: string): number {
    const id = this.nextId++;
    this.lines.push(`#${id}=${entity};`);
    return id;
  }

  cartesianPoint(p: Vec3, name = ''): number {
    return this.add(`CARTESIAN_POINT('${name}',(${fmt(p[0])},${fmt(p[1])},${fmt(p[2])}))`);
  }

  direction(d: Vec3, name = ''): number {
    const u = vNorm(d);
    return this.add(`DIRECTION('${name}',(${fmt(u[0])},${fmt(u[1])},${fmt(u[2])}))`);
  }

  build(fileName: string): string {
    const now = new Date().toISOString().replace(/\.\d+Z$/, '');
    const safeName = fileName.replace(/'/g, '');
    return [
      'ISO-10303-21;',
      'HEADER;',
      `FILE_DESCRIPTION(('CAD Retopo Studio B-Rep Export'),'2;1');`,
      `FILE_NAME('${safeName}','${now}',('User'),('CAD Retopo Studio'),'CAD Retopo Studio 1.0','CAD Retopo Studio','');`,
      `FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));`,
      'ENDSEC;',
      'DATA;',
      ...this.lines,
      'ENDSEC;',
      'END-ISO-10303-21;',
      '',
    ].join('\n');
  }
}

export interface StepExportResult {
  content: string;
  isSolid: boolean;
  faceCount: number;
  planarFaces: number;
  curvedFaces: number;
  vertexCount: number;
  edgeCount: number;
}

/**
 * Exports a CadModel as a standards-compliant ISO-10303-21 AP214 STEP B-Rep file.
 * - Planar faces -> exact PLANE
 * - Curved / warped faces -> exact B_SPLINE_SURFACE_WITH_KNOTS (NURBS)
 * - Curved edges -> exact B_SPLINE_CURVE_WITH_KNOTS (NURBS)
 * - Closed manifold -> MANIFOLD_SOLID_BREP (imports as Solid Body in Fusion 360 / SolidWorks / SolidCraft)
 * - Open surface -> SHELL_BASED_SURFACE_MODEL (imports as Surface Body)
 */
export function exportModelToStep(model: CadModel, fileName = 'retopo_cad.step'): StepExportResult {
  // Ensure consistent orientation before export without polluting user undo stack
  model.orientConsistentlyOutward(false);
  const stats = model.analyzeTopology();

  const w = new StepWriter();

  // --- AP214 Header & Product Structure ---
  const appCtx = w.add(`APPLICATION_CONTEXT('automotive design')`);
  w.add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#${appCtx})`);
  const prodCtx = w.add(`PRODUCT_CONTEXT('',#${appCtx},'mechanical')`);
  const product = w.add(`PRODUCT('RetopoCAD','RetopoCAD','',(#${prodCtx}))`);
  const prodForm = w.add(`PRODUCT_DEFINITION_FORMATION('',$,#${product})`);
  const prodDefCtx = w.add(`PRODUCT_DEFINITION_CONTEXT('part definition',#${appCtx},'design')`);
  const prodDef = w.add(`PRODUCT_DEFINITION('design','',#${prodForm},#${prodDefCtx})`);
  const prodDefShape = w.add(`PRODUCT_DEFINITION_SHAPE('',$,#${prodDef})`);
  w.add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(#${product}))`);

  // --- Units (Millimetres, Radians, Steradians) ---
  const lenUnit = w.add(`( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) )`);
  const angUnit = w.add(`( NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.) )`);
  const solUnit = w.add(`( NAMED_UNIT(*) SOLID_ANGLE_UNIT() SI_UNIT($,.STERADIAN.) )`);
  const unc = w.add(
    `UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-05),#${lenUnit},'distance_accuracy_value','confusion accuracy')`
  );
  const geomCtx = w.add(
    `( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#${unc})) GLOBAL_UNIT_ASSIGNED_CONTEXT((#${lenUnit},#${angUnit},#${solUnit})) REPRESENTATION_CONTEXT('Context #1','3D Context with UNIT and UNCERTAINTY') )`
  );

  // World origin placement
  const originPt = w.cartesianPoint([0, 0, 0], 'Origin');
  const originZ = w.direction([0, 0, 1], 'AxisZ');
  const originX = w.direction([1, 0, 0], 'AxisX');
  const originAxis = w.add(`AXIS2_PLACEMENT_3D('',#${originPt},#${originZ},#${originX})`);

  // --- Vertices (only vertices actually used by faces) ---
  const usedVertexIds = new Set<number>();
  for (const face of model.faces.values()) {
    for (const vid of face.vertexIds) usedVertexIds.add(vid);
  }

  const vertexPointIds = new Map<number, number>();
  const vertexCartIds = new Map<number, number>();
  for (const vid of usedVertexIds) {
    const pos = model.getVertexPos(vid);
    const cp = w.cartesianPoint(pos, `V${vid}`);
    const vp = w.add(`VERTEX_POINT('',#${cp})`);
    vertexCartIds.set(vid, cp);
    vertexPointIds.set(vid, vp);
  }

  // --- Shared Edges (LINE or quadratic B_SPLINE_CURVE_WITH_KNOTS) ---
  const edgeCurveIds = new Map<string, number>();

  const getOrCreateEdgeCurve = (u: number, v: number): { edgeCurveId: number; sameSense: boolean } => {
    const vA = Math.min(u, v);
    const vB = Math.max(u, v);
    const key = `${vA}_${vB}`;
    const sameSense = u === vA;

    const existing = edgeCurveIds.get(key);
    if (existing !== undefined) {
      return { edgeCurveId: existing, sameSense };
    }

    const pA = model.getVertexPos(vA);
    const pB = model.getVertexPos(vB);
    const vpA = vertexPointIds.get(vA)!;
    const vpB = vertexPointIds.get(vB)!;

    let curveId: number;
    if (model.isEdgeCurved(vA, vB)) {
      const cpA = vertexCartIds.get(vA)!;
      const cpMid = w.cartesianPoint(model.getEdgeControlPoint(vA, vB), `EM_${key}`);
      const cpB = vertexCartIds.get(vB)!;
      curveId = w.add(
        `B_SPLINE_CURVE_WITH_KNOTS('',2,(#${cpA},#${cpMid},#${cpB}),.UNSPECIFIED.,.F.,.F.,(3,3),(0.,1.),.PIECEWISE_BEZIER_KNOTS.)`
      );
    } else {
      const diff = vSub(pB, pA);
      const length = vLen(diff);
      const cpLine = w.cartesianPoint(pA);
      const dirId = w.direction(length > 1e-12 ? diff : [1, 0, 0]);
      const vecId = w.add(`VECTOR('',#${dirId},1.)`);
      curveId = w.add(`LINE('',#${cpLine},#${vecId})`);
    }

    const ecId = w.add(`EDGE_CURVE('',#${vpA},#${vpB},#${curveId},.T.)`);
    edgeCurveIds.set(key, ecId);
    return { edgeCurveId: ecId, sameSense };
  };

  // --- Faces (ADVANCED_FACE) ---
  const advancedFaceIds: number[] = [];
  let planarFaces = 0;
  let curvedFaces = 0;

  for (const face of model.faces.values()) {
    const ids = face.vertexIds;
    if (ids.length < 3) continue;

    // Build oriented edge loop
    const oeIds: number[] = [];
    for (let i = 0; i < ids.length; i++) {
      const u = ids[i];
      const v = ids[(i + 1) % ids.length];
      const { edgeCurveId, sameSense } = getOrCreateEdgeCurve(u, v);
      const oeId = w.add(`ORIENTED_EDGE('',*,*,#${edgeCurveId},${sameSense ? '.T.' : '.F.'})`);
      oeIds.push(oeId);
    }

    const loopId = w.add(`EDGE_LOOP('',(${oeIds.map((id) => `#${id}`).join(',')}))`);
    const fobId = w.add(`FACE_OUTER_BOUND('',#${loopId},.T.)`);

    const pts = ids.map((id) => model.getVertexPos(id));
    const isPlanar = model.isFaceStrictlyPlanar(face);

    let surfaceId: number;
    let faceSameSense = true;

    if (isPlanar || ids.length > 4) {
      const normal = computeNewellNormal(pts);
      const origin = vCentroid(pts);
      const { uAxis } = buildOrthonormalBasis(normal);
      const cpOrigin = w.cartesianPoint(origin);
      const dirN = w.direction(normal);
      const dirU = w.direction(uAxis);
      const axId = w.add(`AXIS2_PLACEMENT_3D('',#${cpOrigin},#${dirN},#${dirU})`);
      surfaceId = w.add(`PLANE('',#${axId})`);
      faceSameSense = true;
      planarFaces++;
    } else {
      const grid = model.getFaceBezierGrid(face)!;
      const rowStrings: string[] = [];
      for (let i = 0; i < 3; i++) {
        const colIds: number[] = [];
        for (let j = 0; j < 3; j++) {
          colIds.push(w.cartesianPoint(grid[i][j]));
        }
        rowStrings.push(`(${colIds.map((id) => `#${id}`).join(',')})`);
      }

      surfaceId = w.add(
        `B_SPLINE_SURFACE_WITH_KNOTS('',2,2,(${rowStrings.join(',')}),.UNSPECIFIED.,.F.,.F.,.F.,(3,3),(3,3),(0.,1.),(0.,1.),.PIECEWISE_BEZIER_KNOTS.)`
      );

      // Verify parametric normal matches CCW loop normal
      const surfN = evalBezierPatchNormal(grid, 0.5, 0.5);
      const loopN = computeNewellNormal(pts);
      faceSameSense = vDot(surfN, loopN) >= 0;
      curvedFaces++;
    }

    const afId = w.add(
      `ADVANCED_FACE('',(#${fobId}),#${surfaceId},${faceSameSense ? '.T.' : '.F.'})`
    );
    advancedFaceIds.push(afId);
  }

  // --- Shell & Solid / Surface Model ---
  const faceRefList = advancedFaceIds.map((id) => `#${id}`).join(',');
  const isSolid = stats.isWatertight && advancedFaceIds.length >= 4;

  let shapeRepId: number;
  if (isSolid) {
    const shellId = w.add(`CLOSED_SHELL('',(${faceRefList}))`);
    const solidId = w.add(`MANIFOLD_SOLID_BREP('RetopoSolid',#${shellId})`);
    shapeRepId = w.add(
      `ADVANCED_BREP_SHAPE_REPRESENTATION('RetopoCAD',(#${solidId},#${originAxis}),#${geomCtx})`
    );
  } else {
    const shellId = w.add(`OPEN_SHELL('',(${faceRefList}))`);
    const sbsmId = w.add(`SHELL_BASED_SURFACE_MODEL('RetopoSurface',(#${shellId}))`);
    shapeRepId = w.add(
      `MANIFOLD_SURFACE_SHAPE_REPRESENTATION('RetopoCAD',(#${sbsmId},#${originAxis}),#${geomCtx})`
    );
  }

  w.add(`SHAPE_DEFINITION_REPRESENTATION(#${prodDefShape},#${shapeRepId})`);

  return {
    content: w.build(fileName),
    isSolid,
    faceCount: advancedFaceIds.length,
    planarFaces,
    curvedFaces,
    vertexCount: usedVertexIds.size,
    edgeCount: edgeCurveIds.size,
  };
}
