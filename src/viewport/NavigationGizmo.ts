import * as THREE from 'three';
import type { BlenderCameraController } from './BlenderCameraController.ts';

type AxisKey = '+X' | '-X' | '+Y' | '-Y' | '+Z' | '-Z';

interface AxisNode {
  key: AxisKey;
  label: string;
  vec: THREE.Vector3;
  color: string;
  positive: boolean;
}

// Exact Blender axis colors matching reference
const AXES: AxisNode[] = [
  { key: '+X', label: 'X', vec: new THREE.Vector3(1, 0, 0), color: '#e14d5e', positive: true },
  { key: '-X', label: '-X', vec: new THREE.Vector3(-1, 0, 0), color: '#d94858', positive: false },
  { key: '+Y', label: 'Y', vec: new THREE.Vector3(0, 1, 0), color: '#85c836', positive: true },
  { key: '-Y', label: '-Y', vec: new THREE.Vector3(0, -1, 0), color: '#85c836', positive: false },
  { key: '+Z', label: 'Z', vec: new THREE.Vector3(0, 0, 1), color: '#3f8ef3', positive: true },
  { key: '-Z', label: '-Z', vec: new THREE.Vector3(0, 0, -1), color: '#3f8ef3', positive: false },
];

interface ProjectedNode {
  node: AxisNode;
  sx: number;
  sy: number;
  sz: number;
  radius: number;
}

const SVG_ZOOM = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6.5"/><line x1="15.5" y1="15.5" x2="21" y2="21"/><line x1="10.5" y1="7.5" x2="10.5" y2="13.5"/><line x1="7.5" y1="10.5" x2="13.5" y2="10.5"/></svg>`;
const SVG_PAN = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 5 12 2 15 5"/><polyline points="9 19 12 22 15 19"/><polyline points="5 9 2 12 5 15"/><polyline points="19 9 22 12 19 15"/><line x1="12" y1="2" x2="12" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/></svg>`;
const SVG_PERSP = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="4 6 20 6 17.5 18 6.5 18"/><line x1="12" y1="6" x2="12" y2="18"/><line x1="5.2" y1="12" x2="18.8" y2="12"/></svg>`;
const SVG_ORTHO = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="1.5"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="4" y1="12" x2="20" y2="12"/></svg>`;
const SVG_FRAME = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V5a1 1 0 0 1 1-1h3"/><path d="M16 4h3a1 1 0 0 1 1 1v3"/><path d="M20 16v3a1 1 0 0 1-1 1h-3"/><path d="M8 20H5a1 1 0 0 1-1-1v-3"/><circle cx="12" cy="12" r="2.5"/></svg>`;
const SVG_GRID = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="9" y1="4" x2="9" y2="20"/><line x1="15" y1="4" x2="15" y2="20"/><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/></svg>`;
const SVG_HELP = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.2a2.6 2.6 0 0 1 5 .8c0 1.8-2.5 2.2-2.5 3.8"/><circle cx="12" cy="17.2" r="0.6" fill="currentColor"/></svg>`;

/**
 * Interactive Blender-style 3D Navigation Gizmo + vertical navigation tool cluster:
 * - Drag anywhere on the orb to orbit smoothly
 * - Click X / Y / Z / -X / -Y / -Z bubbles to snap to exact views (click again to flip!)
 * - Drag Zoom (magnifying glass) up/down to zoom smoothly
 * - Drag Pan (4-way arrows) in any direction to pan
 * - Click Persp/Ortho, Frame All, Grid Toggle (#), and Navigation Settings/Help (?)
 */
export class NavigationGizmo {
  private root: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private cameraCtrl: BlenderCameraController;
  private onFrame: () => void;
  private onToggleGrid: () => boolean;
  private onUiUpdate: () => void;

  private size = 114;
  private center = 57;
  private armLen = 36;

  private projected: ProjectedNode[] = [];
  private hoveredKey: AxisKey | null = null;
  private isHoveringOrb = false;

  private orbDrag: {
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  } | null = null;

  private toolDrag: {
    mode: 'zoom' | 'pan';
    pointerId: number;
    lastX: number;
    lastY: number;
    btn: HTMLButtonElement;
  } | null = null;

  private btnOrtho!: HTMLButtonElement;
  private btnGrid!: HTMLButtonElement;
  private settingsPanel!: HTMLDivElement;

