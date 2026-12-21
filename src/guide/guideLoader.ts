import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import type { Vec3 } from '../cad/types.ts';

export interface FeatureEdgeGraph {
  nodes: Vec3[];
  adj: Array<Array<{ to: number; dist: number }>>;
}

export interface GuideEdgeChain {
  id: number;
  points: Vec3[];
  start: Vec3;
  end: Vec3;
  midpoint: Vec3;
  length: number;
  isClosed: boolean;
}

export interface GuideAsset {
  name: string;
  format: 'STL' | 'STEP' | 'DEMO';
  geometry: THREE.BufferGeometry;
  /** High-priority corner vertices where >= 3 feature edges meet (flat Float32Array [x,y,z,...]) */
  cornerVertices: Float32Array;
  /** Deduplicated vertices (flat Float32Array [x,y,z,...]) for fast snapping */
  snapVertices: Float32Array;
  /** Feature/CAD edges geometry for crisp visual reference */
  edgesGeometry: THREE.BufferGeometry;
  /** Graph of guide feature edges so creating an edge between 2 vertices follows curved guide edges! */
  featureGraph: FeatureEdgeGraph;
  /** Decomposed continuous guide curves/edges (between corners) for direct selection & tracing */
  edgeChains: GuideEdgeChain[];
  boundingBox: THREE.Box3;
  triangleCount: number;
}

declare global {
  interface Window {
    occtimportjs?: (opts?: { locateFile?: (path: string) => string }) => Promise<{
      ReadStepFile: (
        content: Uint8Array,
        params: Record<string, unknown> | null
      ) => {
        success: boolean;
        meshes: Array<{
          name?: string;
          attributes: {
            position: { array: number[] | Float32Array };
            normal?: { array: number[] | Float32Array };
          };
          index?: { array: number[] | Uint32Array };
          brep_faces?: Array<{ first: number; last: number }>;
        }>;
      };
    }>;
  }
}

let occtPromise: Promise<NonNullable<Window['occtimportjs']> extends (...args: never[]) => infer R ? Awaited<R> : never> | null = null;

async function getOcct(): Promise<Awaited<ReturnType<NonNullable<Window['occtimportjs']>>>> {
  if (occtPromise) return occtPromise;
  occtPromise = new Promise((resolve, reject) => {
    const init = () => {
      if (!window.occtimportjs) {
        reject(new Error('No se pudo inicializar el motor OpenCASCADE (occt-import-js).'));
        return;
      }
      window
        .occtimportjs({
          locateFile: (file: string) => `/occt/${file}`,
        })
        .then(resolve)
        .catch(reject);
    };

    if (window.occtimportjs) {
      init();
      return;
    }

    const script = document.createElement('script');
    script.src = '/occt/occt-import-js.js';
    script.async = true;
    script.onload = init;
    script.onerror = () => reject(new Error('Error cargando /occt/occt-import-js.js'));
    document.head.appendChild(script);
  });
  return occtPromise;
}

/**
 * Deduplicate vertices into a flat Float32Array for super-fast screen-space vertex snapping.
 * Also optionally merges extra explicit CAD vertices (e.g. from B-Rep corners).
 */
