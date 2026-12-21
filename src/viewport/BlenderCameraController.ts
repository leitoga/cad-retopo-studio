import * as THREE from 'three';

export interface NavigationOptions {
  orbitSpeed: number;
  invertZoom: boolean;
  emulate3Button: boolean; // Alt + LMB = Orbit, Shift+Alt+LMB = Pan
  rightClickOrbit: boolean; // Optional RMB drag to orbit (great for laptops)
}

export type ViewPreset = 'front' | 'back' | 'right' | 'left' | 'top' | 'bottom' | 'iso';

interface CameraAnim {
  startTime: number;
  duration: number;
  fromTheta: number;
  toTheta: number;
  fromPhi: number;
  toPhi: number;
  fromDist: number;
  toDist: number;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
}

/**
 * Blender-style Z-Up Viewport Camera Controller:
 * - MMB drag (or Alt + LMB drag, or optional RMB drag): Turntable Orbit around world Z
 * - Shift + MMB drag (or Shift + Alt + LMB drag): Pan
 * - Scroll wheel / Ctrl + MMB drag: Zoom
 * - Numpad 1/3/7 (or 1/3/7): Front / Right / Top (+ Ctrl for Back / Left / Bottom)
 * - Numpad 5 (or 5): Toggle Perspective / Orthographic
 * - Numpad . (or . / Home): Frame target / box
 */
export class BlenderCameraController {
  perspCamera: THREE.PerspectiveCamera;
  orthoCamera: THREE.OrthographicCamera;
  activeCamera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  isOrtho = false;

  target = new THREE.Vector3(0, 0, 12);
  /** Spherical angles around Z-up: theta = azimuth around Z, phi = polar angle from +Z */
  theta = -Math.PI * 0.25;
  phi = Math.PI * 0.34;
  distance = 135;

  options: NavigationOptions = {
    orbitSpeed: 1.0,
    invertZoom: false,
    emulate3Button: true,
    rightClickOrbit: false,
  };

  currentViewLabel = 'Usuario';

  private domElement: HTMLElement;
  private dragMode: 'none' | 'orbit' | 'pan' | 'zoom' = 'none';
  private lastX = 0;
  private lastY = 0;
  private width = 1;
  private height = 1;
  private onChange?: () => void;
  private anim: CameraAnim | null = null;
  private animRaf = 0;

  constructor(domElement: HTMLElement, onChange?: () => void) {
    this.domElement = domElement;
    this.onChange = onChange;

    this.perspCamera = new THREE.PerspectiveCamera(42, 1, 0.1, 20000);
    this.perspCamera.up.set(0, 0, 1);

    this.orthoCamera = new THREE.OrthographicCamera(-50, 50, 50, -50, -5000, 20000);
    this.orthoCamera.up.set(0, 0, 1);

    this.activeCamera = this.perspCamera;

    this.bindEvents();
    this.resize(domElement.clientWidth || 1, domElement.clientHeight || 1);
    this.updateCamera();
  }

  get isNavigating(): boolean {
    return this.dragMode !== 'none';
  }

  get projectionLabel(): string {
    return `${this.currentViewLabel} ${this.isOrtho ? 'Ortográfica' : 'Perspectiva'}`;
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    const aspect = this.width / this.height;
    this.perspCamera.aspect = aspect;
    this.perspCamera.updateProjectionMatrix();
    this.updateOrthoFrustum();
  }

  private updateOrthoFrustum(): void {
    const aspect = this.width / this.height;
    const halfH = Math.tan(THREE.MathUtils.degToRad(this.perspCamera.fov * 0.5)) * this.distance;
    const halfW = halfH * aspect;
    this.orthoCamera.left = -halfW;
    this.orthoCamera.right = halfW;
    this.orthoCamera.top = halfH;
    this.orthoCamera.bottom = -halfH;
    this.orthoCamera.near = -Math.max(5000, this.distance * 20);
    this.orthoCamera.far = Math.max(20000, this.distance * 40);
    this.orthoCamera.updateProjectionMatrix();
  }

  updateCamera(): void {
    const clampedPhi = Math.max(0.004, Math.min(Math.PI - 0.004, this.phi));
    this.phi = clampedPhi;
    this.distance = Math.max(2, Math.min(10000, this.distance));

    const sinPhi = Math.sin(this.phi);
    const cosPhi = Math.cos(this.phi);
    const cosTheta = Math.cos(this.theta);
    const sinTheta = Math.sin(this.theta);

    // Z-Up spherical coordinates
    const offset = new THREE.Vector3(
      this.distance * sinPhi * cosTheta,
      this.distance * sinPhi * sinTheta,
      this.distance * cosPhi
    );

    const camPos = this.target.clone().add(offset);

    this.perspCamera.position.copy(camPos);
    this.perspCamera.up.set(0, 0, 1);
    this.perspCamera.lookAt(this.target);
    this.perspCamera.near = Math.max(0.05, this.distance * 0.002);
    this.perspCamera.far = Math.max(5000, this.distance * 100);
    this.perspCamera.updateProjectionMatrix();

    this.orthoCamera.position.copy(camPos);
    this.orthoCamera.up.set(0, 0, 1);
    this.orthoCamera.lookAt(this.target);
    this.updateOrthoFrustum();

    this.onChange?.();
  }