  constructor(
    viewportContainer: HTMLElement,
    cameraCtrl: BlenderCameraController,
    onFrame: () => void,
    onToggleGrid: () => boolean,
    onUiUpdate: () => void
  ) {
    this.cameraCtrl = cameraCtrl;
    this.onFrame = onFrame;
    this.onToggleGrid = onToggleGrid;
    this.onUiUpdate = onUiUpdate;

    this.root = document.createElement('div');
    this.root.className = 'nav-gizmo-cluster';

    // 1. Axis Orientation Orb Canvas
    const orbWrap = document.createElement('div');
    orbWrap.className = 'nav-orb-wrap';
    orbWrap.title = 'Arrastrá para orbitar · Clic en X/Y/Z o círculos negativos para alinear vista';

    this.canvas = document.createElement('canvas');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = this.size * dpr;
    this.canvas.height = this.size * dpr;
    this.canvas.style.width = `${this.size}px`;
    this.canvas.style.height = `${this.size}px`;
    this.ctx = this.canvas.getContext('2d')!;
    this.ctx.scale(dpr, dpr);

    orbWrap.appendChild(this.canvas);
    this.root.appendChild(orbWrap);

    // 2. Vertical Blender Navigation Tool Stack (matching sleek circular SVG style)
    const tools = document.createElement('div');
    tools.className = 'nav-tool-stack';

    const btnZoom = this.makeToolBtn(
      SVG_ZOOM,
      'Zoom: mantené apretado y arrastrá arriba/abajo',
      'nav-btn-zoom'
    );
    const btnPan = this.makeToolBtn(
      SVG_PAN,
      'Pan / Mover vista: mantené apretado y arrastrá (Shift+MMB)',
      'nav-btn-pan'
    );
    this.btnOrtho = this.makeToolBtn(
      SVG_PERSP,
      'Alternar Perspectiva / Ortográfica (tecla 5)',
      'nav-btn-ortho'
    );
    const btnFrame = this.makeToolBtn(
      SVG_FRAME,
      'Encuadrar selección o guía (tecla . o Home)',
      'nav-btn-frame'
    );
    this.btnGrid = this.makeToolBtn(
      SVG_GRID,
      'Mostrar / Ocultar Grilla del piso XY',
      'nav-btn-grid'
    );
    this.btnGrid.classList.add('active');

    const btnHelp = this.makeToolBtn(
      SVG_HELP,
      'Opciones y atajos de navegación estilo Blender',
      'nav-btn-help'
    );

    tools.append(btnZoom, btnPan, this.btnOrtho, btnFrame, this.btnGrid, btnHelp);
    this.root.appendChild(tools);

    // 3. Compact Navigation Settings & Help Popover
    this.settingsPanel = document.createElement('div');
    this.settingsPanel.className = 'nav-settings-popover';
    this.settingsPanel.style.display = 'none';
    this.settingsPanel.innerHTML = `
      <div class="nav-pop-title">Navegación estilo Blender</div>
      <label class="nav-pop-check">
        <input type="checkbox" id="nav-opt-emulate3" checked />
        <span>Alt + Clic Izq = Orbitar (Emular 3 botones)</span>
      </label>
      <label class="nav-pop-check">
        <input type="checkbox" id="nav-opt-rmb" />
        <span>Clic Derecho arrastrado = Orbitar</span>
      </label>
      <label class="nav-pop-check">
        <input type="checkbox" id="nav-opt-invzoom" />
        <span>Invertir dirección de Zoom</span>
      </label>
      <div class="nav-pop-slider">
        <div class="slider-header">
          <span>Sensibilidad órbita</span>
          <span class="val" id="nav-opt-speed-val">1.0×</span>
        </div>
        <input type="range" id="nav-opt-speed" min="0.4" max="2.2" step="0.1" value="1.0" />
      </div>
      <div class="nav-pop-hints">
        <div><b>MMB</b> Orbitar · <b>Shift+MMB</b> Pan · <b>Ctrl+MMB</b> Zoom</div>
        <div><b>1 / 3 / 7</b> Frente / Derecha / Arriba (<b>+Ctrl</b> opuestas)</div>
        <div><b>5</b> Persp/Orto · <b>.</b> Encuadrar · <b>H</b> Ocultar guía</div>
        <div><b>V</b> Poner Vértices · <b>F</b> Crear Caras · <b>C</b> Curvar · <b>S</b> Mover/Borrar</div>
      </div>
    `;
    this.root.appendChild(this.settingsPanel);

    viewportContainer.appendChild(this.root);

    this.bindOrbEvents();
    this.bindToolDrag(btnZoom, 'zoom');
    this.bindToolDrag(btnPan, 'pan');

    this.btnOrtho.addEventListener('click', () => {
      this.cameraCtrl.toggleOrtho();
      this.syncOrthoIcon();
      this.onUiUpdate();
    });

    btnFrame.addEventListener('click', () => {
      this.onFrame();
    });

    this.btnGrid.addEventListener('click', () => {
      const visible = this.onToggleGrid();
      this.btnGrid.classList.toggle('active', visible);
    });

    btnHelp.addEventListener('click', (e) => {
      e.stopPropagation();
      const visible = this.settingsPanel.style.display !== 'none';
      this.settingsPanel.style.display = visible ? 'none' : 'flex';
      btnHelp.classList.toggle('active', !visible);
    });

    window.addEventListener('pointerdown', (e) => {
      if (
        this.settingsPanel.style.display !== 'none' &&
        !this.root.contains(e.target as Node)
      ) {
        this.settingsPanel.style.display = 'none';
        btnHelp.classList.remove('active');
      }
    });

    this.bindSettingsInputs();
    this.syncOrthoIcon();
    this.render();
  }