function extractSnapVertices(
  geometry: THREE.BufferGeometry,
  extraPoints?: Vec3[],
  maxVertices = 35000
): Float32Array {
  const posAttr = geometry.getAttribute('position');
  const seen = new Set<string>();
  const pts: number[] = [];

  const pushPt = (x: number, y: number, z: number) => {
    const kx = Math.round(x * 1000);
    const ky = Math.round(y * 1000);
    const kz = Math.round(z * 1000);
    const key = `${kx},${ky},${kz}`;
    if (seen.has(key)) return;
    seen.add(key);
    pts.push(x, y, z);
  };

  if (extraPoints) {
    for (const p of extraPoints) pushPt(p[0], p[1], p[2]);
  }

  // First extract vertices lying on sharp/feature edges so CAD corners are always prioritized!
  const sharpEdges = new THREE.EdgesGeometry(geometry, 15);
  const edgePos = sharpEdges.getAttribute('position');
  if (edgePos) {
    for (let i = 0; i < edgePos.count; i++) {
      pushPt(edgePos.getX(i), edgePos.getY(i), edgePos.getZ(i));
    }
  }
  sharpEdges.dispose();

  // Then include remaining mesh vertices (subsampled only if massive multi-million STL)
  if (posAttr) {
    const step = posAttr.count > maxVertices * 4 ? Math.ceil(posAttr.count / (maxVertices * 2)) : 1;
    for (let i = 0; i < posAttr.count && pts.length / 3 < maxVertices; i += step) {
      pushPt(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
    }
  }

  return new Float32Array(pts);
}

/**
 * Builds an adjacency graph of all feature edges on the guide (threshold 12°)
 * so Dijkstra can trace any curved arch, cylinder rim, or chamfer directly along the guide!
 */
function buildFeatureEdgeGraph(geometry: THREE.BufferGeometry): FeatureEdgeGraph {
  const edgeGeo = new THREE.EdgesGeometry(geometry, 12);
  const pos = edgeGeo.getAttribute('position');
  const nodes: Vec3[] = [];
  const adj: Array<Array<{ to: number; dist: number }>> = [];
  const keyToIdx = new Map<string, number>();

  const getNode = (x: number, y: number, z: number): number => {
    const k = `${Math.round(x * 200)},${Math.round(y * 200)},${Math.round(z * 200)}`;
    const existing = keyToIdx.get(k);
    if (existing !== undefined) return existing;
    const idx = nodes.length;
    nodes.push([x, y, z]);
    adj.push([]);
    keyToIdx.set(k, idx);
    return idx;
  };

  if (pos) {
    const segPairs = new Set<string>();
    for (let i = 0; i + 1 < pos.count; i += 2) {
      const a = getNode(pos.getX(i), pos.getY(i), pos.getZ(i));
      const b = getNode(pos.getX(i + 1), pos.getY(i + 1), pos.getZ(i + 1));
      if (a === b) continue;
      const pk = a < b ? `${a}_${b}` : `${b}_${a}`;
      if (segPairs.has(pk)) continue;
      segPairs.add(pk);
      const pa = nodes[a];
      const pb = nodes[b];
      const d = Math.hypot(pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]);
      if (d > 1e-6) {
        adj[a].push({ to: b, dist: d });
        adj[b].push({ to: a, dist: d });
      }
    }
  }
  edgeGeo.dispose();
  return { nodes, adj };
}

/**
 * Traces the shortest path along the guide's feature edges from pA to pB (via Dijkstra)
 * and returns the exact arc-length midpoint on that curved guide edge!
 * Returns null if pA/pB are not connected by a nearby feature edge curve.
 */
