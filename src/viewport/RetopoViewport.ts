import * as THREE from 'three';
import {
  buildOrthonormalBasis,
  computeNewellNormal,
  evalBezierPatch3x3,
  evalQuadBezier,
  orderVerticesFromEdges,
  vAdd,
  vDot,
  vLen,
  vMid,
  vNorm,
  vScale,
  vSub,
} from '../cad/math.ts';
import { CadModel, makeEdgeKey } from '../cad/model.ts';
import type { ToolMode, Vec3 } from '../cad/types.ts';
import {
  traceFeatureEdgeMidpoint,
  type GuideAsset,
  type GuideEdgeChain,
} from '../guide/guideLoader.ts';
import { BlenderCameraController } from './BlenderCameraController.ts';
import { NavigationGizmo } from './NavigationGizmo.ts';

export interface SnapResult {
  kind: 'cad-vertex' | 'guide-corner' | 'guide-vertex' | 'guide-surface' | 'plane';
  pos: Vec3;
  normal?: Vec3;
  cadVertexId?: number;
  screenX: number;
  screenY: number;
}

export interface VisualSettings {
  gridVisible: boolean;
  guideVisible: boolean;
  guideOpacity: number; // 0..1
  guideWireVisible: boolean;
  guidePointsVisible: boolean;
  cadVisible: boolean;
  cadOpacity: number; // 0..1
  highlightOpenEdges: boolean;
  vertexColor: string;
  vertexSize: number; // px (6..26)
  snapGuideVertices: boolean;
  prioritizeCornerSnap: boolean; // Prioritize 3+ edge CAD corners on guide
  snapGuideSurface: boolean;
  snapRadiusPx: number;
  autoCloseQuad: boolean; // In 'face' mode, auto-create CAD face on 4th vertex click
  followGuideCurves: boolean; // Auto-curve new 2-vertex edges & face edges to hug the guide
}

export interface ViewportCallbacks {
  onStateChange: () => void;
  onHoverSnap: (snap: SnapResult | null) => void;
  onStatusToast: (msg: string) => void;
  onCameraChange: (projectionLabel: string) => void;
}

interface HandleMeta {
  kind: 'center' | 'edge';
  faceId: number;
  edgeKey?: string;
  vA?: number;
  vB?: number;
  normal: Vec3;
  basePos: Vec3;
}

function createCircleTexture(fillColor = '#ffffff', ringColor = '#0b0e14'): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size * 0.44, 0, Math.PI * 2);
  ctx.fillStyle = ringColor;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size * 0.34, 0, Math.PI * 2);
  ctx.fillStyle = fillColor;
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function distSqPointToSegment2D(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-8) return (px - x1) ** 2 + (py - y1) ** 2;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return (px - cx) ** 2 + (py - cy) ** 2;
}

/** Sample point at normalized arc-length fraction t in [0,1] along a polyline */
function samplePolylineAt(pts: Vec3[], frac: number): Vec3 {
  if (pts.length === 0) return [0, 0, 0];
  if (pts.length === 1) return [...pts[0]];
  let total = 0;
  const lens: number[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const l = vLen(vSub(pts[i + 1], pts[i]));
    lens.push(l);
    total += l;
  }
  if (total < 1e-8) return [...pts[0]];
  const target = Math.max(0, Math.min(1, frac)) * total;
  let acc = 0;
  for (let i = 0; i < lens.length; i++) {
    if (acc + lens[i] >= target && lens[i] > 1e-8) {
      const u = (target - acc) / lens[i];
      const a = pts[i];
      const b = pts[i + 1];
      return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
    }
    acc += lens[i];
  }
  return [...pts[pts.length - 1]];
}

export class RetopoViewport {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  cameraCtrl: BlenderCameraController;
  navGizmo: NavigationGizmo;
  model: CadModel;

  toolMode: ToolMode = 'vertex';
  settings: VisualSettings = {
    gridVisible: true,
    guideVisible: true,
    guideOpacity: 0.48,
    guideWireVisible: true,
    guidePointsVisible: false,
    cadVisible: true,
    cadOpacity: 0.78,
    highlightOpenEdges: true,
    vertexColor: '#22d3ee',
    vertexSize: 13,
    snapGuideVertices: true,
    prioritizeCornerSnap: true,
    snapGuideSurface: true,
    snapRadiusPx: 18,
    autoCloseQuad: true,
    followGuideCurves: true,
  };

  selectedVertexIds: number[] = [];
  selectedFaceId: number | null = null;
  /** Vertices picked sequentially in 'face' mode to build a new CAD edge or face */
  faceDraftVertexIds: number[] = [];

  /** Trace Guide mode ('guide-edge') state */
  selectedCadEdgeKey: string | null = null;
  hoveredCadEdgeKey: string | null = null;
  selectedGuideChainIds: number[] = [];
  hoveredGuideChainId: number | null = null;

  hoveredCadVertexId: number | null = null;
  hoveredFaceId: number | null = null;
  lastSnap: SnapResult | null = null;

  /** Blender-style Grab (G) mode for moving a selected CAD vertex with magnet */
  grabbingVertexId: number | null = null;
  private grabOriginalPos: Vec3 | null = null;

  /** Track timestamp + id of brand-new vertex created on pointerdown so fast accidental double-click in empty space doesn't immediately nuke a brand-new point */
  private lastCreatedVertexInfo: { id: number; time: number } | null = null;

  /** Interactive 3D handle dragging for curving a selected CAD face */
  private draggingHandle: {
    meta: HandleMeta;
    dragPlane: THREE.Plane;
    startPoint: THREE.Vector3;
    startOffset: Vec3;
  } | null = null;

  private container: HTMLElement;
  private callbacks: ViewportCallbacks;
  private guideAsset: GuideAsset | null = null;

  // --- Scene Groups (STRICT separation: guideGroup is NEVER editable!) ---
  private gridGroup = new THREE.Group();
  private guideGroup = new THREE.Group();
  private guideMesh: THREE.Mesh | null = null;
  private guideWire: THREE.LineSegments | null = null;
  private guidePointsObj: THREE.Points | null = null;
  private guideCornerPointsObj: THREE.Points | null = null;
  private guideChainOverlayGroup = new THREE.Group();

  private cadFacesGroup = new THREE.Group();
  private cadEdgesGroup = new THREE.Group();
  private cadVerticesGroup = new THREE.Group();
  private draftGroup = new THREE.Group();
  private curveHandlesGroup = new THREE.Group();

  private vertexCircleTex: THREE.CanvasTexture;
  private guideDotTex: THREE.CanvasTexture;
  private guideCornerTex: THREE.CanvasTexture;
  private raycaster = new THREE.Raycaster();
  private rafId = 0;
  private needsRender = true;

  private snapOverlay: HTMLDivElement;

  constructor(container: HTMLElement, model: CadModel, callbacks: ViewportCallbacks) {
    this.container = container;
    this.model = model;
    this.callbacks = callbacks;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x131720, 1);
    this.renderer.sortObjects = true;
    container.appendChild(this.renderer.domElement);

    this.snapOverlay = document.createElement('div');
    this.snapOverlay.className = 'snap-reticle';
    this.snapOverlay.style.display = 'none';
    container.appendChild(this.snapOverlay);

    this.scene = new THREE.Scene();
    this.cameraCtrl = new BlenderCameraController(this.renderer.domElement, () => {
      this.needsRender = true;
      this.navGizmo?.render();
      this.navGizmo?.syncOrthoIcon();
      if (this.cameraCtrl) {
        this.callbacks.onCameraChange(this.cameraCtrl.projectionLabel);
      }
    });

    this.navGizmo = new NavigationGizmo(
      container,
      this.cameraCtrl,
      () => this.frameScene(),
      () => this.toggleGrid(),
      () => {
        this.callbacks.onCameraChange(this.cameraCtrl.projectionLabel);
        this.callbacks.onStateChange();
      }
    );

    this.vertexCircleTex = createCircleTexture('#ffffff', '#0b0e14');
    this.guideDotTex = createCircleTexture('#fde047', '#1e293b');
    this.guideCornerTex = createCircleTexture('#f59e0b', '#0f172a');

    this.setupLightingAndGrid();

    this.scene.add(this.guideGroup);
    this.scene.add(this.guideChainOverlayGroup);
    this.scene.add(this.cadFacesGroup);
    this.scene.add(this.cadEdgesGroup);
    this.scene.add(this.cadVerticesGroup);
    this.scene.add(this.draftGroup);
    this.scene.add(this.curveHandlesGroup);