  /** Programmatic turntable orbit (used by mouse drag & Navigation Gizmo drag) */
  orbitDelta(dx: number, dy: number): void {
    this.stopAnimation();
    const rotSpeed = 0.0065 * this.options.orbitSpeed;
    this.theta -= dx * rotSpeed;
    this.phi -= dy * rotSpeed;
    this.currentViewLabel = 'Usuario';
    this.updateCamera();
  }

  /** Programmatic screen-space pan (used by Shift+MMB & Hand tool button) */
  panDelta(dx: number, dy: number): void {
    this.stopAnimation();
    const fovRad = THREE.MathUtils.degToRad(this.perspCamera.fov);
    const worldHeight = 2 * Math.tan(fovRad * 0.5) * this.distance;
    const unitsPerPx = worldHeight / this.height;

    const forward = new THREE.Vector3()
      .subVectors(this.target, this.activeCamera.position)
      .normalize();
    const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 0, 1));
    if (right.lengthSq() < 1e-6) {
      // Near exact top/bottom pole -> derive right from theta
      right.set(-Math.sin(this.theta), Math.cos(this.theta), 0).normalize();
    } else {
      right.normalize();
    }
    const camUp = new THREE.Vector3().crossVectors(right, forward).normalize();

    this.target.addScaledVector(right, -dx * unitsPerPx);
    this.target.addScaledVector(camUp, dy * unitsPerPx);
    this.updateCamera();
  }

  /** Programmatic smooth zoom (used by Ctrl+MMB & Magnifier tool button) */
  zoomDelta(dy: number): void {
    this.stopAnimation();
    const signed = this.options.invertZoom ? -dy : dy;
    const factor = Math.pow(1.0085, signed);
    this.distance *= factor;
    this.updateCamera();
  }

  toggleOrtho(): boolean {
    this.isOrtho = !this.isOrtho;
    this.activeCamera = this.isOrtho ? this.orthoCamera : this.perspCamera;
    this.updateCamera();
    return this.isOrtho;
  }

  private normalizeAngleDelta(from: number, to: number): number {
    let diff = (to - from) % (Math.PI * 2);
    if (diff > Math.PI) diff -= Math.PI * 2;
    if (diff < -Math.PI) diff += Math.PI * 2;
    return from + diff;
  }

  private stopAnimation(): void {
    if (this.animRaf) {
      cancelAnimationFrame(this.animRaf);
      this.animRaf = 0;
    }
    this.anim = null;
  }

  animateTo(
    toTheta: number,
    toPhi: number,
    toDist = this.distance,
    toTarget = this.target.clone(),
    duration = 220
  ): void {
    this.stopAnimation();
    this.anim = {
      startTime: performance.now(),
      duration,
      fromTheta: this.theta,
      toTheta: this.normalizeAngleDelta(this.theta, toTheta),
      fromPhi: this.phi,
      toPhi,
      fromDist: this.distance,
      toDist,
      fromTarget: this.target.clone(),
      toTarget: toTarget.clone(),
    };

    const step = (now: number) => {
      if (!this.anim) return;
      const t = Math.min(1, (now - this.anim.startTime) / this.anim.duration);
      const ease = 1 - Math.pow(1 - t, 3);

      this.theta = THREE.MathUtils.lerp(this.anim.fromTheta, this.anim.toTheta, ease);
      this.phi = THREE.MathUtils.lerp(this.anim.fromPhi, this.anim.toPhi, ease);
      this.distance = THREE.MathUtils.lerp(this.anim.fromDist, this.anim.toDist, ease);
      this.target.lerpVectors(this.anim.fromTarget, this.anim.toTarget, ease);
      this.updateCamera();

      if (t < 1) {
        this.animRaf = requestAnimationFrame(step);
      } else {
        this.anim = null;
        this.animRaf = 0;
      }
    };
    this.animRaf = requestAnimationFrame(step);
  }

  setViewPreset(view: ViewPreset, animate = true): void {
    const presetAngles: Record<ViewPreset, { theta: number; phi: number; label: string }> = {
      front: { theta: -Math.PI / 2, phi: Math.PI / 2, label: 'Frente (-Y)' },
      back: { theta: Math.PI / 2, phi: Math.PI / 2, label: 'Atrás (+Y)' },
      right: { theta: 0, phi: Math.PI / 2, label: 'Derecha (+X)' },
      left: { theta: Math.PI, phi: Math.PI / 2, label: 'Izquierda (-X)' },
      top: { theta: -Math.PI / 2, phi: 0.005, label: 'Superior (+Z)' },
      bottom: { theta: -Math.PI / 2, phi: Math.PI - 0.005, label: 'Inferior (-Z)' },
      iso: { theta: -Math.PI * 0.25, phi: Math.PI * 0.34, label: 'Isométrica' },
    };

    const p = presetAngles[view];
    this.currentViewLabel = p.label;
    if (animate) {
      this.animateTo(p.theta, p.phi);
    } else {
      this.stopAnimation();
      this.theta = p.theta;
      this.phi = p.phi;
      this.updateCamera();
    }
  }

  /**
   * Aligns camera to look from a specific world axis (+X, -X, +Y, -Y, +Z, -Z).
   * If already looking from that exact axis, flips to the opposite axis (just like Blender's Gizmo!).
   */
  alignToAxis(axis: '+X' | '-X' | '+Y' | '-Y' | '+Z' | '-Z'): void {
    const map: Record<typeof axis, { view: ViewPreset; opposite: ViewPreset }> = {
      '+X': { view: 'right', opposite: 'left' },
      '-X': { view: 'left', opposite: 'right' },
      '+Y': { view: 'back', opposite: 'front' },
      '-Y': { view: 'front', opposite: 'back' },
      '+Z': { view: 'top', opposite: 'bottom' },
      '-Z': { view: 'bottom', opposite: 'top' },
    };

    const dirMap: Record<typeof axis, THREE.Vector3> = {
      '+X': new THREE.Vector3(1, 0, 0),
      '-X': new THREE.Vector3(-1, 0, 0),
      '+Y': new THREE.Vector3(0, 1, 0),
      '-Y': new THREE.Vector3(0, -1, 0),
      '+Z': new THREE.Vector3(0, 0, 1),
      '-Z': new THREE.Vector3(0, 0, -1),
    };

    const camOffsetDir = this.activeCamera.position.clone().sub(this.target).normalize();
    const alreadyAligned = camOffsetDir.dot(dirMap[axis]) > 0.995;
    this.setViewPreset(alreadyAligned ? map[axis].opposite : map[axis].view, true);
  }

  frameBox(box: THREE.Box3, animate = true): void {
    if (box.isEmpty()) return;
    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(center);
    box.getSize(size);
    const maxDim = Math.max(size.x, size.y, size.z, 10);
    const dist = maxDim * 1.85;
    if (animate) {
      this.animateTo(this.theta, this.phi, dist, center, 240);
    } else {
      this.stopAnimation();
      this.target.copy(center);
      this.distance = dist;
      this.updateCamera();
    }
  }

  private onPointerDown = (e: PointerEvent) => {
    const isMMB = e.button === 1;
    const isAltLMB = e.button === 0 && e.altKey && this.options.emulate3Button;
    const isRMB = e.button === 2 && this.options.rightClickOrbit;

    if (!isMMB && !isAltLMB && !isRMB) return;

    e.preventDefault();
    this.stopAnimation();
    if (e.shiftKey) {
      this.dragMode = 'pan';
    } else if (e.ctrlKey && (isMMB || isRMB)) {
      this.dragMode = 'zoom';
    } else {
      this.dragMode = 'orbit';
    }

    this.lastX = e.clientX;
    this.lastY = e.clientY;
    this.domElement.setPointerCapture(e.pointerId);
  };

  private onPointerMove = (e: PointerEvent) => {
    if (this.dragMode === 'none') return;
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;

    if (this.dragMode === 'orbit') {
      this.orbitDelta(dx, dy);
    } else if (this.dragMode === 'pan') {
      this.panDelta(dx, dy);
    } else if (this.dragMode === 'zoom') {
      this.zoomDelta(dy);
    }
  };

  private onPointerUp = (e: PointerEvent) => {
    if (this.dragMode === 'none') return;
    this.dragMode = 'none';
    if (this.domElement.hasPointerCapture(e.pointerId)) {
      this.domElement.releasePointerCapture(e.pointerId);
    }
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    this.stopAnimation();
    const dir = this.options.invertZoom ? -e.deltaY : e.deltaY;
    const factor = dir > 0 ? 1.12 : 1 / 1.12;
    this.distance *= factor;
    this.updateCamera();
  };

  private onAuxClick = (e: MouseEvent) => {
    if (e.button === 1) e.preventDefault();
  };

  private bindEvents(): void {
    this.domElement.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    this.domElement.addEventListener('wheel', this.onWheel, { passive: false });
    this.domElement.addEventListener('auxclick', this.onAuxClick);
  }

  dispose(): void {
    this.stopAnimation();
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.domElement.removeEventListener('wheel', this.onWheel);
    this.domElement.removeEventListener('auxclick', this.onAuxClick);
  }
}