export function traceFeatureEdgeMidpoint(
  graph: FeatureEdgeGraph,
  pA: Vec3,
  pB: Vec3
): Vec3 | null {
  const { nodes, adj } = graph;
  if (nodes.length === 0) return null;

  const chordLen = Math.hypot(pB[0] - pA[0], pB[1] - pA[1], pB[2] - pA[2]);
  if (chordLen < 1e-4) return null;

  const snapTol = Math.max(0.8, chordLen * 0.04);
  const snapTolSq = snapTol * snapTol;

  let startIdx = -1;
  let endIdx = -1;
  let bestA = snapTolSq;
  let bestB = snapTolSq;

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const da = (n[0] - pA[0]) ** 2 + (n[1] - pA[1]) ** 2 + (n[2] - pA[2]) ** 2;
    if (da < bestA) {
      bestA = da;
      startIdx = i;
    }
    const db = (n[0] - pB[0]) ** 2 + (n[1] - pB[1]) ** 2 + (n[2] - pB[2]) ** 2;
    if (db < bestB) {
      bestB = db;
      endIdx = i;
    }
  }

  if (startIdx === -1 || endIdx === -1 || startIdx === endIdx) return null;

  // Bounded Dijkstra (only explore paths up to 2.0 * chordLen — e.g. semicircular arch is pi/2 ≈ 1.57x!)
  const maxPathLen = chordLen * 2.0;
  const dist = new Float64Array(nodes.length);
  dist.fill(Infinity);
  const prev = new Int32Array(nodes.length);
  prev.fill(-1);
  const visited = new Uint8Array(nodes.length);

  dist[startIdx] = 0;
  // Simple binary min-heap for fast O(E log V)
  const heapIdx: number[] = [startIdx];
  const heapDist: number[] = [0];

  const pushHeap = (idx: number, d: number) => {
    let i = heapIdx.length;
    heapIdx.push(idx);
    heapDist.push(d);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapDist[p] <= heapDist[i]) break;
      [heapIdx[p], heapIdx[i]] = [heapIdx[i], heapIdx[p]];
      [heapDist[p], heapDist[i]] = [heapDist[i], heapDist[p]];
      i = p;
    }
  };

  const popHeap = (): number => {
    const top = heapIdx[0];
    const lastI = heapIdx.pop()!;
    const lastD = heapDist.pop()!;
    if (heapIdx.length > 0) {
      heapIdx[0] = lastI;
      heapDist[0] = lastD;
      let i = 0;
      const n = heapIdx.length;
      while (true) {
        let smallest = i;
        const l = i * 2 + 1;
        const r = i * 2 + 2;
        if (l < n && heapDist[l] < heapDist[smallest]) smallest = l;
        if (r < n && heapDist[r] < heapDist[smallest]) smallest = r;
        if (smallest === i) break;
        [heapIdx[i], heapIdx[smallest]] = [heapIdx[smallest], heapIdx[i]];
        [heapDist[i], heapDist[smallest]] = [heapDist[smallest], heapDist[i]];
        i = smallest;
      }
    }
    return top;
  };

  while (heapIdx.length > 0) {
    const u = popHeap();
    if (visited[u]) continue;
    visited[u] = 1;
    if (u === endIdx) break;
    const du = dist[u];
    if (du > maxPathLen) break;

    for (const edge of adj[u]) {
      if (visited[edge.to]) continue;
      const nd = du + edge.dist;
      if (nd <= maxPathLen && nd < dist[edge.to]) {
        dist[edge.to] = nd;
        prev[edge.to] = u;
        pushHeap(edge.to, nd);
      }
    }
  }

  if (prev[endIdx] === -1) return null;

  // Reconstruct path and find exact arc-length midpoint
  const path: number[] = [];
  for (let c = endIdx; c !== -1; c = prev[c]) {
    path.push(c);
  }
  path.reverse();

  const totalLen = dist[endIdx];
  const halfLen = totalLen * 0.5;
  let accum = 0;

  for (let i = 0; i < path.length - 1; i++) {
    const a = nodes[path[i]];
    const b = nodes[path[i + 1]];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (accum + segLen >= halfLen && segLen > 1e-8) {
      const t = (halfLen - accum) / segLen;
      return [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
      ];
    }
    accum += segLen;
  }

  return nodes[path[Math.floor(path.length / 2)]];
}

/**
 * Extracts high-priority CAD corner vertices (nodes where >= 3 feature edges meet,
 * or sharp degree-2 corners with turn angle > 42°).
 */
function extractCornerVertices(graph: FeatureEdgeGraph): Float32Array {
  const out: number[] = [];
  const { nodes, adj } = graph;
  for (let i = 0; i < nodes.length; i++) {
    const deg = adj[i].length;
    let isCorner = deg >= 3;
    if (!isCorner && deg === 2) {
      const a = nodes[adj[i][0].to];
      const p = nodes[i];
      const b = nodes[adj[i][1].to];
      const d1x = p[0] - a[0], d1y = p[1] - a[1], d1z = p[2] - a[2];
      const d2x = b[0] - p[0], d2y = b[1] - p[1], d2z = b[2] - p[2];
      const l1 = Math.hypot(d1x, d1y, d1z);
      const l2 = Math.hypot(d2x, d2y, d2z);
      if (l1 > 1e-6 && l2 > 1e-6) {
        const cosA = (d1x * d2x + d1y * d2y + d1z * d2z) / (l1 * l2);
        if (cosA < 0.74) isCorner = true; // > ~42° sharp turn
      }
    }
    if (isCorner) {
      out.push(nodes[i][0], nodes[i][1], nodes[i][2]);
    }
  }
  return new Float32Array(out);
}

/**
 * Decomposes the guide's feature edge graph into continuous selectable CAD chains
 * (e.g. an entire curved arch or straight edge between 3-edge corners is 1 clickable chain!).
 */