    this.bindEvents();
    this.handleResize();
    this.updateCursor();
    this.startLoop();
  }

  private setupLightingAndGrid(): void {
    const hemi = new THREE.HemisphereLight(0xeef6ff, 0x263142, 0.95);
    hemi.position.set(0, 0, 200);
    this.scene.add(hemi);

    const dir1 = new THREE.DirectionalLight(0xffffff, 1.05);
    dir1.position.set(120, -140, 220);
    this.scene.add(dir1);

    const dir2 = new THREE.DirectionalLight(0x93c5fd, 0.45);
    dir2.position.set(-160, 130, -90);
    this.scene.add(dir2);

    const grid = new THREE.GridHelper(240, 24, 0x334155, 0x1e2533);
    grid.rotation.x = Math.PI / 2;
    grid.position.z = -0.02;
    this.gridGroup.add(grid);

    const makeAxis = (to: [number, number, number], color: number) => {
      const g = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(...to),
      ]);
      const m = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.55 });
      return new THREE.Line(g, m);
    };
    this.gridGroup.add(makeAxis([120, 0, 0], 0xef4444));
    this.gridGroup.add(makeAxis([0, 120, 0], 0x22c55e));
    this.gridGroup.add(makeAxis([0, 0, 45], 0x3b82f6));
    this.gridGroup.visible = this.settings.gridVisible;
    this.scene.add(this.gridGroup);
  }

  setGridVisible(visible: boolean): void {
    this.settings.gridVisible = visible;
    this.gridGroup.visible = visible;
    this.navGizmo.setGridActive(visible);
    this.needsRender = true;
    this.callbacks.onStateChange();
  }

  toggleGrid(): boolean {
    const next = !this.settings.gridVisible;
    this.setGridVisible(next);
    return next;
  }

  getGuideAsset(): GuideAsset | null {
    return this.guideAsset;
  }

  setGuideAsset(asset: GuideAsset): void {
    this.clearGuideMeshes();
    this.guideAsset = asset;
    this.selectedGuideChainIds = [];
    this.hoveredGuideChainId = null;

    const guideMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      roughness: 0.55,
      metalness: 0.12,
      transparent: true,
      opacity: this.settings.guideOpacity,
      depthWrite: this.settings.guideOpacity >= 0.98,
      side: THREE.DoubleSide,
    });
    this.guideMesh = new THREE.Mesh(asset.geometry, guideMat);
    this.guideMesh.renderOrder = 1;
    this.guideGroup.add(this.guideMesh);

    const wireMat = new THREE.LineBasicMaterial({
      color: 0xcbd5e1,
      transparent: true,
      opacity: Math.min(0.65, this.settings.guideOpacity + 0.15),
    });
    this.guideWire = new THREE.LineSegments(asset.edgesGeometry, wireMat);
    this.guideWire.visible = this.settings.guideWireVisible;
    this.guideWire.renderOrder = 2;
    this.guideGroup.add(this.guideWire);

    const ptsGeo = new THREE.BufferGeometry();
    ptsGeo.setAttribute('position', new THREE.BufferAttribute(asset.snapVertices, 3));
    const ptsMat = new THREE.PointsMaterial({
      color: 0xfde047,
      map: this.guideDotTex,
      size: 6.5,
      sizeAttenuation: false,
      transparent: true,
      opacity: 0.72,
      alphaTest: 0.15,
    });
    this.guidePointsObj = new THREE.Points(ptsGeo, ptsMat);
    this.guidePointsObj.visible = this.settings.guidePointsVisible;
    this.guidePointsObj.renderOrder = 3;
    this.guideGroup.add(this.guidePointsObj);

    if (asset.cornerVertices.length > 0) {
      const cGeo = new THREE.BufferGeometry();
      cGeo.setAttribute('position', new THREE.BufferAttribute(asset.cornerVertices, 3));
      const cMat = new THREE.PointsMaterial({
        color: 0xf59e0b,
        map: this.guideCornerTex,
        size: 11,
        sizeAttenuation: false,
        transparent: true,
        opacity: 0.95,
        alphaTest: 0.15,
        depthTest: false,
      });
      this.guideCornerPointsObj = new THREE.Points(cGeo, cMat);
      this.guideCornerPointsObj.visible = this.settings.guidePointsVisible;
      this.guideCornerPointsObj.renderOrder = 4;
      this.guideGroup.add(this.guideCornerPointsObj);
    }

    this.applyVisualSettings();
    this.rebuildGuideChainOverlay();
    this.cameraCtrl.frameBox(asset.boundingBox, false);
    this.navGizmo.render();
    this.needsRender = true;
  }

  private clearGuideMeshes(): void {
    while (this.guideGroup.children.length > 0) {
      const child = this.guideGroup.children[0];
      this.guideGroup.remove(child);
      if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments || child instanceof THREE.Points) {
        child.geometry.dispose();
        if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
        else child.material.dispose();
      }
    }
    this.guideMesh = null;
    this.guideWire = null;
    this.guidePointsObj = null;
    this.guideCornerPointsObj = null;
  }

  applyVisualSettings(): void {
    this.gridGroup.visible = this.settings.gridVisible;
    this.navGizmo.setGridActive(this.settings.gridVisible);

    this.guideGroup.visible = this.settings.guideVisible;
    if (this.guideMesh) {
      const mat = this.guideMesh.material as THREE.MeshStandardMaterial;
      mat.opacity = this.settings.guideOpacity;
      mat.transparent = this.settings.guideOpacity < 0.99;
      mat.depthWrite = this.settings.guideOpacity >= 0.98;
      mat.needsUpdate = true;
    }
    if (this.guideWire) {
      this.guideWire.visible = this.settings.guideWireVisible;
      const mat = this.guideWire.material as THREE.LineBasicMaterial;
      mat.opacity = Math.min(0.75, this.settings.guideOpacity * 0.9 + 0.12);
    }
    if (this.guidePointsObj) {
      this.guidePointsObj.visible = this.settings.guidePointsVisible;
    }
    if (this.guideCornerPointsObj) {
      this.guideCornerPointsObj.visible = this.settings.guidePointsVisible;
    }

    this.cadFacesGroup.visible = this.settings.cadVisible;
    for (const child of this.cadFacesGroup.children) {
      if (child instanceof THREE.Mesh) {
        const mat = child.material as THREE.MeshStandardMaterial;
        mat.opacity = this.settings.cadOpacity;
        mat.transparent = this.settings.cadOpacity < 0.99;
        mat.depthWrite = this.settings.cadOpacity >= 0.98;
        mat.needsUpdate = true;
      }
    }

    this.rebuildCadVerticesVisual();
    this.rebuildCadEdgesVisual();
    this.needsRender = true;
  }

  setToolMode(mode: ToolMode): void {
    this.cancelGrab();
    this.toolMode = mode;
    if (mode !== 'face') {
      this.faceDraftVertexIds = [];
    }
    if (mode !== 'guide-edge') {
      this.selectedGuideChainIds = [];
      this.hoveredGuideChainId = null;
      this.selectedCadEdgeKey = null;
      this.hoveredCadEdgeKey = null;
    }
    if (mode === 'vertex' || mode === 'face' || mode === 'guide-edge') {
      this.selectedFaceId = null;
    }
    this.updateSnapReticle(null);
    this.rebuildCadVisuals();
    this.rebuildGuideChainOverlay();
    this.updateCursor();
    this.callbacks.onStateChange();
    this.needsRender = true;
  }

  private updateCursor(): void {
    if (this.grabbingVertexId !== null) {
      this.renderer.domElement.style.cursor = 'move';
    } else if (this.toolMode === 'vertex') {
      this.renderer.domElement.style.cursor = 'crosshair';
    } else if (this.toolMode === 'face' || this.toolMode === 'guide-edge') {
      this.renderer.domElement.style.cursor = 'pointer';
    } else if (this.toolMode === 'curve') {
      this.renderer.domElement.style.cursor = 'grab';
    } else {
      this.renderer.domElement.style.cursor = 'default';
    }
  }

  frameScene(): void {
    const box = new THREE.Box3();
    if (this.selectedVertexIds.length > 0) {
      for (const id of this.selectedVertexIds) {
        const v = this.model.vertices.get(id);
        if (v) box.expandByPoint(new THREE.Vector3(...v.pos));
      }
    } else if (this.selectedFaceId !== null) {
      const f = this.model.faces.get(this.selectedFaceId);
      if (f) {
        for (const id of f.vertexIds) {
          const v = this.model.vertices.get(id);
          if (v) box.expandByPoint(new THREE.Vector3(...v.pos));
        }
      }
    }
    if (box.isEmpty() && this.guideAsset) {
      box.copy(this.guideAsset.boundingBox);
    }
    if (box.isEmpty()) {
      for (const v of this.model.vertices.values()) {
        box.expandByPoint(new THREE.Vector3(...v.pos));
      }
    }
    if (!box.isEmpty()) {
      this.cameraCtrl.frameBox(box, true);
    }
  }

  rebuildCadVisuals(): void {
    this.selectedVertexIds = this.selectedVertexIds.filter((id) => this.model.vertices.has(id));
    this.faceDraftVertexIds = this.faceDraftVertexIds.filter((id) => this.model.vertices.has(id));
    if (this.selectedFaceId !== null && !this.model.faces.has(this.selectedFaceId)) {
      this.selectedFaceId = null;
    }
    if (this.selectedCadEdgeKey !== null && !this.model.edges.has(this.selectedCadEdgeKey)) {
      this.selectedCadEdgeKey = null;
    }

    this.rebuildCadFacesVisual();
    this.rebuildCadEdgesVisual();
    this.rebuildCadVerticesVisual();
    this.rebuildDraftVisual();
    this.rebuildCurveHandles();
    this.needsRender = true;
  }

  private clearGroup(group: THREE.Group): void {
    while (group.children.length > 0) {
      const c = group.children[0];
      group.remove(c);
      if (c instanceof THREE.Mesh || c instanceof THREE.Line || c instanceof THREE.LineSegments || c instanceof THREE.Points) {
        c.geometry.dispose();
        if (Array.isArray(c.material)) c.material.forEach((m) => m.dispose());
        else c.material.dispose();
      }
    }
  }

  private rebuildGuideChainOverlay(): void {
    this.clearGroup(this.guideChainOverlayGroup);
    if (!this.guideAsset || this.toolMode !== 'guide-edge') return;

    const selectedSet = new Set(this.selectedGuideChainIds);
    const drawChain = (chain: GuideEdgeChain, color: number, renderOrder: number) => {
      const pts = chain.points.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const mat = new THREE.LineBasicMaterial({ color, depthTest: false });
      const line = new THREE.Line(geo, mat);
      line.renderOrder = renderOrder;
      this.guideChainOverlayGroup.add(line);
    };

    for (const chain of this.guideAsset.edgeChains) {
      if (selectedSet.has(chain.id)) {
        drawChain(chain, 0xfacc15, 29); // Bright gold selected guide chain
      } else if (chain.id === this.hoveredGuideChainId) {
        drawChain(chain, 0xe879f9, 30); // Bright magenta hovered guide chain
      }
    }
    this.needsRender = true;
  }

  private rebuildCadFacesVisual(): void {
    this.clearGroup(this.cadFacesGroup);
    this.cadFacesGroup.visible = this.settings.cadVisible;

    for (const face of this.model.faces.values()) {
      const tess = this.model.tessellateFace(face, 14);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(tess.positions, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(tess.normals, 3));
      geo.setIndex(new THREE.BufferAttribute(tess.indices, 1));

      const isSelected = face.id === this.selectedFaceId;
      const isHovered = face.id === this.hoveredFaceId;
      const isCurved = !this.model.isFaceStrictlyPlanar(face);

      let color = isCurved ? 0x0ea5e9 : 0x3b82f6;
      if (isHovered) color = 0x60a5fa;
      if (isSelected) color = 0x38bdf8;

      const mat = new THREE.MeshStandardMaterial({
        color,
        emissive: isSelected ? 0x0c4a6e : isHovered ? 0x172554 : 0x000000,
        emissiveIntensity: isSelected ? 0.55 : 0.25,
        roughness: 0.35,
        metalness: 0.15,
        transparent: this.settings.cadOpacity < 0.99,
        opacity: this.settings.cadOpacity,
        depthWrite: this.settings.cadOpacity >= 0.98,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -1.5,
        polygonOffsetUnits: -1.5,
      });

      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData = { faceId: face.id };
      mesh.renderOrder = 10;
      this.cadFacesGroup.add(mesh);

      if (isSelected && isCurved) {
        const grid = this.model.getFaceBezierGrid(face);
        if (grid) {
          const isoPts: number[] = [];
          const steps = 16;
          for (const fixed of [0.25, 0.5, 0.75]) {
            for (let s = 0; s < steps; s++) {
              const p1 = evalBezierPatch3x3(grid, s / steps, fixed);
              const p2 = evalBezierPatch3x3(grid, (s + 1) / steps, fixed);
              isoPts.push(...p1, ...p2);
              const q1 = evalBezierPatch3x3(grid, fixed, s / steps);
              const q2 = evalBezierPatch3x3(grid, fixed, (s + 1) / steps);
              isoPts.push(...q1, ...q2);
            }
          }
          const isoGeo = new THREE.BufferGeometry();
          isoGeo.setAttribute('position', new THREE.Float32BufferAttribute(isoPts, 3));
          const isoMat = new THREE.LineBasicMaterial({
            color: 0xe0f2fe,
            transparent: true,
            opacity: 0.55,
          });
          const isoLines = new THREE.LineSegments(isoGeo, isoMat);
          isoLines.renderOrder = 12;
          this.cadFacesGroup.add(isoLines);
        }
      }
    }
  }

  private rebuildCadEdgesVisual(): void {
    this.clearGroup(this.cadEdgesGroup);

    const edgeUseCount = new Map<string, number>();
    for (const face of this.model.faces.values()) {
      const ids = face.vertexIds;
      for (let i = 0; i < ids.length; i++) {
        const k = makeEdgeKey(ids[i], ids[(i + 1) % ids.length]);
        edgeUseCount.set(k, (edgeUseCount.get(k) ?? 0) + 1);
      }
    }

    const normalPts: number[] = [];
    const openPts: number[] = [];
    const standaloneStraightPts: number[] = [];
    const standaloneCurvedPts: number[] = [];
    const selectedFacePts: number[] = [];
    const activeEdgePts: number[] = [];

    const selectedFaceEdgeKeys = new Set<string>();
    if (this.selectedFaceId !== null) {
      const sf = this.model.faces.get(this.selectedFaceId);
      if (sf) {
        for (let i = 0; i < sf.vertexIds.length; i++) {
          selectedFaceEdgeKeys.add(
            makeEdgeKey(sf.vertexIds[i], sf.vertexIds[(i + 1) % sf.vertexIds.length])
          );
        }
      }
    }

    for (const edge of this.model.edges.values()) {
      const samples = this.model.sampleEdge(edge.vA, edge.vB, 20);
      const useCount = edgeUseCount.get(edge.key) ?? 0;
      const isSelectedEdge = selectedFaceEdgeKeys.has(edge.key);
      const isActiveCadEdge =
        edge.key === this.selectedCadEdgeKey || edge.key === this.hoveredCadEdgeKey;
      const isCurved = this.model.isEdgeCurved(edge.vA, edge.vB);

      let targetArr: number[];
      if (isActiveCadEdge) {
        targetArr = activeEdgePts;
      } else if (isSelectedEdge) {
        targetArr = selectedFacePts;
      } else if (useCount === 0) {
        targetArr = isCurved ? standaloneCurvedPts : standaloneStraightPts;
      } else if (useCount === 1 && this.settings.highlightOpenEdges) {
        targetArr = openPts;
      } else {
        targetArr = normalPts;
      }

      for (let i = 0; i < samples.length - 1; i++) {
        targetArr.push(...samples[i], ...samples[i + 1]);
      }
    }

    const pushSegs = (arr: number[], color: number, renderOrder: number, depthTest = true) => {
      if (arr.length === 0) return;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      const mat = new THREE.LineBasicMaterial({ color, depthTest });
      const lines = new THREE.LineSegments(geo, mat);
      lines.renderOrder = renderOrder;
      this.cadEdgesGroup.add(lines);
    };

    pushSegs(normalPts, 0x0f172a, 15, true);
    pushSegs(openPts, 0xf97316, 16, true);
    pushSegs(standaloneStraightPts, 0x38bdf8, 17, false);
    pushSegs(standaloneCurvedPts, 0x4ade80, 18, false);
    pushSegs(selectedFacePts, 0xfef08a, 19, false);
    pushSegs(activeEdgePts, 0xf43f5e, 22, false); // Active CAD edge selected/hovered to bind to guide
  }

  private rebuildCadVerticesVisual(): void {
    this.clearGroup(this.cadVerticesGroup);

    const selectedSet = new Set(this.selectedVertexIds);
    const draftSet = new Set(this.faceDraftVertexIds);
    const firstDraftId = this.faceDraftVertexIds.length >= 3 ? this.faceDraftVertexIds[0] : -1;

    const normalPos: number[] = [];
    const selectedPos: number[] = [];
    const firstDraftPos: number[] = [];
    const hoverPos: number[] = [];

    for (const v of this.model.vertices.values()) {
      if (v.id === firstDraftId) {
        firstDraftPos.push(v.pos[0], v.pos[1], v.pos[2]);
      } else if (selectedSet.has(v.id) || draftSet.has(v.id)) {
        selectedPos.push(v.pos[0], v.pos[1], v.pos[2]);
      } else if (v.id === this.hoveredCadVertexId) {
        hoverPos.push(v.pos[0], v.pos[1], v.pos[2]);
      } else {
        normalPos.push(v.pos[0], v.pos[1], v.pos[2]);
      }
    }

    const addLayer = (arr: number[], color: string | number, sizePx: number, order: number) => {
      if (arr.length === 0) return;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      const mat = new THREE.PointsMaterial({
        color,
        map: this.vertexCircleTex,
        size: sizePx,
        sizeAttenuation: false,
        transparent: true,
        alphaTest: 0.15,
        depthTest: false,
      });
      const pts = new THREE.Points(geo, mat);
      pts.renderOrder = order;
      this.cadVerticesGroup.add(pts);
    };

    addLayer(normalPos, this.settings.vertexColor, this.settings.vertexSize, 25);
    addLayer(hoverPos, '#ffffff', this.settings.vertexSize + 5, 26);
    addLayer(selectedPos, '#fb923c', this.settings.vertexSize + 5, 27);
    addLayer(firstDraftPos, '#4ade80', this.settings.vertexSize + 7, 28);
  }

  private rebuildDraftVisual(): void {
    this.clearGroup(this.draftGroup);
    const ids = this.toolMode === 'face' ? this.faceDraftVertexIds : this.selectedVertexIds;
    if (ids.length === 0) return;

    const pts: THREE.Vector3[] = [];
    for (const id of ids) {
      const v = this.model.vertices.get(id);
      if (v) pts.push(new THREE.Vector3(...v.pos));
    }

    if (this.toolMode === 'face' && this.hoveredCadVertexId !== null) {
      const hv = this.model.vertices.get(this.hoveredCadVertexId);
      if (hv && pts.length > 0) {
        pts.push(new THREE.Vector3(...hv.pos));
      }
    }

    if (pts.length < 2) return;
    if (pts.length >= 3 && this.toolMode === 'select') {
      pts.push(pts[0].clone());
    }

    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineBasicMaterial({
      color: 0xfb923c,
      depthTest: false,
      transparent: true,
      opacity: 0.95,
    });
    const line = new THREE.Line(geo, mat);
    line.renderOrder = 24;
    this.draftGroup.add(line);
  }

  private rebuildCurveHandles(): void {
    this.clearGroup(this.curveHandlesGroup);
    if (this.selectedFaceId === null) return;
    if (this.toolMode !== 'curve' && this.toolMode !== 'select') return;

    const face = this.model.faces.get(this.selectedFaceId);
    if (!face || face.vertexIds.length > 4) return;
    const grid = this.model.getFaceBezierGrid(face);
    if (!grid) return;

    const pts = face.vertexIds.map((id) => this.model.getVertexPos(id));
    const normal = computeNewellNormal(pts);
    const handleRadius = Math.max(0.7, this.cameraCtrl.distance * 0.014);

    const surfCenter = evalBezierPatch3x3(grid, 0.5, 0.5);
    const sphereGeo = new THREE.SphereGeometry(handleRadius, 18, 14);
    const centerMat = new THREE.MeshBasicMaterial({ color: 0xf43f5e, depthTest: false });
    const centerMesh = new THREE.Mesh(sphereGeo, centerMat);
    centerMesh.position.set(...surfCenter);
    centerMesh.renderOrder = 35;
    centerMesh.userData = {
      handleMeta: {
        kind: 'center',
        faceId: face.id,
        normal,
        basePos: surfCenter,
      } satisfies HandleMeta,
    };
    this.curveHandlesGroup.add(centerMesh);

    const stemGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(...surfCenter),
      new THREE.Vector3(...vAdd(surfCenter, vScale(normal, handleRadius * 4.5))),
    ]);
    const stemMat = new THREE.LineBasicMaterial({ color: 0xfda4af, depthTest: false });
    const stem = new THREE.Line(stemGeo, stemMat);
    stem.renderOrder = 34;
    this.curveHandlesGroup.add(stem);

    if (this.toolMode === 'curve') {
      const n = face.vertexIds.length;
      for (let i = 0; i < n; i++) {
        const vA = face.vertexIds[i];
        const vB = face.vertexIds[(i + 1) % n];
        const pA = this.model.getVertexPos(vA);
        const pB = this.model.getVertexPos(vB);
        const ctrl = this.model.getEdgeControlPoint(vA, vB);
        const onCurveMid = evalQuadBezier(pA, ctrl, pB, 0.5);

        const eGeo = new THREE.SphereGeometry(handleRadius * 0.78, 14, 10);
        const eMat = new THREE.MeshBasicMaterial({ color: 0xfacc15, depthTest: false });
        const eMesh = new THREE.Mesh(eGeo, eMat);
        eMesh.position.set(...onCurveMid);
        eMesh.renderOrder = 35;
        eMesh.userData = {
          handleMeta: {
            kind: 'edge',
            faceId: face.id,
            edgeKey: makeEdgeKey(vA, vB),
            vA,
            vB,
            normal,
            basePos: onCurveMid,
          } satisfies HandleMeta,
        };
        this.curveHandlesGroup.add(eMesh);
      }
    }
  }

  projectPointToGuide = (origin: Vec3, dir: Vec3): Vec3 | null => {
    if (!this.guideMesh) return null;
    const o = new THREE.Vector3(...origin);
    const d = new THREE.Vector3(...dir).normalize();

    let bestPt: THREE.Vector3 | null = null;
    let bestDist = Infinity;

    for (const sign of [1, -1]) {
      const rayDir = d.clone().multiplyScalar(sign);
      const rayOrigin = o.clone().addScaledVector(rayDir, -0.001);
      this.raycaster.set(rayOrigin, rayDir);
      const hits = this.raycaster.intersectObject(this.guideMesh, false);
      if (hits.length > 0) {
        const dist = hits[0].point.distanceTo(o);
        if (dist < bestDist) {
          bestDist = dist;
          bestPt = hits[0].point.clone();
        }
      }
    }
    return bestPt ? [bestPt.x, bestPt.y, bestPt.z] : null;
  };

  /**
   * Magnet / Snap engine (for placing or moving vertices):
   * 1) Own CAD vertices
   * 2) Guide Corner Vertices (3+ edges!) — HIGHEST guide priority!
   * 3) Other Guide vertices
   * 4) Guide surface fallback
   * 5) XY ground plane (Z=0)
   */
  private computeSnap(clientX: number, clientY: number, excludeCadVertexId?: number): SnapResult {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const width = rect.width;
    const height = rect.height;
    const cam = this.cameraCtrl.activeCamera;
    const radiusSq = this.settings.snapRadiusPx * this.settings.snapRadiusPx;
    const tmp = new THREE.Vector3();

    const ndc = new THREE.Vector2((sx / width) * 2 - 1, -(sy / height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, cam);
    let guideHit: THREE.Intersection | null = null;
    if (this.guideMesh && this.settings.guideVisible) {
      const hits = this.raycaster.intersectObject(this.guideMesh, false);
      if (hits.length > 0) guideHit = hits[0];
    }

    // 1) Own CAD vertices
    let bestCadId = -1;
    let bestCadScore = Infinity;
    let bestCadPos: Vec3 | null = null;
    let bestCadScreen: [number, number] = [sx, sy];

    for (const v of this.model.vertices.values()) {
      if (v.id === excludeCadVertexId) continue;
      tmp.set(v.pos[0], v.pos[1], v.pos[2]).project(cam);
      if (tmp.z < -1 || tmp.z > 1) continue;
      const px = (tmp.x * 0.5 + 0.5) * width;
      const py = (-tmp.y * 0.5 + 0.5) * height;
      const d2 = (px - sx) * (px - sx) + (py - sy) * (py - sy);
      if (d2 <= radiusSq) {
        const score = d2 + tmp.z * 5;
        if (score < bestCadScore) {
          bestCadScore = score;
          bestCadId = v.id;
          bestCadPos = v.pos;
          bestCadScreen = [px, py];
        }
      }
    }

    if (bestCadPos && bestCadId !== -1) {
      return {
        kind: 'cad-vertex',
        pos: bestCadPos,
        cadVertexId: bestCadId,
        screenX: bestCadScreen[0],
        screenY: bestCadScreen[1],
      };
    }

    // Helper to scan a Float32Array of guide points within radiusSq (respecting front-surface occlusion)
    const findBestGuidePoint = (
      arr: Float32Array,
      rSq: number
    ): { pos: Vec3; px: number; py: number } | null => {
      const camPos = cam.position;
      const hitDist = guideHit ? guideHit.distance : Infinity;
      const tolDepth = guideHit ? Math.max(2.5, this.cameraCtrl.distance * 0.03) : Infinity;

      let bestDistSq = Infinity;
      let bestGuideDepth = Infinity;
      let bestIdx = -1;
      let bestPx = sx;
      let bestPy = sy;

      for (let i = 0; i < arr.length; i += 3) {
        const vx = arr[i];
        const vy = arr[i + 1];
        const vz = arr[i + 2];
        tmp.set(vx, vy, vz).project(cam);
        if (tmp.z < -1 || tmp.z > 1) continue;
        const px = (tmp.x * 0.5 + 0.5) * width;
        const py = (-tmp.y * 0.5 + 0.5) * height;
        const d2 = (px - sx) * (px - sx) + (py - sy) * (py - sy);
        if (d2 > rSq) continue;

        const worldDist = Math.hypot(vx - camPos.x, vy - camPos.y, vz - camPos.z);
        if (guideHit && worldDist > hitDist + tolDepth) continue;

        if (d2 < bestDistSq - 9 || (Math.abs(d2 - bestDistSq) <= 9 && worldDist < bestGuideDepth)) {
          bestDistSq = d2;
          bestGuideDepth = worldDist;
          bestIdx = i;
          bestPx = px;
          bestPy = py;
        }
      }

      if (bestIdx === -1) return null;
      return {
        pos: [arr[bestIdx], arr[bestIdx + 1], arr[bestIdx + 2]],
        px: bestPx,
        py: bestPy,
      };
    };

    const guideNormal: Vec3 | undefined = guideHit?.face
      ? [guideHit.face.normal.x, guideHit.face.normal.y, guideHit.face.normal.z]
      : undefined;

    // 2) Guide Corner Vertices (3+ edges!) — STRONG PRIORITY with slightly wider magnet radius!
    if (
      this.guideAsset &&
      this.settings.guideVisible &&
      this.settings.snapGuideVertices &&
      this.settings.prioritizeCornerSnap &&
      this.guideAsset.cornerVertices.length > 0
    ) {
      const cornerRadiusSq = (this.settings.snapRadiusPx * 1.25) ** 2;
      const cornerHit = findBestGuidePoint(this.guideAsset.cornerVertices, cornerRadiusSq);
      if (cornerHit) {
        return {
          kind: 'guide-corner',
          pos: cornerHit.pos,
          normal: guideNormal,
          screenX: cornerHit.px,
          screenY: cornerHit.py,
        };
      }
    }

    // 3) Regular Guide Object vertices (MAGNET ONLY — NEVER SELECTABLE!)
    if (this.guideAsset && this.settings.guideVisible && this.settings.snapGuideVertices) {
      const gHit = findBestGuidePoint(this.guideAsset.snapVertices, radiusSq);
      if (gHit) {
        return {
          kind: 'guide-vertex',
          pos: gHit.pos,
          normal: guideNormal,
          screenX: gHit.px,
          screenY: gHit.py,
        };
      }
    }

    // 4) Guide surface fallback
    if (guideHit && this.settings.snapGuideSurface) {
      const p = guideHit.point;
      return {
        kind: 'guide-surface',
        pos: [p.x, p.y, p.z],
        normal: guideNormal,
        screenX: sx,
        screenY: sy,
      };
    }

    // 5) Ground XY plane fallback (Z = 0)
    const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    const hitPt = new THREE.Vector3();
    this.raycaster.ray.intersectPlane(plane, hitPt);
    return {
      kind: 'plane',
      pos: [hitPt.x, hitPt.y, hitPt.z],
      normal: [0, 0, 1],
      screenX: sx,
      screenY: sy,
    };
  }

  /** Picks ONLY editable CAD vertices (NEVER the guide). */
  private pickCadVertex(clientX: number, clientY: number): { id: number; screenX: number; screenY: number } | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const cam = this.cameraCtrl.activeCamera;
    const pickR = Math.max(16, this.settings.vertexSize * 1.15, this.settings.snapRadiusPx);
    const pickRSq = pickR * pickR;
    const tmp = new THREE.Vector3();

    let bestId: number | null = null;
    let bestScore = Infinity;
    let bestPx = sx;
    let bestPy = sy;

    for (const v of this.model.vertices.values()) {
      tmp.set(v.pos[0], v.pos[1], v.pos[2]).project(cam);
      if (tmp.z < -1 || tmp.z > 1) continue;
      const px = (tmp.x * 0.5 + 0.5) * rect.width;
      const py = (-tmp.y * 0.5 + 0.5) * rect.height;
      const d2 = (px - sx) * (px - sx) + (py - sy) * (py - sy);
      if (d2 <= pickRSq) {
        const score = d2 + tmp.z * 5;
        if (score < bestScore) {
          bestScore = score;
          bestId = v.id;
          bestPx = px;
          bestPy = py;
        }
      }
    }
    return bestId !== null ? { id: bestId, screenX: bestPx, screenY: bestPy } : null;
  }

  /** Picks ONLY editable CAD edges (straight or curved) in screen space. */
  private pickCadEdge(clientX: number, clientY: number): string | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const cam = this.cameraCtrl.activeCamera;
    const maxDistSq = 11 * 11;
    const p1 = new THREE.Vector3();
    const p2 = new THREE.Vector3();

    let bestKey: string | null = null;
    let bestScore = Infinity;

    for (const edge of this.model.edges.values()) {
      const samples = this.model.sampleEdge(edge.vA, edge.vB, 14);
      for (let i = 0; i < samples.length - 1; i++) {
        p1.set(samples[i][0], samples[i][1], samples[i][2]).project(cam);
        p2.set(samples[i + 1][0], samples[i + 1][1], samples[i + 1][2]).project(cam);
        if ((p1.z < -1 || p1.z > 1) && (p2.z < -1 || p2.z > 1)) continue;
        const x1 = (p1.x * 0.5 + 0.5) * rect.width;
        const y1 = (-p1.y * 0.5 + 0.5) * rect.height;
        const x2 = (p2.x * 0.5 + 0.5) * rect.width;
        const y2 = (-p2.y * 0.5 + 0.5) * rect.height;
        const d2 = distSqPointToSegment2D(sx, sy, x1, y1, x2, y2);
        if (d2 <= maxDistSq) {
          const score = d2 + ((p1.z + p2.z) * 0.5) * 4;
          if (score < bestScore) {
            bestScore = score;
            bestKey = edge.key;
          }
        }
      }
    }
    return bestKey;
  }

  /** Picks a GuideEdgeChain ONLY when in 'guide-edge' (Calcar Guía) mode! Read-only! */
  private pickGuideChain(clientX: number, clientY: number): number | null {
    if (!this.guideAsset || !this.settings.guideVisible) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const cam = this.cameraCtrl.activeCamera;
    const maxDistSq = 13 * 13;
    const p1 = new THREE.Vector3();
    const p2 = new THREE.Vector3();

    let bestChainId: number | null = null;
    let bestScore = Infinity;

    for (const chain of this.guideAsset.edgeChains) {
      const pts = chain.points;
      for (let i = 0; i < pts.length - 1; i++) {
        p1.set(pts[i][0], pts[i][1], pts[i][2]).project(cam);
        p2.set(pts[i + 1][0], pts[i + 1][1], pts[i + 1][2]).project(cam);
        if ((p1.z < -1 || p1.z > 1) && (p2.z < -1 || p2.z > 1)) continue;
        const x1 = (p1.x * 0.5 + 0.5) * rect.width;
        const y1 = (-p1.y * 0.5 + 0.5) * rect.height;
        const x2 = (p2.x * 0.5 + 0.5) * rect.width;
        const y2 = (-p2.y * 0.5 + 0.5) * rect.height;
        const d2 = distSqPointToSegment2D(sx, sy, x1, y1, x2, y2);
        if (d2 <= maxDistSq) {
          const depthBias = ((p1.z + p2.z) * 0.5) * 18;
          const score = d2 + depthBias;
          if (score < bestScore) {
            bestScore = score;
            bestChainId = chain.id;
          }
        }
      }
    }
    return bestChainId;
  }

  /** Picks ONLY editable CAD faces (NEVER the guide). */
  private pickCadFace(clientX: number, clientY: number): number | null {
    if (!this.settings.cadVisible) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(ndc, this.cameraCtrl.activeCamera);
    const faceMeshes = this.cadFacesGroup.children.filter(
      (c): c is THREE.Mesh => c instanceof THREE.Mesh && typeof c.userData.faceId === 'number'
    );
    const hits = this.raycaster.intersectObjects(faceMeshes, false);
    if (hits.length > 0) {
      return hits[0].object.userData.faceId as number;
    }
    return null;
  }

  private pickCurveHandle(clientX: number, clientY: number): HandleMeta | null {
    if (this.curveHandlesGroup.children.length === 0) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(ndc, this.cameraCtrl.activeCamera);
    const spheres = this.curveHandlesGroup.children.filter(
      (c): c is THREE.Mesh => c instanceof THREE.Mesh && !!c.userData.handleMeta
    );
    const hits = this.raycaster.intersectObjects(spheres, false);
    if (hits.length > 0) {
      return hits[0].object.userData.handleMeta as HandleMeta;
    }
    return null;
  }

  private updateSnapReticle(snap: SnapResult | null): void {
    if (!snap || this.cameraCtrl.isNavigating) {
      this.snapOverlay.style.display = 'none';
      return;
    }

    const show =
      this.toolMode === 'vertex' ||
      this.toolMode === 'face' ||
      this.grabbingVertexId !== null;
    if (!show) {
      this.snapOverlay.style.display = 'none';
      return;
    }

    this.snapOverlay.style.display = 'block';
    this.snapOverlay.style.left = `${snap.screenX}px`;
    this.snapOverlay.style.top = `${snap.screenY}px`;
    this.snapOverlay.dataset.kind = snap.kind;
  }

  startGrabSelectedVertex(): boolean {
    if (this.selectedVertexIds.length !== 1) return false;
    const id = this.selectedVertexIds[0];
    const v = this.model.vertices.get(id);
    if (!v) return false;
    this.grabbingVertexId = id;
    this.grabOriginalPos = [...v.pos];
    this.model.pushUndo();
    this.updateCursor();
    this.callbacks.onStatusToast('Moviendo vértice (clic para fijar, Esc/clic derecho para cancelar)');
    return true;
  }

  cancelGrab(): void {
    if (this.grabbingVertexId === null) return;
    if (this.grabOriginalPos) {
      this.model.moveVertex(this.grabbingVertexId, this.grabOriginalPos, false);
    }
    this.grabbingVertexId = null;
    this.grabOriginalPos = null;
    this.updateCursor();
    this.rebuildCadVisuals();
    this.callbacks.onStateChange();
  }

  /**
   * Fits an existing CAD edge to follow a specific GuideEdgeChain chosen by the user!
   */
  applyGuideChainToCadEdge(edgeKey: string, chainId: number): boolean {
    if (!this.guideAsset) return false;
    const edge = this.model.edges.get(edgeKey);
    const chain = this.guideAsset.edgeChains.find((c) => c.id === chainId);
    if (!edge || !chain) return false;

    const pA = this.model.getVertexPos(edge.vA);
    const pB = this.model.getVertexPos(edge.vB);
    const chord = vSub(pB, pA);
    const chordLen = vLen(chord);
    if (chordLen < 1e-5) return false;
    const chordMid = vMid(pA, pB);
    const chordDir = vNorm(chord);

    // Find the point along the chosen guide chain closest to the perpendicular bisector plane of (pA, pB)
    let bestPt: Vec3 = chain.midpoint;
    let bestMetric = Infinity;

    for (let i = 0; i < chain.points.length - 1; i++) {
      const a = chain.points[i];
      const b = chain.points[i + 1];
      const da = vDot(vSub(a, chordMid), chordDir);
      const db = vDot(vSub(b, chordMid), chordDir);

      // Exact plane intersection if segment straddles the bisector plane
      if ((da <= 0 && db >= 0) || (da >= 0 && db <= 0)) {
        const denom = db - da;
        const t = Math.abs(denom) > 1e-8 ? -da / denom : 0.5;
        const hit: Vec3 = [
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          a[2] + (b[2] - a[2]) * t,
        ];
        const dist = vLen(vSub(hit, chordMid));
        if (dist < bestMetric) {
          bestMetric = dist;
          bestPt = hit;
        }
      }
    }

    // If the chain doesn't cross the bisector plane directly, fall back to its exact midpoint
    const targetMid = bestMetric < chordLen * 1.2 ? bestPt : chain.midpoint;
    const delta = vSub(targetMid, chordMid);
    const newOffset: Vec3 = vLen(delta) <= 0.04 ? [0, 0, 0] : vScale(delta, 2);

    this.model.setEdgeMidOffset(edgeKey, newOffset, true);
    this.selectedCadEdgeKey = null;
    this.rebuildCadVisuals();
    this.rebuildGuideChainOverlay();
    this.callbacks.onStateChange();
    this.callbacks.onStatusToast('✓ Arista CAD ajustada siguiendo la arista elegida de la guía');
    return true;
  }

  /**
   * Creates CAD Edges (and a CAD Face when >= 3 corners are spanned!) directly from selected Guide Edge Chains!
   */
  createFromSelectedGuideChains(): boolean {
    if (!this.guideAsset || this.selectedGuideChainIds.length === 0) {
      this.callbacks.onStatusToast('Hacé clic en 1 o más aristas de la guía primero.');
      return false;
    }

    const chains = this.selectedGuideChainIds
      .map((id) => this.guideAsset!.edgeChains.find((c) => c.id === id))
      .filter((c): c is GuideEdgeChain => !!c);

    if (chains.length === 0) return false;

    this.model.pushUndo();
    const chainEdges: Array<[number, number]> = [];
    const fallbackCorners: number[] = [];
    const pushCorner = (id: number) => {
      if (!fallbackCorners.includes(id)) fallbackCorners.push(id);
    };

    for (const chain of chains) {
      if (chain.isClosed && chains.length === 1) {
        // Closed curve (e.g. circular rim) -> 4 clean vertices + 4 curved edges -> 1 NURBS CAD face!
        const cPts = [0, 0.25, 0.5, 0.75].map((f) => samplePolylineAt(chain.points, f));
        const mPts = [0.125, 0.375, 0.625, 0.875].map((f) => samplePolylineAt(chain.points, f));
        const vids = cPts.map((p) => this.model.addVertex(p, false).id);
        for (let i = 0; i < 4; i++) {
          const a = vids[i];
          const b = vids[(i + 1) % 4];
          const midChord = vMid(cPts[i], cPts[(i + 1) % 4]);
          const delta = vSub(mPts[i], midChord);
          const offset: Vec3 = vLen(delta) > 0.04 ? vScale(delta, 2) : [0, 0, 0];
          this.model.addEdge(a, b, offset, false);
          chainEdges.push([a, b]);
          pushCorner(a);
        }
      } else {
        const vA = this.model.addVertex(chain.start, false);
        const vB = this.model.addVertex(chain.end, false);
        const chordMid = vMid(vA.pos, vB.pos);
        const delta = vSub(chain.midpoint, chordMid);
        const offset: Vec3 = vLen(delta) > 0.04 ? vScale(delta, 2) : [0, 0, 0];
        this.model.addEdge(vA.id, vB.id, offset, false);
        chainEdges.push([vA.id, vB.id]);
        pushCorner(vA.id);
        pushCorner(vB.id);
      }
    }

    // Trace exact edge adjacency so 5+, 6+, 8+ vertex concave contours keep their true shape!
    const orderedCorners =
      chainEdges.length > 0
        ? orderVerticesFromEdges(chainEdges, (id) => this.model.getVertexPos(id))
        : fallbackCorners;

    const facesBefore = this.model.faces.size;
    let createdFaceId: number | null = null;
    if (orderedCorners.length >= 3) {
      const face = this.model.addFace(
        orderedCorners,
        undefined,
        false,
        this.settings.followGuideCurves ? this.computeGuideEdgeCurveOffset : undefined
      );
      if (face) createdFaceId = face.id;
    }
    const facesAdded = this.model.faces.size - facesBefore;

    const chainCount = chains.length;
    this.selectedGuideChainIds = [];
    this.rebuildCadVisuals();
    this.rebuildGuideChainOverlay();
    this.callbacks.onStateChange();

    if (createdFaceId !== null) {
      this.callbacks.onStatusToast(
        facesAdded > 1
          ? `✓ ${facesAdded} caras CAD limpias creadas desde ${chainCount} aristas guía (no-planar)`
          : `✓ Cara CAD #${createdFaceId} creada desde ${chainCount} arista(s) de la guía`
      );
    } else {
      this.callbacks.onStatusToast(`✓ Arista CAD creada calcando la guía`);
    }
    return true;
  }

  computeGuideEdgeCurveOffset = (vA: number, vB: number): Vec3 | null => {
    if (!this.settings.followGuideCurves || !this.guideAsset) return null;
    const pA = this.model.getVertexPos(vA);
    const pB = this.model.getVertexPos(vB);
    const diff = vSub(pB, pA);
    const chordLen = vLen(diff);
    if (chordLen < 1e-4) return null;
    const chordMid = vMid(pA, pB);

    const featMid = traceFeatureEdgeMidpoint(this.guideAsset.featureGraph, pA, pB);
    if (featMid) {
      const delta = vSub(featMid, chordMid);
      const dLen = vLen(delta);
      if (dLen <= 0.08) return [0, 0, 0];
      if (dLen < chordLen * 0.65) {
        return vScale(delta, 2);
      }
    }

    if (this.guideMesh) {
      const axis = vNorm(diff);
      const { uAxis, vAxis } = buildOrthonormalBasis(axis);
      let bestHit: Vec3 | null = null;
      let bestDist = chordLen * 0.55;

      for (let k = 0; k < 4; k++) {
        const angle = (k * Math.PI) / 4;
        const dir: Vec3 = vAdd(vScale(uAxis, Math.cos(angle)), vScale(vAxis, Math.sin(angle)));
        const hit = this.projectPointToGuide(chordMid, dir);
        if (hit) {
          const d = vLen(vSub(hit, chordMid));
          if (d < bestDist) {
            bestDist = d;
            bestHit = hit;
          }
        }
      }

      if (bestHit && bestDist > 0.08) {
        return vScale(vSub(bestHit, chordMid), 2);
      }
    }

    return null;
  };

  createFaceFromSelection(): boolean {
    if (this.toolMode === 'guide-edge') {
      return this.createFromSelectedGuideChains();
    }

    const ids = this.toolMode === 'face' ? this.faceDraftVertexIds : this.selectedVertexIds;

    // 2 VERTICES -> CREATE CAD EDGE (auto-curving along the guide!)
    if (ids.length === 2) {
      const [a, b] = ids;
      const curveOffset = this.computeGuideEdgeCurveOffset(a, b);
      const edge = this.model.addEdge(a, b, curveOffset ?? [0, 0, 0]);
      if (!edge) {
        this.callbacks.onStatusToast('No se pudo crear la arista.');
        return false;
      }
      const isCurved = this.model.isEdgeCurved(a, b);
      this.selectedVertexIds = [];
      this.faceDraftVertexIds = [];
      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
      this.callbacks.onStatusToast(
        isCurved
          ? '⌒ Arista CAD curva creada siguiendo la guía (NURBS)'
          : '— Arista CAD recta creada'
      );
      return true;
    }

    if (ids.length < 3) {
      this.callbacks.onStatusToast('Marcá 2 vértices para crear una Arista, o 3+ para crear una Cara.');
      return false;
    }

    const facesBefore = this.model.faces.size;
    const face = this.model.addFace(
      ids,
      undefined,
      true,
      this.settings.followGuideCurves ? this.computeGuideEdgeCurveOffset : undefined
    );
    if (!face) {
      this.callbacks.onStatusToast('No se pudo crear la cara (ya existe o vértices duplicados).');
      return false;
    }
    const facesAdded = this.model.faces.size - facesBefore;
    const isCurved = !this.model.isFaceStrictlyPlanar(face);
    this.selectedFaceId = this.toolMode === 'face' ? null : face.id;
    this.selectedVertexIds = [];
    this.faceDraftVertexIds = [];
    this.rebuildCadVisuals();
    this.callbacks.onStateChange();
    this.callbacks.onStatusToast(
      facesAdded > 1
        ? `✓ ${facesAdded} caras CAD limpias creadas (${ids.length} vértices no-planares divididos en Quads/Tris)`
        : isCurved
          ? `✓ Cara CAD curva #${face.id} creada siguiendo aristas curvas (NURBS)`
          : `✓ Cara CAD plana #${face.id} creada (${face.vertexIds.length} vértices)`
    );
    return true;
  }

  deleteSelection(): boolean {
    if (this.selectedCadEdgeKey !== null) {
      const key = this.selectedCadEdgeKey;
      this.model.removeEdge(key);
      this.selectedCadEdgeKey = null;
      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
      this.callbacks.onStatusToast('✕ Arista CAD eliminada');
      return true;
    }
    if (this.selectedFaceId !== null && this.selectedVertexIds.length === 0) {
      const id = this.selectedFaceId;
      this.model.removeFaces([id]);
      this.selectedFaceId = null;
      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
      this.callbacks.onStatusToast(`Cara CAD #${id} eliminada`);
      return true;
    }
    if (this.selectedVertexIds.length > 0) {
      const count = this.model.removeVertices(this.selectedVertexIds);
      this.selectedVertexIds = [];
      this.selectedFaceId = null;
      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
      this.callbacks.onStatusToast(`${count} vértice(s) eliminado(s)`);
      return true;
    }
    return false;
  }

  /**
   * Double-click deletes a CAD Vertex OR a CAD Edge (never touches the locked Guide!).
   */
  private onDoubleClick = (e: MouseEvent) => {
    if (e.button !== 0 || this.cameraCtrl.isNavigating || this.draggingHandle) return;

    // 1) Try deleting a CAD vertex under cursor
    const pickedV = this.pickCadVertex(e.clientX, e.clientY);
    if (pickedV) {
      // Avoid accidental deletion if click #1 JUST created this brand-new vertex milliseconds ago
      if (
        this.lastCreatedVertexInfo &&
        this.lastCreatedVertexInfo.id === pickedV.id &&
        performance.now() - this.lastCreatedVertexInfo.time < 320
      ) {
        return;
      }
      this.model.removeVertices([pickedV.id]);
      this.faceDraftVertexIds = this.faceDraftVertexIds.filter((id) => id !== pickedV.id);
      this.selectedVertexIds = this.selectedVertexIds.filter((id) => id !== pickedV.id);
      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
      this.callbacks.onStatusToast(`✕ Vértice CAD #${pickedV.id} borrado (doble clic · Ctrl+Z deshacer)`);
      return;
    }

    // 2) Try deleting a CAD edge under cursor
    const pickedEdge = this.pickCadEdge(e.clientX, e.clientY);
    if (pickedEdge) {
      this.model.removeEdge(pickedEdge);
      if (this.selectedCadEdgeKey === pickedEdge) this.selectedCadEdgeKey = null;
      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
      this.callbacks.onStatusToast('✕ Arista CAD borrada (doble clic · Ctrl+Z deshacer)');
    }
  };

  private onPointerDown = (e: PointerEvent) => {
    if (e.button === 1 || (e.button === 0 && e.altKey && this.cameraCtrl.options.emulate3Button)) {
      return;
    }
    if (e.button === 2 && this.cameraCtrl.options.rightClickOrbit) {
      return;
    }

    if (e.button === 2) {
      if (this.grabbingVertexId !== null) {
        this.cancelGrab();
      } else if (this.faceDraftVertexIds.length > 0) {
        this.faceDraftVertexIds.pop();
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
        this.callbacks.onStatusToast('Último vértice quitado del borrador');
      } else if (this.selectedCadEdgeKey !== null) {
        this.selectedCadEdgeKey = null;
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
      } else if (this.selectedGuideChainIds.length > 0) {
        this.selectedGuideChainIds.pop();
        this.rebuildGuideChainOverlay();
        this.callbacks.onStateChange();
      }
      return;
    }

    if (e.button !== 0) return;

    if (this.grabbingVertexId !== null) {
      this.grabbingVertexId = null;
      this.grabOriginalPos = null;
      this.updateCursor();
      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
      this.callbacks.onStatusToast('Vértice reposicionado');
      return;
    }

    // Check 3D curve handle drag
    if (this.toolMode === 'curve' || this.toolMode === 'select') {
      const handle = this.pickCurveHandle(e.clientX, e.clientY);
      if (handle) {
        const camDir = new THREE.Vector3();
        this.cameraCtrl.activeCamera.getWorldDirection(camDir);
        const normalVec = new THREE.Vector3(...handle.normal).normalize();
        const side = new THREE.Vector3().crossVectors(camDir, normalVec);
        const planeNormal =
          side.lengthSq() > 1e-4
            ? new THREE.Vector3().crossVectors(normalVec, side).normalize()
            : camDir.clone().negate();
        const baseThree = new THREE.Vector3(...handle.basePos);
        const dragPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(planeNormal, baseThree);

        const rect = this.renderer.domElement.getBoundingClientRect();
        const ndc = new THREE.Vector2(
          ((e.clientX - rect.left) / rect.width) * 2 - 1,
          -((e.clientY - rect.top) / rect.height) * 2 + 1
        );
        this.raycaster.setFromCamera(ndc, this.cameraCtrl.activeCamera);
        const hitPt = new THREE.Vector3();
        if (this.raycaster.ray.intersectPlane(dragPlane, hitPt)) {
          this.model.pushUndo();
          let startOffset: Vec3 = [0, 0, 0];
          if (handle.kind === 'center') {
            const f = this.model.faces.get(handle.faceId);
            if (f) startOffset = [...f.centerOffset];
          } else if (handle.edgeKey) {
            const ed = this.model.edges.get(handle.edgeKey);
            if (ed) startOffset = [...ed.midOffset];
          }
          this.draggingHandle = {
            meta: handle,
            dragPlane,
            startPoint: hitPt.clone(),
            startOffset,
          };
          this.renderer.domElement.style.cursor = 'grabbing';
          this.renderer.domElement.setPointerCapture(e.pointerId);
          return;
        }
      }
    }

    // MODE 1: PONER VERTICES
    if (this.toolMode === 'vertex') {
      const snap = this.computeSnap(e.clientX, e.clientY);
      if (snap.kind === 'cad-vertex' && snap.cadVertexId !== undefined) {
        this.callbacks.onStatusToast(`Ya existe el vértice CAD #${snap.cadVertexId} (doble clic para borrar)`);
        return;
      }
      const v = this.model.addVertex(snap.pos);
      this.lastCreatedVertexInfo = { id: v.id, time: performance.now() };
      const label =
        snap.kind === 'guide-corner'
          ? '★ esquina guía 3+ aristas'
          : snap.kind === 'guide-vertex'
            ? 'vértice guía'
            : snap.kind === 'guide-surface'
              ? 'superficie guía'
              : 'plano XY';
      this.callbacks.onStatusToast(`● Vértice #${v.id} colocado (${label})`);
      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
      return;
    }

    // MODE 2: CREAR ARISTAS / CARAS (solo tus vértices CAD)
    if (this.toolMode === 'face') {
      const picked = this.pickCadVertex(e.clientX, e.clientY);
      if (!picked) {
        this.callbacks.onStatusToast('Hacé clic en tus vértices CAD (2 = Arista con Enter, 3-4 = Cara)');
        return;
      }

      const vid = picked.id;

      if (this.faceDraftVertexIds.length >= 3 && vid === this.faceDraftVertexIds[0]) {
        this.createFaceFromSelection();
        return;
      }

      const existingIdx = this.faceDraftVertexIds.indexOf(vid);
      if (existingIdx >= 0) {
        this.faceDraftVertexIds.splice(existingIdx, 1);
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
        return;
      }

      this.faceDraftVertexIds.push(vid);

      if (this.settings.autoCloseQuad && this.faceDraftVertexIds.length === 4) {
        this.createFaceFromSelection();
        return;
      }

      if (this.faceDraftVertexIds.length === 2) {
        this.callbacks.onStatusToast('2 vértices · Enter para crear Arista (sigue curva guía), o seguí tocando para Cara');
      } else if (this.faceDraftVertexIds.length === 3) {
        this.callbacks.onStatusToast('3 vértices · Clic en 4º para Quad, o clic en el 1º (verde) / Enter para Triángulo');
      } else {
        this.callbacks.onStatusToast(`Marcados: ${this.faceDraftVertexIds.length} vértice(s)`);
      }

      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
      return;
    }

    // MODE 3: CALCAR GUIA (E) — Elegir arista CAD -> seguir arista guía, O seleccionar aristas de la guía -> crear cara!
    if (this.toolMode === 'guide-edge') {
      // Case A: User already picked one of their CAD edges -> now clicking a guide chain binds that CAD edge to it!
      if (this.selectedCadEdgeKey !== null) {
        const gChainId = this.pickGuideChain(e.clientX, e.clientY);
        if (gChainId !== null) {
          this.applyGuideChainToCadEdge(this.selectedCadEdgeKey, gChainId);
          return;
        }
        // Or clicked a different CAD edge
        const otherCadEdge = this.pickCadEdge(e.clientX, e.clientY);
        if (otherCadEdge) {
          this.selectedCadEdgeKey = otherCadEdge === this.selectedCadEdgeKey ? null : otherCadEdge;
          this.rebuildCadVisuals();
          this.callbacks.onStateChange();
          return;
        }
        this.selectedCadEdgeKey = null;
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
        return;
      }

      // Case B: If no guide chains are marked yet, check if user clicked one of THEIR CAD edges first
      if (this.selectedGuideChainIds.length === 0) {
        const cadEdge = this.pickCadEdge(e.clientX, e.clientY);
        if (cadEdge) {
          this.selectedCadEdgeKey = cadEdge;
          this.rebuildCadVisuals();
          this.callbacks.onStateChange();
          this.callbacks.onStatusToast('Arista CAD elegida → hacé clic en una arista de la guía para copiar su curva');
          return;
        }
      }

      // Case C: Pick / toggle a Guide Edge Chain to trace directly into CAD edges & faces!
      const gChainId = this.pickGuideChain(e.clientX, e.clientY);
      if (gChainId !== null) {
        const idx = this.selectedGuideChainIds.indexOf(gChainId);
        if (idx >= 0) {
          this.selectedGuideChainIds.splice(idx, 1);
        } else {
          this.selectedGuideChainIds.push(gChainId);
        }
        this.rebuildGuideChainOverlay();
        this.callbacks.onStateChange();
        const cnt = this.selectedGuideChainIds.length;
        if (cnt === 1) {
          this.callbacks.onStatusToast('1 arista guía marcada · Enter para copiar Arista, o marcá más para armar Cara CAD');
        } else if (cnt >= 2) {
          this.callbacks.onStatusToast(`${cnt} aristas guía marcadas · Enter para crear Cara CAD siguiendo la guía`);
        }
      }
      return;
    }

    // MODE 4: CURVAR CARA
    if (this.toolMode === 'curve') {
      const fId = this.pickCadFace(e.clientX, e.clientY);
      if (fId !== null) {
        this.selectedVertexIds = [];
        this.selectedFaceId = fId;
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
      }
      return;
    }

    // MODE 5: MOVER / BORRAR (solo capa CAD, jamás la guía!)
    if (this.toolMode === 'select') {
      const pickedV = this.pickCadVertex(e.clientX, e.clientY);
      if (pickedV !== null) {
        this.selectedFaceId = null;
        this.selectedCadEdgeKey = null;
        if (e.shiftKey) {
          const idx = this.selectedVertexIds.indexOf(pickedV.id);
          if (idx >= 0) this.selectedVertexIds.splice(idx, 1);
          else this.selectedVertexIds.push(pickedV.id);
        } else {
          this.selectedVertexIds = [pickedV.id];
        }
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
        return;
      }

      const pickedEdge = this.pickCadEdge(e.clientX, e.clientY);
      if (pickedEdge !== null) {
        this.selectedVertexIds = [];
        this.selectedFaceId = null;
        this.selectedCadEdgeKey = pickedEdge;
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
        this.callbacks.onStatusToast('Arista CAD seleccionada (X o doble clic para borrar)');
        return;
      }

      const fId = this.pickCadFace(e.clientX, e.clientY);
      if (fId !== null) {
        this.selectedVertexIds = [];
        this.selectedCadEdgeKey = null;
        this.selectedFaceId = fId;
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
        return;
      }

      if (!e.shiftKey) {
        this.selectedVertexIds = [];
        this.selectedFaceId = null;
        this.selectedCadEdgeKey = null;
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
      }
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    if (this.cameraCtrl.isNavigating) {
      this.updateSnapReticle(null);
      return;
    }

    if (this.draggingHandle) {
      const rect = this.renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
      );
      this.raycaster.setFromCamera(ndc, this.cameraCtrl.activeCamera);
      const hitPt = new THREE.Vector3();
      if (this.raycaster.ray.intersectPlane(this.draggingHandle.dragPlane, hitPt)) {
        const delta3 = hitPt.clone().sub(this.draggingHandle.startPoint);
        const n = this.draggingHandle.meta.normal;
        const distAlongNormal = vDot([delta3.x, delta3.y, delta3.z], n);

        if (this.draggingHandle.meta.kind === 'center') {
          const newOffset = vAdd(this.draggingHandle.startOffset, vScale(n, distAlongNormal * 4));
          this.model.setFaceCenterOffset(this.draggingHandle.meta.faceId, newOffset, false);
        } else if (this.draggingHandle.meta.edgeKey) {
          const newOffset = vAdd(this.draggingHandle.startOffset, vScale(n, distAlongNormal * 2));
          this.model.setEdgeMidOffset(this.draggingHandle.meta.edgeKey, newOffset, false);
        }
        this.rebuildCadVisuals();
        this.callbacks.onStateChange();
      }
      return;
    }

    if (this.grabbingVertexId !== null) {
      const snap = this.computeSnap(e.clientX, e.clientY, this.grabbingVertexId);
      this.lastSnap = snap;
      this.model.moveVertex(this.grabbingVertexId, snap.pos, false);
      this.updateSnapReticle(snap);
      this.callbacks.onHoverSnap(snap);
      this.rebuildCadVisuals();
      return;
    }

    if (this.toolMode === 'vertex') {
      const snap = this.computeSnap(e.clientX, e.clientY);
      this.lastSnap = snap;
      this.updateSnapReticle(snap);
      this.callbacks.onHoverSnap(snap);
      return;
    }

    if (this.toolMode === 'face') {
      const picked = this.pickCadVertex(e.clientX, e.clientY);
      const prevHover = this.hoveredCadVertexId;
      this.hoveredCadVertexId = picked ? picked.id : null;

      if (picked) {
        const v = this.model.vertices.get(picked.id)!;
        const snap: SnapResult = {
          kind: 'cad-vertex',
          pos: v.pos,
          cadVertexId: picked.id,
          screenX: picked.screenX,
          screenY: picked.screenY,
        };
        this.lastSnap = snap;
        this.updateSnapReticle(snap);
        this.callbacks.onHoverSnap(snap);
      } else {
        this.lastSnap = null;
        this.updateSnapReticle(null);
        this.callbacks.onHoverSnap(null);
      }

      if (prevHover !== this.hoveredCadVertexId || this.faceDraftVertexIds.length > 0) {
        this.rebuildCadVerticesVisual();
        this.rebuildDraftVisual();
        this.needsRender = true;
      }
      return;
    }

    // MODE 3: CALCAR GUIA — hover highlights either CAD edge (if picking CAD edge) or Guide Edge Chain!
    if (this.toolMode === 'guide-edge') {
      this.updateSnapReticle(null);
      const prevCadE = this.hoveredCadEdgeKey;
      const prevGuideC = this.hoveredGuideChainId;

      if (this.selectedCadEdgeKey !== null || this.selectedGuideChainIds.length > 0) {
        this.hoveredCadEdgeKey = null;
        this.hoveredGuideChainId = this.pickGuideChain(e.clientX, e.clientY);
      } else {
        const cadE = this.pickCadEdge(e.clientX, e.clientY);
        if (cadE) {
          this.hoveredCadEdgeKey = cadE;
          this.hoveredGuideChainId = null;
        } else {
          this.hoveredCadEdgeKey = null;
          this.hoveredGuideChainId = this.pickGuideChain(e.clientX, e.clientY);
        }
      }

      if (prevCadE !== this.hoveredCadEdgeKey) {
        this.rebuildCadEdgesVisual();
        this.needsRender = true;
      }
      if (prevGuideC !== this.hoveredGuideChainId) {
        this.rebuildGuideChainOverlay();
      }
      return;
    }

    // MODE 4 & 5: Hover feedback
    this.updateSnapReticle(null);
    const prevHoverV = this.hoveredCadVertexId;
    const prevHoverF = this.hoveredFaceId;
    const prevHoverE = this.hoveredCadEdgeKey;

    if (this.toolMode === 'select') {
      const pickedV = this.pickCadVertex(e.clientX, e.clientY);
      this.hoveredCadVertexId = pickedV ? pickedV.id : null;
      this.hoveredCadEdgeKey =
        this.hoveredCadVertexId === null ? this.pickCadEdge(e.clientX, e.clientY) : null;
      this.hoveredFaceId =
        this.hoveredCadVertexId === null && this.hoveredCadEdgeKey === null
          ? this.pickCadFace(e.clientX, e.clientY)
          : null;
    } else if (this.toolMode === 'curve') {
      this.hoveredCadVertexId = null;
      this.hoveredCadEdgeKey = null;
      this.hoveredFaceId = this.pickCadFace(e.clientX, e.clientY);
    }

    if (
      prevHoverV !== this.hoveredCadVertexId ||
      prevHoverF !== this.hoveredFaceId ||
      prevHoverE !== this.hoveredCadEdgeKey
    ) {
      this.rebuildCadFacesVisual();
      this.rebuildCadEdgesVisual();
      this.rebuildCadVerticesVisual();
      this.needsRender = true;
    }
  };

  private onPointerUp = (e: PointerEvent) => {
    if (this.draggingHandle) {
      this.draggingHandle = null;
      if (this.renderer.domElement.hasPointerCapture(e.pointerId)) {
        this.renderer.domElement.releasePointerCapture(e.pointerId);
      }
      this.updateCursor();
      this.rebuildCadVisuals();
      this.callbacks.onStateChange();
    }
  };

  private onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
  };

  private handleResize = () => {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h);
    this.cameraCtrl.resize(w, h);
    this.needsRender = true;
  };

  private bindEvents(): void {
    const dom = this.renderer.domElement;
    dom.addEventListener('pointerdown', this.onPointerDown);
    dom.addEventListener('dblclick', this.onDoubleClick);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    dom.addEventListener('contextmenu', this.onContextMenu);
    window.addEventListener('resize', this.handleResize);
  }

  private startLoop(): void {
    const tick = () => {
      this.rafId = requestAnimationFrame(tick);
      if (this.needsRender) {
        this.renderer.render(this.scene, this.cameraCtrl.activeCamera);
        this.needsRender = false;
      }
    };
    tick();
  }

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    const dom = this.renderer.domElement;
    dom.removeEventListener('pointerdown', this.onPointerDown);
    dom.removeEventListener('dblclick', this.onDoubleClick);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    dom.removeEventListener('contextmenu', this.onContextMenu);
    window.removeEventListener('resize', this.handleResize);
    this.navGizmo.dispose();
    this.cameraCtrl.dispose();
    this.renderer.dispose();
  }
}