  private makeToolBtn(svg: string, title: string, cls: string): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `nav-tool-btn ${cls}`;
    btn.innerHTML = svg;
    btn.title = title;
    return btn;
  }

  private bindSettingsInputs(): void {
    const emulate3 = this.settingsPanel.querySelector('#nav-opt-emulate3') as HTMLInputElement;
    const rmb = this.settingsPanel.querySelector('#nav-opt-rmb') as HTMLInputElement;
    const invZoom = this.settingsPanel.querySelector('#nav-opt-invzoom') as HTMLInputElement;
    const speed = this.settingsPanel.querySelector('#nav-opt-speed') as HTMLInputElement;
    const speedVal = this.settingsPanel.querySelector('#nav-opt-speed-val')!;

    emulate3.addEventListener('change', () => {
      this.cameraCtrl.options.emulate3Button = emulate3.checked;
    });
    rmb.addEventListener('change', () => {
      this.cameraCtrl.options.rightClickOrbit = rmb.checked;
    });
    invZoom.addEventListener('change', () => {
      this.cameraCtrl.options.invertZoom = invZoom.checked;
    });
    speed.addEventListener('input', () => {
      const v = Number(speed.value);
      this.cameraCtrl.options.orbitSpeed = v;
      speedVal.textContent = `${v.toFixed(1)}×`;
    });
  }

  syncOrthoIcon(): void {
    this.btnOrtho.classList.toggle('active', this.cameraCtrl.isOrtho);
    this.btnOrtho.innerHTML = this.cameraCtrl.isOrtho ? SVG_ORTHO : SVG_PERSP;
    this.btnOrtho.title = this.cameraCtrl.isOrtho
      ? 'Modo Ortográfica activo — Clic o tecla 5 para Perspectiva'
      : 'Modo Perspectiva activo — Clic o tecla 5 para Ortográfica';
  }

  setGridActive(visible: boolean): void {
    this.btnGrid.classList.toggle('active', visible);
  }

  private computeProjection(): void {
    const cam = this.cameraCtrl.activeCamera;
    cam.updateMatrixWorld();
    const invQuat = cam.quaternion.clone().invert();

    const list: ProjectedNode[] = AXES.map((node) => {
      const local = node.vec.clone().applyQuaternion(invQuat);
      return {
        node,
        sx: this.center + local.x * this.armLen,
        sy: this.center - local.y * this.armLen,
        sz: local.z,
        radius: node.positive ? 11.5 : 9.5,
      };
    });

    list.sort((a, b) => a.sz - b.sz);
    this.projected = list;
  }

  render(): void {
    this.computeProjection();
    const ctx = this.ctx;
    const c = this.center;
    ctx.clearRect(0, 0, this.size, this.size);

    // Transparent until hovered/dragged (just like Blender!)
    if (this.isHoveringOrb || this.orbDrag) {
      ctx.beginPath();
      ctx.arc(c, c, this.armLen + 15, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.fill();
    }

    for (const item of this.projected) {
      const { node, sx, sy, sz, radius } = item;
      const isHovered = this.hoveredKey === node.key;
      const alpha = sz < -0.25 ? 0.65 : 1.0;

      if (node.positive) {
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.moveTo(c, c);
        ctx.lineTo(sx, sy);
        ctx.strokeStyle = node.color;
        ctx.lineWidth = 2.8;
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      ctx.globalAlpha = isHovered ? 1.0 : alpha;
      ctx.beginPath();
      ctx.arc(sx, sy, isHovered ? radius + 1.4 : radius, 0, Math.PI * 2);

      if (node.positive) {
        ctx.fillStyle = node.color;
        ctx.fill();
        if (isHovered) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2;
          ctx.stroke();
        }
        ctx.fillStyle = '#0d1016';
        ctx.font = '700 11.5px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(node.label, sx, sy + 0.5);
      } else {
        // Hollow ring for -X / -Y / -Z (matching reference screenshot!)
        ctx.fillStyle = isHovered ? node.color : 'rgba(19, 23, 32, 0.85)';
        ctx.fill();
        ctx.strokeStyle = isHovered ? '#ffffff' : node.color;
        ctx.lineWidth = 2.2;
        ctx.stroke();
        if (isHovered) {
          ctx.fillStyle = '#0d1016';
          ctx.font = '700 9.5px Inter, system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(node.label, sx, sy + 0.5);
        }
      }
      ctx.restore();
    }
  }

  private hitTestAxis(clientX: number, clientY: number): AxisKey | null {
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;

    for (let i = this.projected.length - 1; i >= 0; i--) {
      const p = this.projected[i];
      const dx = x - p.sx;
      const dy = y - p.sy;
      const r = p.radius + 3;
      if (dx * dx + dy * dy <= r * r) {
        return p.node.key;
      }
    }
    return null;
  }

  private bindOrbEvents(): void {
    this.canvas.addEventListener('pointerenter', () => {
      this.isHoveringOrb = true;
      this.render();
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.isHoveringOrb = false;
      this.hoveredKey = null;
      this.render();
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      this.orbDrag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
      };
      this.canvas.setPointerCapture(e.pointerId);
      this.canvas.style.cursor = 'grabbing';
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (this.orbDrag) {
        const dx = e.clientX - this.orbDrag.lastX;
        const dy = e.clientY - this.orbDrag.lastY;
        this.orbDrag.lastX = e.clientX;
        this.orbDrag.lastY = e.clientY;
        if (
          Math.hypot(e.clientX - this.orbDrag.startX, e.clientY - this.orbDrag.startY) > 4
        ) {
          this.orbDrag.moved = true;
        }
        if (this.orbDrag.moved) {
          this.cameraCtrl.orbitDelta(dx * 1.15, dy * 1.15);
          this.onUiUpdate();
        }
        return;
      }

      const hit = this.hitTestAxis(e.clientX, e.clientY);
      if (hit !== this.hoveredKey) {
        this.hoveredKey = hit;
        this.canvas.style.cursor = hit ? 'pointer' : 'grab';
        this.render();
      }
    });

    this.canvas.addEventListener('pointerup', (e) => {
      if (!this.orbDrag) return;
      const wasClick = !this.orbDrag.moved;
      if (this.canvas.hasPointerCapture(this.orbDrag.pointerId)) {
        this.canvas.releasePointerCapture(this.orbDrag.pointerId);
      }
      this.orbDrag = null;
      this.canvas.style.cursor = 'grab';

      if (wasClick) {
        const hit = this.hitTestAxis(e.clientX, e.clientY);
        if (hit) {
          this.cameraCtrl.alignToAxis(hit);
          this.onUiUpdate();
        }
      }
      this.render();
    });
  }

  private bindToolDrag(btn: HTMLButtonElement, mode: 'zoom' | 'pan'): void {
    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      this.toolDrag = {
        mode,
        pointerId: e.pointerId,
        lastX: e.clientX,
        lastY: e.clientY,
        btn,
      };
      btn.classList.add('active');
      btn.setPointerCapture(e.pointerId);
    });

    btn.addEventListener('pointermove', (e) => {
      if (!this.toolDrag || this.toolDrag.btn !== btn) return;
      const dx = e.clientX - this.toolDrag.lastX;
      const dy = e.clientY - this.toolDrag.lastY;
      this.toolDrag.lastX = e.clientX;
      this.toolDrag.lastY = e.clientY;
      if (this.toolDrag.mode === 'zoom') {
        this.cameraCtrl.zoomDelta(dy * 1.4);
      } else {
        this.cameraCtrl.panDelta(dx, dy);
      }
    });

    const endDrag = () => {
      if (!this.toolDrag || this.toolDrag.btn !== btn) return;
      if (btn.hasPointerCapture(this.toolDrag.pointerId)) {
        btn.releasePointerCapture(this.toolDrag.pointerId);
      }
      btn.classList.remove('active');
      this.toolDrag = null;
    };

    btn.addEventListener('pointerup', endDrag);
    btn.addEventListener('pointercancel', endDrag);
  }

  dispose(): void {
    this.root.remove();
  }
}