function buildGuideEdgeChains(graph: FeatureEdgeGraph): GuideEdgeChain[] {
  const { nodes, adj } = graph;
  const chains: GuideEdgeChain[] = [];
  if (nodes.length === 0) return chains;

  const isJunction = new Uint8Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    const deg = adj[i].length;
    if (deg !== 2) {
      isJunction[i] = 1;
    } else {
      const a = nodes[adj[i][0].to];
      const p = nodes[i];
      const b = nodes[adj[i][1].to];
      const d1x = p[0] - a[0], d1y = p[1] - a[1], d1z = p[2] - a[2];
      const d2x = b[0] - p[0], d2y = b[1] - p[1], d2z = b[2] - p[2];
      const l1 = Math.hypot(d1x, d1y, d1z);
      const l2 = Math.hypot(d2x, d2y, d2z);
      if (l1 > 1e-6 && l2 > 1e-6) {
        const cosA = (d1x * d2x + d1y * d2y + d1z * d2z) / (l1 * l2);
        if (cosA < 0.7) isJunction[i] = 1; // Break chains at sharp corners (> ~45°)
      }
    }
  }

  const visited = new Set<string>();
  const eKey = (u: number, v: number) => (u < v ? `${u}_${v}` : `${v}_${u}`);

  const finalizeChain = (nodeSeq: number[], isClosed: boolean) => {
    if (nodeSeq.length < 2) return;
    const pts = nodeSeq.map((idx) => nodes[idx]);
    let totalLen = 0;
    const segLens: number[] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      segLens.push(l);
      totalLen += l;
    }
    if (totalLen < 1e-4) return;

    const half = totalLen * 0.5;
    let accum = 0;
    let midpoint: Vec3 = pts[Math.floor(pts.length / 2)];
    for (let i = 0; i < segLens.length; i++) {
      const sl = segLens[i];
      if (accum + sl >= half && sl > 1e-8) {
        const t = (half - accum) / sl;
        const a = pts[i];
        const b = pts[i + 1];
        midpoint = [
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          a[2] + (b[2] - a[2]) * t,
        ];
        break;
      }
      accum += sl;
    }

    chains.push({
      id: chains.length + 1,
      points: pts,
      start: pts[0],
      end: pts[pts.length - 1],
      midpoint,
      length: totalLen,
      isClosed,
    });
  };

  // Pass 1: Trace all chains starting from junction nodes
  for (let start = 0; start < nodes.length; start++) {
    if (!isJunction[start]) continue;
    for (const nb of adj[start]) {
      const k = eKey(start, nb.to);
      if (visited.has(k)) continue;
      visited.add(k);

      const seq = [start, nb.to];
      let prev = start;
      let curr = nb.to;
      let guard = 10000;

      while (!isJunction[curr] && guard-- > 0) {
        const nextEdge = adj[curr].find((e) => e.to !== prev);
        if (!nextEdge) break;
        const nk = eKey(curr, nextEdge.to);
        if (visited.has(nk)) break;
        visited.add(nk);
        seq.push(nextEdge.to);
        prev = curr;
        curr = nextEdge.to;
        if (curr === start) break;
      }
      finalizeChain(seq, curr === start);
    }
  }

  // Pass 2: Trace any remaining pure closed loops (e.g. smooth circular rims with all degree-2 nodes)
  for (let start = 0; start < nodes.length; start++) {
    for (const nb of adj[start]) {
      const k = eKey(start, nb.to);
      if (visited.has(k)) continue;
      visited.add(k);

      const seq = [start, nb.to];
      let prev = start;
      let curr = nb.to;
      let guard = 10000;

      while (curr !== start && guard-- > 0) {
        const nextEdge = adj[curr].find((e) => e.to !== prev && !visited.has(eKey(curr, e.to)));
        if (!nextEdge) break;
        visited.add(eKey(curr, nextEdge.to));
        seq.push(nextEdge.to);
        prev = curr;
        curr = nextEdge.to;
      }
      finalizeChain(seq, curr === start);
    }
  }

  return chains;
}

function finalizeGuideAsset(
  name: string,
  format: 'STL' | 'STEP' | 'DEMO',
  geometry: THREE.BufferGeometry,
  extraSnapPoints?: Vec3[]
): GuideAsset {
  // Always center the guide geometry around its exact bounding-box center -> (0, 0, 0)
  geometry.computeBoundingBox();
  let centeredExtra = extraSnapPoints;
  if (geometry.boundingBox && !geometry.boundingBox.isEmpty()) {
    const center = new THREE.Vector3();
    geometry.boundingBox.getCenter(center);
    geometry.translate(-center.x, -center.y, -center.z);
    if (extraSnapPoints) {
      centeredExtra = extraSnapPoints.map((p) => [
        p[0] - center.x,
        p[1] - center.y,
        p[2] - center.z,
      ]);
    }
  }

  if (!geometry.getAttribute('normal')) {
    geometry.computeVertexNormals();
  }
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  const edgesGeometry = new THREE.EdgesGeometry(geometry, 18);
  const featureGraph = buildFeatureEdgeGraph(geometry);
  const cornerVertices = extractCornerVertices(featureGraph);
  const edgeChains = buildGuideEdgeChains(featureGraph);
  const snapVertices = extractSnapVertices(geometry, centeredExtra);
  const index = geometry.getIndex();
  const pos = geometry.getAttribute('position');
  const triangleCount = index ? Math.floor(index.count / 3) : Math.floor((pos?.count ?? 0) / 3);

  return {
    name,
    format,
    geometry,
    cornerVertices,
    snapVertices,
    edgesGeometry,
    featureGraph,
    edgeChains,
    boundingBox: geometry.boundingBox ? geometry.boundingBox.clone() : new THREE.Box3(),
    triangleCount,
  };
}

export async function loadGuideFile(file: File): Promise<GuideAsset> {
  const lower = file.name.toLowerCase();
  const buffer = await file.arrayBuffer();

  if (lower.endsWith('.stl')) {
    const loader = new STLLoader();
    const geometry = loader.parse(buffer);
    return finalizeGuideAsset(file.name, 'STL', geometry);
  }

  if (lower.endsWith('.step') || lower.endsWith('.stp')) {
    const occt = await getOcct();
    const res = occt.ReadStepFile(new Uint8Array(buffer), {
      linearUnit: 'millimeter',
      linearDeflectionType: 'bounding_box_ratio',
      linearDeflection: 0.002,
      angularDeflection: 0.25,
    });

    if (!res.success || res.meshes.length === 0) {
      throw new Error('OpenCASCADE no encontró geometría válida en el archivo STEP.');
    }

    // Merge all B-Rep meshes into one unified reference BufferGeometry
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    let vertexOffset = 0;

    for (const mesh of res.meshes) {
      const pArr = mesh.attributes.position.array;
      const nArr = mesh.attributes.normal?.array;
      const vCount = Math.floor(pArr.length / 3);

      for (let i = 0; i < pArr.length; i++) {
        positions.push(pArr[i]);
      }
      if (nArr && nArr.length === pArr.length) {
        for (let i = 0; i < nArr.length; i++) {
          normals.push(nArr[i]);
        }
      } else {
        for (let i = 0; i < pArr.length; i++) {
          normals.push(0);
        }
      }

      if (mesh.index) {
        const iArr = mesh.index.array;
        for (let i = 0; i < iArr.length; i++) {
          indices.push(iArr[i] + vertexOffset);
        }
      } else {
        for (let i = 0; i < vCount; i++) {
          indices.push(i + vertexOffset);
        }
      }
      vertexOffset += vCount;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (normals.some((v) => v !== 0)) {
      geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    }
    geometry.setIndex(indices);

    return finalizeGuideAsset(file.name, 'STEP', geometry);
  }

  throw new Error('Formato no soportado. Cargá un archivo .stl, .step o .stp');
}

/**
 * Generates a clean mechanical demo guide (chamfered/arched bracket block) in Z-up mm
 * so the user can test vertex snapping, face creation, face curving, hole closing & STEP export right away.
 */
export function createDemoGuide(kind: 'bracket' | 'domed' = 'bracket'): GuideAsset {
  if (kind === 'domed') {
    // Stepped block with a smooth domed top surface
    const W = 50;
    const D = 36;
    const H = 22;
    const domeH = 8;
    const seg = 16;

    const positions: number[] = [];
    const pushTri = (a: Vec3, b: Vec3, c: Vec3) => {
      positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const pushQuad = (a: Vec3, b: Vec3, c: Vec3, d: Vec3) => {
      pushTri(a, b, c);
      pushTri(a, c, d);
    };

    const p = (u: number, v: number): Vec3 => {
      const x = (u - 0.5) * W;
      const y = (v - 0.5) * D;
      const z = H + domeH * Math.sin(u * Math.PI) * Math.sin(v * Math.PI);
      return [x, y, z];
    };

    // Domed top
    for (let iu = 0; iu < seg; iu++) {
      for (let iv = 0; iv < seg; iv++) {
        pushQuad(
          p(iu / seg, iv / seg),
          p((iu + 1) / seg, iv / seg),
          p((iu + 1) / seg, (iv + 1) / seg),
          p(iu / seg, (iv + 1) / seg)
        );
      }
    }

    const b00: Vec3 = [-W / 2, -D / 2, 0];
    const b10: Vec3 = [W / 2, -D / 2, 0];
    const b11: Vec3 = [W / 2, D / 2, 0];
    const b01: Vec3 = [-W / 2, D / 2, 0];
    const t00: Vec3 = [-W / 2, -D / 2, H];
    const t10: Vec3 = [W / 2, -D / 2, H];
    const t11: Vec3 = [W / 2, D / 2, H];
    const t01: Vec3 = [-W / 2, D / 2, H];

    pushQuad(b00, b01, b11, b10); // bottom
    pushQuad(b00, b10, t10, t00); // front
    pushQuad(b10, b11, t11, t10); // right
    pushQuad(b11, b01, t01, t11); // back
    pushQuad(b01, b00, t00, t01); // left

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const corners: Vec3[] = [b00, b10, b11, b01, t00, t10, t11, t01, [0, 0, H + domeH]];
    return finalizeGuideAsset('Demo — Bloque con Domo (50×36×30 mm)', 'DEMO', geometry, corners);
  }

  // Default: Mechanical arched/chamfered block
  const W = 60;
  const D = 36;
  const H = 24;
  const archH = 9;
  const seg = 16;

  const positions: number[] = [];
  const pushTri = (a: Vec3, b: Vec3, c: Vec3) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };
  const pushQuad = (a: Vec3, b: Vec3, c: Vec3, d: Vec3) => {
    pushTri(a, b, c);
    pushTri(a, c, d);
  };

  const b0: Vec3 = [-W / 2, -D / 2, 0];
  const b1: Vec3 = [W / 2, -D / 2, 0];
  const b2: Vec3 = [W / 2, D / 2, 0];
  const b3: Vec3 = [-W / 2, D / 2, 0];

  const t0: Vec3 = [-W / 2, -D / 2, H];
  const t1: Vec3 = [W / 2, -D / 2, H];
  const t2: Vec3 = [W / 2, D / 2, H];
  const t3: Vec3 = [-W / 2, D / 2, H];

  // Bottom + Left + Right
  pushQuad(b0, b3, b2, b1);
  pushQuad(b3, b0, t0, t3);
  pushQuad(b1, b2, t2, t1);

  // Arched top & arched front/back walls along X (u in [0, 1])
  const archZ = (u: number) => H + 4 * archH * u * (1 - u);
  for (let i = 0; i < seg; i++) {
    const u0 = i / seg;
    const u1 = (i + 1) / seg;
    const x0 = (u0 - 0.5) * W;
    const x1 = (u1 - 0.5) * W;
    const z0 = archZ(u0);
    const z1 = archZ(u1);

    // Top curved strip
    pushQuad([x0, -D / 2, z0], [x1, -D / 2, z1], [x1, D / 2, z1], [x0, D / 2, z0]);
    // Front wall strip
    pushQuad([x0, -D / 2, 0], [x1, -D / 2, 0], [x1, -D / 2, z1], [x0, -D / 2, z0]);
    // Back wall strip
    pushQuad([x1, D / 2, 0], [x0, D / 2, 0], [x0, D / 2, z0], [x1, D / 2, z1]);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const keyCorners: Vec3[] = [b0, b1, b2, b3, t0, t1, t2, t3, [0, -D / 2, H + archH], [0, D / 2, H + archH]];
  return finalizeGuideAsset('Demo — Pieza Arqueada (60×36×33 mm)', 'DEMO', geometry, keyCorners);
}
