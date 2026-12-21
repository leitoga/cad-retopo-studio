import './ui/styles.css';
import { CadModel } from './cad/model.ts';
import { exportModelToStep } from './cad/stepExporter.ts';
import type { ToolMode } from './cad/types.ts';
import { createDemoGuide, loadGuideFile } from './guide/guideLoader.ts';
import { RetopoViewport, type SnapResult } from './viewport/RetopoViewport.ts';

const app = document.querySelector<HTMLDivElement>('#app')!;

app.innerHTML = `
<div class="studio-shell">
  <!-- TOP TOOLBAR -->
  <header class="topbar">
    <div class="toolbar-group">
      <div class="brand">
        <span>CAD Retopo</span>
        <span class="brand-badge">B-REP</span>
      </div>
      <div class="toolbar-sep"></div>
      <input id="file-input" type="file" accept=".stl,.step,.stp" hidden />
      <button id="btn-load" title="Cargar STL o STEP como guía bloqueada (centrada en 0,0,0)">📂 Cargar STL / STEP</button>
      <button id="btn-demo-arch" title="Cargar pieza arqueada de prueba">Demo Arco</button>
      <button id="btn-demo-dome" title="Cargar pieza con domo de prueba">Demo Domo</button>
    </div>

    <div class="toolbar-group">
      <button id="tool-vertex" class="active" title="Modo 1: Colocar vértices con imán (prioriza esquinas 3+ aristas) (V)">
        ● Vértices <span class="kbd">V</span>
      </button>
      <button id="tool-face" title="Modo 2: Clic en tus vértices CAD (2 = Arista, 3-4 = Cara) (F)">
        ⬡ Aristas / Caras <span class="kbd">F</span>
      </button>
      <button id="tool-guide-edge" title="Modo 3: Elegir tu arista CAD y luego 1 arista guía para seguirla, o elegir aristas guía para crear cara (E)">
        🧲 Calcar Guía <span class="kbd">E</span>
      </button>
      <button id="tool-curve" title="Modo 4: Seleccionar una cara CAD y curvarla en NURBS (C)">
        ⌒ Curvar <span class="kbd">C</span>
      </button>
      <button id="tool-select" title="Modo 5: Seleccionar vértices/aristas/caras CAD para mover (G) o borrar (X) (S)">
        ↖ Mover / Borrar <span class="kbd">S</span>
      </button>

      <div class="toolbar-sep"></div>

      <button id="btn-make-face" title="Crear Arista (2 vértices), Cara CAD (3+ vértices), o Cara desde aristas guía (Enter)">
        ✓ Arista / Cara <span class="kbd">Enter</span>
      </button>
      <button id="btn-close-holes" class="warn" title="Detecta y tapa automáticamente todos los agujeros abiertos">
        🩹 Cerrar Agujeros <span id="hole-badge"></span>
      </button>
      <button id="btn-undo" title="Deshacer (Ctrl+Z)">↶</button>
      <button id="btn-redo" title="Rehacer (Ctrl+Shift+Z)">↷</button>
    </div>

    <div class="toolbar-group">
      <button id="btn-export-step" class="primary" title="Exportar sólido/superficie CAD real en formato ISO STEP (.step)">
        ⬇ Exportar .STEP
      </button>
    </div>
  </header>

  <!-- 3D VIEWPORT -->
  <main class="viewport-wrap" id="viewport-wrap">
    <div class="viewport-hud">
      <button data-view="front" title="Vista Frontal (1)">Frente <span class="kbd">1</span></button>
      <button data-view="right" title="Vista Derecha (3)">Derecha <span class="kbd">3</span></button>
      <button data-view="top" title="Vista Superior (7)">Arriba <span class="kbd">7</span></button>
      <button data-view="iso" title="Vista Isométrica">Iso</button>
      <button id="btn-ortho" title="Alternar Perspectiva / Ortográfica (5)">Persp <span class="kbd">5</span></button>
      <button id="btn-frame" title="Encuadrar selección o guía (.)">Encuadrar <span class="kbd">.</span></button>
    </div>
    <div class="view-label-hud" id="view-label-hud">Usuario Perspectiva</div>
    <div class="guide-pill" id="guide-pill">
      <span>🔒 Guía bloqueada (centrada):</span>
      <strong id="guide-name">Cargando…</strong>
    </div>
    <div class="drop-overlay" id="drop-overlay">Soltá tu archivo .STL o .STEP aquí para cargarlo como Guía</div>
    <div class="toast" id="toast"></div>
  </main>

  <!-- RIGHT INSPECTOR -->
  <aside class="inspector">
    <!-- OPACIDADES -->
    <section class="card">
      <div class="card-title">
        <span>Opacidades y Visibilidad</span>
        <span>🔒 Guía no editable</span>
      </div>

      <div class="slider-row">
        <div class="slider-header">
          <label><input type="checkbox" id="chk-guide-vis" checked /> Guía (Referencia)</label>
          <span class="val" id="val-guide-op">48%</span>
        </div>
        <input type="range" id="rng-guide-op" min="0" max="100" value="48" />
      </div>

      <div class="row">
        <label><input type="checkbox" id="chk-guide-wire" checked /> Aristas guía</label>
        <label><input type="checkbox" id="chk-guide-pts" /> Ver vértices guía</label>
      </div>

      <div style="height: 1px; background: var(--border); margin: 2px 0;"></div>

      <div class="slider-row">
        <div class="slider-header">
          <label><input type="checkbox" id="chk-cad-vis" checked /> Caras CAD (Retopo)</label>
          <span class="val" id="val-cad-op">78%</span>
        </div>
        <input type="range" id="rng-cad-op" min="0" max="100" value="78" />
      </div>

      <div class="row">
        <label><input type="checkbox" id="chk-open-edges" checked /> Bordes abiertos</label>
        <label><input type="checkbox" id="chk-grid-vis" checked /> Grilla XY</label>
      </div>
    </section>

    <!-- VERTICES E IMAN -->
    <section class="card">
      <div class="card-title">
        <span>Vértices, Aristas e Imán</span>
      </div>

      <div class="row">
        <label for="inp-vcolor">Color vértices</label>
        <div class="swatches">
          <button class="swatch" data-color="#22d3ee" style="background:#22d3ee" title="Cian"></button>
          <button class="swatch" data-color="#facc15" style="background:#facc15" title="Amarillo"></button>
          <button class="swatch" data-color="#4ade80" style="background:#4ade80" title="Verde neón"></button>
          <button class="swatch" data-color="#f472b6" style="background:#f472b6" title="Magenta"></button>
          <button class="swatch" data-color="#ffffff" style="background:#ffffff" title="Blanco"></button>
          <input type="color" id="inp-vcolor" value="#22d3ee" />
        </div>
      </div>

      <div class="slider-row">
        <div class="slider-header">
          <span>Tamaño de vértices</span>
          <span class="val" id="val-vsize">13 px</span>
        </div>
        <input type="range" id="rng-vsize" min="6" max="26" value="13" />
      </div>

      <div class="row">
        <label><input type="checkbox" id="chk-snap-gvert" checked /> Imán a vértices guía</label>
      </div>
      <div class="row">
        <label><input type="checkbox" id="chk-snap-corners" checked /> Priorizar esquinas (3+ aristas)</label>
      </div>
      <div class="row">
        <label><input type="checkbox" id="chk-snap-gsurf" checked /> Imán a superficie guía</label>
      </div>
      <div class="row">
        <label><input type="checkbox" id="chk-autoclose-quad" checked /> Auto-cerrar cara al 4º vértice</label>
      </div>
      <div class="row">
        <label><input type="checkbox" id="chk-follow-curve" checked /> Aristas siguen curva de la guía</label>
      </div>

      <div class="slider-row">
        <div class="slider-header">
          <span>Radio del imán</span>
          <span class="val" id="val-snap-r">18 px</span>
        </div>
        <input type="range" id="rng-snap-r" min="8" max="36" value="18" />
      </div>
    </section>

    <!-- CALCAR GUIA AYUDA RAPIDA -->
    <section class="card" id="card-trace" style="display:none;">
      <div class="card-title">
        <span>🧲 Modo Calcar Guía (E)</span>
        <span id="trace-badge">Listo</span>
      </div>
      <div class="hint-text" id="trace-hint">
        • <b>Seguir arista guía:</b> hacé clic en una <b>arista tuya CAD</b> y luego clic en la <b>arista guía</b> que querés que copie.<br/>
        • <b>Crear cara desde guía:</b> hacé clic en 1 a 4 <b>aristas de la guía</b> y apretá <b>Enter</b>.
      </div>
      <div class="btn-grid">
        <button id="btn-trace-create" class="success">✓ Crear desde Guía</button>
        <button id="btn-trace-clear">Limpiar selección</button>
      </div>
    </section>

    <!-- CURVAR CARA SELECCIONADA -->
    <section class="card" id="card-curve">
      <div class="card-title">
        <span>Curvar Cara CAD</span>
        <span id="curve-face-badge">Sin selección</span>
      </div>

      <div id="curve-empty" class="hint-text">
        Entrá a <b>Curvar (C)</b> y hacé clic en una cara CAD para abombarla, arquear sus bordes en NURBS o ajustarla a la guía.
      </div>

      <div id="curve-controls" style="display:none; flex-direction:column; gap:8px;">
        <div class="slider-row">
          <div class="slider-header">
            <span>Domo / Centro (mm)</span>
            <span class="val" id="val-dome">0.0 mm</span>
          </div>
          <input type="range" id="rng-dome" min="-25" max="25" step="0.2" value="0" />
        </div>

        <div class="slider-row">
          <div class="slider-header">
            <span>Arco U — bordes opuestos (mm)</span>
            <span class="val" id="val-arch-u">0.0 mm</span>
          </div>
          <input type="range" id="rng-arch-u" min="-25" max="25" step="0.2" value="0" />
        </div>

        <div class="slider-row">
          <div class="slider-header">
            <span>Arco V — bordes opuestos (mm)</span>
            <span class="val" id="val-arch-v">0.0 mm</span>
          </div>
          <input type="range" id="rng-arch-v" min="-25" max="25" step="0.2" value="0" />
        </div>

        <div class="btn-grid">
          <button id="btn-fit-guide" class="success" title="Ajusta automáticamente la curvatura NURBS a la guía">✨ Ajustar a Guía</button>
          <button id="btn-flatten" title="Volver cara a plana">▬ Aplanar</button>
          <button id="btn-flip-normal" title="Invertir orientación de la cara">⇅ Voltear Normal</button>
          <button id="btn-del-face" class="danger" title="Eliminar cara seleccionada (X)">✕ Borrar Cara</button>
        </div>

        <div class="hint-text">
          En <b>Curvar (C)</b> arrastrá el punto rojo (domo) o los amarillos (bordes) directo en 3D.
        </div>
      </div>
    </section>

    <!-- TOPOLOGIA Y ESTADO CAD -->
    <section class="card">
      <div class="card-title">
        <span>Estado B-Rep / STEP</span>
        <button id="btn-clear-cad" style="padding:2px 6px; font-size:10px;">Limpiar CAD</button>
      </div>

      <div class="stat-grid">
        <div class="stat-box">
          <div class="label">Vértices CAD</div>
          <div class="num" id="stat-verts">0</div>
        </div>
        <div class="stat-box">
          <div class="label">Caras CAD</div>
          <div class="num" id="stat-faces">0</div>
        </div>
        <div class="stat-box">
          <div class="label">Caras Curvas NURBS</div>
          <div class="num" id="stat-curved">0</div>
        </div>
        <div class="stat-box">
          <div class="label">Agujeros abiertos</div>
          <div class="num" id="stat-holes">0</div>
        </div>
      </div>

      <div id="solid-pill" class="pill-status empty">Sin caras CAD todavía</div>
    </section>
  </aside>

  <!-- STATUS BAR -->
  <footer class="statusbar">
    <div class="status-left">
      <span class="snap-tag" id="status-snap">Imán listo</span>
      <span id="status-coords">X: 0.00  Y: 0.00  Z: 0.00 mm</span>
      <span id="status-sel"></span>
    </div>
    <div>
      <b>MMB</b> Orbitar · <b>Shift+MMB</b> Pan · <b>V</b> Vértices · <b>F</b> Caras · <b>E</b> Calcar Guía · <b>C</b> Curvar · <b>Doble clic</b> Borrar vértice/arista
    </div>
  </footer>
</div>
`;

// --- Core Instances ---
const model = new CadModel();
const viewportWrap = document.getElementById('viewport-wrap')!;
const toastEl = document.getElementById('toast')!;
const viewLabelHud = document.getElementById('view-label-hud')!;
let toastTimer = 0;

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.classList.add('visible');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove('visible');
  }, 2800);
}

const statusSnapEl = document.getElementById('status-snap')!;
const statusCoordsEl = document.getElementById('status-coords')!;
const statusSelEl = document.getElementById('status-sel')!;

const viewport = new RetopoViewport(viewportWrap, model, {
  onStateChange: () => syncUI(),
  onCameraChange: (projectionLabel: string) => {
    viewLabelHud.textContent = projectionLabel;
  },
  onHoverSnap: (snap: SnapResult | null) => {
    if (!snap) {
      statusSnapEl.textContent =
        viewport.toolMode === 'face'
          ? 'Modo Aristas/Caras: clic en tus vértices CAD'
          : viewport.toolMode === 'guide-edge'
            ? 'Modo Calcar Guía: elegí arista CAD o aristas de la guía'
            : 'Modo inspección';
      return;
    }
    const labels: Record<SnapResult['kind'], string> = {
      'cad-vertex': '● Vértice CAD propio',
      'guide-corner': '★ Imán: Esquina Guía (3+ aristas)',
      'guide-vertex': '◆ Imán: Vértice Guía',
      'guide-surface': '◌ Imán: Superficie Guía',
      plane: '· Plano XY (Z=0)',
    };
    statusSnapEl.textContent = labels[snap.kind];
    statusCoordsEl.textContent = `X: ${snap.pos[0].toFixed(2)}  Y: ${snap.pos[1].toFixed(2)}  Z: ${snap.pos[2].toFixed(2)} mm`;
  },
  onStatusToast: showToast,
});

// --- UI Element References ---
const fileInput = document.getElementById('file-input') as HTMLInputElement;
const guideNameEl = document.getElementById('guide-name')!;
const dropOverlay = document.getElementById('drop-overlay')!;

const toolBtns: Record<ToolMode, HTMLButtonElement> = {
  vertex: document.getElementById('tool-vertex') as HTMLButtonElement,
  face: document.getElementById('tool-face') as HTMLButtonElement,
  'guide-edge': document.getElementById('tool-guide-edge') as HTMLButtonElement,
  curve: document.getElementById('tool-curve') as HTMLButtonElement,
  select: document.getElementById('tool-select') as HTMLButtonElement,
};

const btnMakeFace = document.getElementById('btn-make-face') as HTMLButtonElement;
const btnCloseHoles = document.getElementById('btn-close-holes') as HTMLButtonElement;
const holeBadge = document.getElementById('hole-badge')!;
const btnUndo = document.getElementById('btn-undo') as HTMLButtonElement;
const btnRedo = document.getElementById('btn-redo') as HTMLButtonElement;
const btnExportStep = document.getElementById('btn-export-step') as HTMLButtonElement;
const btnOrtho = document.getElementById('btn-ortho') as HTMLButtonElement;

// Opacities & visibility controls
const chkGuideVis = document.getElementById('chk-guide-vis') as HTMLInputElement;
const rngGuideOp = document.getElementById('rng-guide-op') as HTMLInputElement;
const valGuideOp = document.getElementById('val-guide-op')!;
const chkGuideWire = document.getElementById('chk-guide-wire') as HTMLInputElement;
const chkGuidePts = document.getElementById('chk-guide-pts') as HTMLInputElement;

const chkCadVis = document.getElementById('chk-cad-vis') as HTMLInputElement;
const rngCadOp = document.getElementById('rng-cad-op') as HTMLInputElement;
const valCadOp = document.getElementById('val-cad-op')!;
const chkOpenEdges = document.getElementById('chk-open-edges') as HTMLInputElement;
const chkGridVis = document.getElementById('chk-grid-vis') as HTMLInputElement;

const inpVColor = document.getElementById('inp-vcolor') as HTMLInputElement;
const rngVSize = document.getElementById('rng-vsize') as HTMLInputElement;
const valVSize = document.getElementById('val-vsize')!;
const chkSnapGVert = document.getElementById('chk-snap-gvert') as HTMLInputElement;
const chkSnapCorners = document.getElementById('chk-snap-corners') as HTMLInputElement;
const chkSnapGSurf = document.getElementById('chk-snap-gsurf') as HTMLInputElement;
const chkAutoCloseQuad = document.getElementById('chk-autoclose-quad') as HTMLInputElement;
const chkFollowCurve = document.getElementById('chk-follow-curve') as HTMLInputElement;
const rngSnapR = document.getElementById('rng-snap-r') as HTMLInputElement;
const valSnapR = document.getElementById('val-snap-r')!;

// Trace guide card
const cardTrace = document.getElementById('card-trace')!;
const traceBadge = document.getElementById('trace-badge')!;
const btnTraceCreate = document.getElementById('btn-trace-create') as HTMLButtonElement;

// Curve controls
const cardCurve = document.getElementById('card-curve')!;
const curveFaceBadge = document.getElementById('curve-face-badge')!;
const curveEmpty = document.getElementById('curve-empty')!;
const curveControls = document.getElementById('curve-controls')!;
const rngDome = document.getElementById('rng-dome') as HTMLInputElement;
const valDome = document.getElementById('val-dome')!;
const rngArchU = document.getElementById('rng-arch-u') as HTMLInputElement;
const valArchU = document.getElementById('val-arch-u')!;
const rngArchV = document.getElementById('rng-arch-v') as HTMLInputElement;
const valArchV = document.getElementById('val-arch-v')!;

// Stats
const statVerts = document.getElementById('stat-verts')!;
const statFaces = document.getElementById('stat-faces')!;
const statCurved = document.getElementById('stat-curved')!;
const statHoles = document.getElementById('stat-holes')!;
const solidPill = document.getElementById('solid-pill')!;

let curveSliderUndoArmed = true;

function syncUI(): void {
  for (const [mode, btn] of Object.entries(toolBtns)) {
    btn.classList.toggle('active', viewport.toolMode === mode);
  }

  chkGridVis.checked = viewport.settings.gridVisible;

  const stats = model.analyzeTopology();
  statVerts.textContent = String(stats.vertexCount);
  statFaces.textContent = String(stats.faceCount);
  statCurved.textContent = String(stats.curvedFaceCount);
  statHoles.textContent = String(stats.holeLoops.length);

  holeBadge.textContent = stats.holeLoops.length > 0 ? `(${stats.holeLoops.length})` : '';
  btnCloseHoles.disabled = stats.faceCount === 0;
  btnCloseHoles.className = stats.isWatertight ? 'success' : stats.holeLoops.length > 0 ? 'warn' : '';

  btnUndo.disabled = !model.canUndo();
  btnRedo.disabled = !model.canRedo();
  btnExportStep.disabled = stats.faceCount === 0;

  // Dynamic primary creation button
  if (viewport.toolMode === 'guide-edge') {
    const gcCount = viewport.selectedGuideChainIds.length;
    btnMakeFace.disabled = gcCount === 0;
    if (gcCount === 1) {
      btnMakeFace.innerHTML = `🧲 Copiar Arista <span class="kbd">Enter</span>`;
      btnMakeFace.className = 'success';
    } else if (gcCount >= 2) {
      btnMakeFace.innerHTML = `🧲 Crear Cara (${gcCount}) <span class="kbd">Enter</span>`;
      btnMakeFace.className = 'success';
    } else {
      btnMakeFace.innerHTML = `✓ Crear desde Guía <span class="kbd">Enter</span>`;
      btnMakeFace.className = '';
    }
  } else {
    const selCount =
      viewport.toolMode === 'face'
        ? viewport.faceDraftVertexIds.length
        : viewport.selectedVertexIds.length;
    btnMakeFace.disabled = selCount < 2;
    if (selCount === 2) {
      btnMakeFace.innerHTML = `⌒ Crear Arista <span class="kbd">Enter</span>`;
      btnMakeFace.className = 'success';
    } else if (selCount >= 3) {
      btnMakeFace.innerHTML = `✓ Crear Cara (${selCount}) <span class="kbd">Enter</span>`;
      btnMakeFace.className = 'success';
    } else {
      btnMakeFace.innerHTML = `✓ Arista / Cara <span class="kbd">Enter</span>`;
      btnMakeFace.className = '';
    }
  }

  // Trace Guide card visibility
  if (viewport.toolMode === 'guide-edge') {
    cardTrace.style.display = 'flex';
    cardTrace.classList.add('highlight');
    const gcCount = viewport.selectedGuideChainIds.length;
    if (viewport.selectedCadEdgeKey) {
      traceBadge.textContent = 'Esperando arista guía…';
    } else if (gcCount > 0) {
      traceBadge.textContent = `${gcCount} arista(s) guía`;
    } else {
      traceBadge.textContent = 'Listo';
    }
    btnTraceCreate.disabled = gcCount === 0;
  } else {
    cardTrace.style.display = 'none';
    cardTrace.classList.remove('highlight');
  }

  if (stats.faceCount === 0) {
    solidPill.className = 'pill-status empty';
    solidPill.textContent = 'Sin caras CAD todavía';
  } else if (stats.isWatertight) {
    solidPill.className = 'pill-status solid';
    solidPill.textContent = '✓ Sólido Cerrado (MANIFOLD_SOLID_BREP)';
  } else {
    solidPill.className = 'pill-status surface';
    solidPill.textContent = `Superficie Abierta · ${stats.openEdgeCount} bordes abiertos (${stats.holeLoops.length} agujero${stats.holeLoops.length === 1 ? '' : 's'})`;
  }

  if (viewport.selectedFaceId !== null) {
    statusSelEl.textContent = `Cara CAD #${viewport.selectedFaceId} seleccionada`;
  } else if (viewport.selectedCadEdgeKey !== null) {
    statusSelEl.textContent = `Arista CAD seleccionada`;
  } else if (viewport.toolMode === 'guide-edge' && viewport.selectedGuideChainIds.length > 0) {
    statusSelEl.textContent = `${viewport.selectedGuideChainIds.length} arista(s) guía marcada(s)`;
  } else if (viewport.toolMode === 'face' && viewport.faceDraftVertexIds.length > 0) {
    statusSelEl.textContent = `Marcados: ${viewport.faceDraftVertexIds.length} vértice(s)`;
  } else if (viewport.selectedVertexIds.length > 0) {
    statusSelEl.textContent = `${viewport.selectedVertexIds.length} vértice(s) CAD seleccionado(s)`;
  } else {
    statusSelEl.textContent = '';
  }

  const faceId = viewport.selectedFaceId;
  const metrics = faceId !== null ? model.getFaceCurveMetrics(faceId) : null;
  const face = faceId !== null ? model.faces.get(faceId) : null;

  if (faceId !== null && metrics && face) {
    cardCurve.classList.add('highlight');
    curveEmpty.style.display = 'none';
    curveControls.style.display = 'flex';
    const typeLabel = metrics.isPlanar ? 'Plana (PLANE)' : 'Curva (NURBS)';
    curveFaceBadge.textContent = `Cara #${faceId} · ${typeLabel}`;

    const canCurve = face.vertexIds.length <= 4;
    rngDome.disabled = !canCurve;
    rngArchU.disabled = !canCurve;
    rngArchV.disabled = !canCurve;

    rngDome.value = metrics.domeHeight.toFixed(1);
    valDome.textContent = `${metrics.domeHeight.toFixed(1)} mm`;
    rngArchU.value = metrics.archU.toFixed(1);
    valArchU.textContent = `${metrics.archU.toFixed(1)} mm`;
    rngArchV.value = metrics.archV.toFixed(1);
    valArchV.textContent = `${metrics.archV.toFixed(1)} mm`;
  } else {
    cardCurve.classList.remove('highlight');
    curveEmpty.style.display = 'block';
    curveControls.style.display = 'none';
    curveFaceBadge.textContent = 'Sin selección';
  }

  btnOrtho.innerHTML = `${viewport.cameraCtrl.isOrtho ? 'Orto' : 'Persp'} <span class="kbd">5</span>`;
  viewLabelHud.textContent = viewport.cameraCtrl.projectionLabel;
}

// --- Load Guide (STL / STEP / Demo) ---
async function handleLoadFile(file: File): Promise<void> {
  try {
    showToast(`Cargando y centrando ${file.name}…`);
    const asset = await loadGuideFile(file);
    viewport.setGuideAsset(asset);
    guideNameEl.textContent = `${asset.name} (${asset.cornerVertices.length / 3} esquinas · ${asset.edgeChains.length} aristas)`;
    showToast(`Guía centrada y bloqueada: ${asset.name}`);
  } catch (err) {
    console.error(err);
    showToast(err instanceof Error ? err.message : 'Error al cargar el archivo guía');
  }
}

document.getElementById('btn-load')!.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f) handleLoadFile(f);
  fileInput.value = '';
});

document.getElementById('btn-demo-arch')!.addEventListener('click', () => {
  const demo = createDemoGuide('bracket');
  viewport.setGuideAsset(demo);
  guideNameEl.textContent = demo.name;
  showToast('Guía Demo Arqueada centrada y bloqueada');
});

document.getElementById('btn-demo-dome')!.addEventListener('click', () => {
  const demo = createDemoGuide('domed');
  viewport.setGuideAsset(demo);
  guideNameEl.textContent = demo.name;
  showToast('Guía Demo Domo centrada y bloqueada');
});

viewportWrap.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropOverlay.classList.add('active');
});
viewportWrap.addEventListener('dragleave', () => {
  dropOverlay.classList.remove('active');
});
viewportWrap.addEventListener('drop', (e) => {
  e.preventDefault();
  dropOverlay.classList.remove('active');
  const file = e.dataTransfer?.files?.[0];
  if (file) handleLoadFile(file);
});

// --- Tool Buttons ---
toolBtns.vertex.addEventListener('click', () => {
  viewport.setToolMode('vertex');
  showToast('Modo Vértices: clic sobre la guía (prioriza esquinas 3+ aristas · doble clic borra)');
});
toolBtns.face.addEventListener('click', () => {
  viewport.setToolMode('face');
  showToast('Modo Aristas/Caras: 2 vértices + Enter = Arista · 3-4 vértices = Cara CAD');
});
toolBtns['guide-edge'].addEventListener('click', () => {
  viewport.setToolMode('guide-edge');
  showToast('Modo Calcar Guía: elegí tu arista CAD + 1 arista guía, o marcá aristas guía + Enter para crear Cara');
});
toolBtns.curve.addEventListener('click', () => {
  viewport.setToolMode('curve');
  showToast('Modo Curvar Cara: elegí una cara CAD y arrastrá o usá los sliders');
});
toolBtns.select.addEventListener('click', () => {
  viewport.setToolMode('select');
  showToast('Modo Mover / Borrar: G mover vértice · X o doble clic borrar vértice/arista');
});

btnMakeFace.addEventListener('click', () => viewport.createFaceFromSelection());
btnTraceCreate.addEventListener('click', () => viewport.createFromSelectedGuideChains());
document.getElementById('btn-trace-clear')!.addEventListener('click', () => {
  viewport.selectedGuideChainIds = [];
  viewport.selectedCadEdgeKey = null;
  viewport.rebuildCadVisuals();
  viewport.setToolMode('guide-edge');
});

btnCloseHoles.addEventListener('click', () => {
  const res = model.closeAllHoles();
  viewport.rebuildCadVisuals();
  syncUI();
  if (res.closedCount > 0) {
    showToast(
      `✓ ${res.closedCount} agujero(s) cerrado(s) (+${res.createdFaces} caras) · ${res.isWatertight ? 'Sólido Estanco' : 'Revisar bordes'}`
    );
  } else if (res.isWatertight) {
    showToast('El sólido ya está completamente cerrado (estanco ✓)');
  } else {
    showToast('No se detectaron bucles cerrables automáticamente.');
  }
});

btnUndo.addEventListener('click', () => {
  if (model.undo()) {
    viewport.rebuildCadVisuals();
    syncUI();
  }
});

btnRedo.addEventListener('click', () => {
  if (model.redo()) {
    viewport.rebuildCadVisuals();
    syncUI();
  }
});

document.getElementById('btn-clear-cad')!.addEventListener('click', () => {
  if (model.vertices.size === 0) return;
  model.clear();
  viewport.selectedVertexIds = [];
  viewport.selectedFaceId = null;
  viewport.faceDraftVertexIds = [];
  viewport.selectedCadEdgeKey = null;
  viewport.rebuildCadVisuals();
  syncUI();
  showToast('Capa CAD vaciada (la guía permanece intacta)');
});

// --- Export STEP (.step ISO-10303-21 AP214) ---
btnExportStep.addEventListener('click', () => {
  if (model.faces.size === 0) {
    showToast('Creá al menos una cara CAD antes de exportar.');
    return;
  }
  const guide = viewport.getGuideAsset();
  const baseName = guide
    ? guide.name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40)
    : 'retopo_cad';
  const fileName = `${baseName}_retopo.step`;

  const result = exportModelToStep(model, fileName);
  const blob = new Blob([result.content], { type: 'application/step;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);

  showToast(
    `Exportado ${fileName} (${result.isSolid ? 'Sólido B-Rep' : 'Superficie B-Rep'} · ${result.planarFaces} planas, ${result.curvedFaces} NURBS)`
  );
});

// --- Camera View HUD ---
document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const view = btn.dataset.view as 'front' | 'right' | 'top' | 'iso';
    viewport.cameraCtrl.setViewPreset(view, true);
    syncUI();
  });
});

btnOrtho.addEventListener('click', () => {
  viewport.cameraCtrl.toggleOrtho();
  syncUI();
});

document.getElementById('btn-frame')!.addEventListener('click', () => {
  viewport.frameScene();
});

// --- Visual Opacities, Grid & Vertex Settings ---
chkGuideVis.addEventListener('change', () => {
  viewport.settings.guideVisible = chkGuideVis.checked;
  viewport.applyVisualSettings();
});
rngGuideOp.addEventListener('input', () => {
  const pct = Number(rngGuideOp.value);
  valGuideOp.textContent = `${pct}%`;
  viewport.settings.guideOpacity = pct / 100;
  viewport.applyVisualSettings();
});
chkGuideWire.addEventListener('change', () => {
  viewport.settings.guideWireVisible = chkGuideWire.checked;
  viewport.applyVisualSettings();
});
chkGuidePts.addEventListener('change', () => {
  viewport.settings.guidePointsVisible = chkGuidePts.checked;
  viewport.applyVisualSettings();
});

chkCadVis.addEventListener('change', () => {
  viewport.settings.cadVisible = chkCadVis.checked;
  viewport.applyVisualSettings();
});
rngCadOp.addEventListener('input', () => {
  const pct = Number(rngCadOp.value);
  valCadOp.textContent = `${pct}%`;
  viewport.settings.cadOpacity = pct / 100;
  viewport.applyVisualSettings();
});
chkOpenEdges.addEventListener('change', () => {
  viewport.settings.highlightOpenEdges = chkOpenEdges.checked;
  viewport.applyVisualSettings();
});
chkGridVis.addEventListener('change', () => {
  viewport.setGridVisible(chkGridVis.checked);
});

inpVColor.addEventListener('input', () => {
  viewport.settings.vertexColor = inpVColor.value;
  viewport.applyVisualSettings();
});
document.querySelectorAll<HTMLButtonElement>('.swatch').forEach((sw) => {
  sw.addEventListener('click', () => {
    const col = sw.dataset.color!;
    inpVColor.value = col;
    viewport.settings.vertexColor = col;
    viewport.applyVisualSettings();
  });
});

rngVSize.addEventListener('input', () => {
  const sz = Number(rngVSize.value);
  valVSize.textContent = `${sz} px`;
  viewport.settings.vertexSize = sz;
  viewport.applyVisualSettings();
});
chkSnapGVert.addEventListener('change', () => {
  viewport.settings.snapGuideVertices = chkSnapGVert.checked;
});
chkSnapCorners.addEventListener('change', () => {
  viewport.settings.prioritizeCornerSnap = chkSnapCorners.checked;
});
chkSnapGSurf.addEventListener('change', () => {
  viewport.settings.snapGuideSurface = chkSnapGSurf.checked;
});
chkAutoCloseQuad.addEventListener('change', () => {
  viewport.settings.autoCloseQuad = chkAutoCloseQuad.checked;
});
chkFollowCurve.addEventListener('change', () => {
  viewport.settings.followGuideCurves = chkFollowCurve.checked;
});
rngSnapR.addEventListener('input', () => {
  const r = Number(rngSnapR.value);
  valSnapR.textContent = `${r} px`;
  viewport.settings.snapRadiusPx = r;
});

// --- Curve Face Inspector Handlers ---
const armUndoReset = () => {
  curveSliderUndoArmed = true;
};
rngDome.addEventListener('change', armUndoReset);
rngArchU.addEventListener('change', armUndoReset);
rngArchV.addEventListener('change', armUndoReset);

rngDome.addEventListener('input', () => {
  if (viewport.selectedFaceId === null) return;
  const h = Number(rngDome.value);
  valDome.textContent = `${h.toFixed(1)} mm`;
  model.setFaceDome(viewport.selectedFaceId, h, curveSliderUndoArmed);
  curveSliderUndoArmed = false;
  viewport.rebuildCadVisuals();
  syncUI();
});

const onArchInput = () => {
  if (viewport.selectedFaceId === null) return;
  const u = Number(rngArchU.value);
  const v = Number(rngArchV.value);
  valArchU.textContent = `${u.toFixed(1)} mm`;
  valArchV.textContent = `${v.toFixed(1)} mm`;
  model.setFaceArch(viewport.selectedFaceId, u, v, curveSliderUndoArmed);
  curveSliderUndoArmed = false;
  viewport.rebuildCadVisuals();
  syncUI();
};
rngArchU.addEventListener('input', onArchInput);
rngArchV.addEventListener('input', onArchInput);

document.getElementById('btn-fit-guide')!.addEventListener('click', () => {
  if (viewport.selectedFaceId === null) return;
  const ok = model.fitFaceToGuide(viewport.selectedFaceId, viewport.projectPointToGuide);
  viewport.rebuildCadVisuals();
  syncUI();
  showToast(ok ? 'Curvatura NURBS ajustada a la guía ✓' : 'No se encontró superficie guía cerca de esta cara.');
});

document.getElementById('btn-flatten')!.addEventListener('click', () => {
  if (viewport.selectedFaceId === null) return;
  model.flattenFace(viewport.selectedFaceId, true);
  viewport.rebuildCadVisuals();
  syncUI();
  showToast('Cara aplanada (PLANE)');
});

document.getElementById('btn-flip-normal')!.addEventListener('click', () => {
  if (viewport.selectedFaceId === null) return;
  model.flipFaceNormal(viewport.selectedFaceId);
  viewport.rebuildCadVisuals();
  syncUI();
  showToast('Normal invertida');
});

document.getElementById('btn-del-face')!.addEventListener('click', () => {
  viewport.deleteSelection();
});

// --- Blender-Style Keyboard Shortcuts ---
window.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;

  const key = e.key.toLowerCase();

  if ((e.ctrlKey || e.metaKey) && key === 'z') {
    e.preventDefault();
    if (e.shiftKey) {
      if (model.redo()) {
        viewport.rebuildCadVisuals();
        syncUI();
      }
    } else if (model.undo()) {
      viewport.rebuildCadVisuals();
      syncUI();
    }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && key === 'y') {
    e.preventDefault();
    if (model.redo()) {
      viewport.rebuildCadVisuals();
      syncUI();
    }
    return;
  }

  // Blender Camera Views
  if (e.code === 'Numpad1' || key === '1') {
    viewport.cameraCtrl.setViewPreset(e.ctrlKey ? 'back' : 'front', true);
    syncUI();
    return;
  }
  if (e.code === 'Numpad3' || key === '3') {
    viewport.cameraCtrl.setViewPreset(e.ctrlKey ? 'left' : 'right', true);
    syncUI();
    return;
  }
  if (e.code === 'Numpad7' || key === '7') {
    viewport.cameraCtrl.setViewPreset(e.ctrlKey ? 'bottom' : 'top', true);
    syncUI();
    return;
  }
  if (e.code === 'Numpad5' || key === '5') {
    viewport.cameraCtrl.toggleOrtho();
    syncUI();
    return;
  }
  if (e.code === 'NumpadDecimal' || key === '.' || e.key === 'Home') {
    viewport.frameScene();
    return;
  }

  // Dedicated Modes & Actions
  if (key === 'v') {
    viewport.setToolMode('vertex');
  } else if (key === 'f') {
    if (viewport.toolMode === 'select' && viewport.selectedVertexIds.length >= 2) {
      viewport.createFaceFromSelection();
    } else if (viewport.toolMode === 'face' && viewport.faceDraftVertexIds.length >= 2) {
      viewport.createFaceFromSelection();
    } else {
      viewport.setToolMode('face');
    }
  } else if (key === 'e') {
    viewport.setToolMode('guide-edge');
  } else if (key === 'c') {
    viewport.setToolMode('curve');
  } else if (key === 's') {
    viewport.setToolMode('select');
  } else if (e.key === 'Enter' || e.key === ' ') {
    if (
      (viewport.toolMode === 'guide-edge' && viewport.selectedGuideChainIds.length > 0) ||
      (viewport.toolMode === 'face' && viewport.faceDraftVertexIds.length >= 2) ||
      (viewport.toolMode === 'select' && viewport.selectedVertexIds.length >= 2)
    ) {
      e.preventDefault();
      viewport.createFaceFromSelection();
    }
  } else if (key === 'g' && e.shiftKey) {
    viewport.toggleGrid();
  } else if (key === 'g') {
    if (!viewport.startGrabSelectedVertex()) {
      showToast('Seleccioná 1 vértice CAD (en modo Mover S) para moverlo con G');
    }
  } else if (key === 'x' || e.key === 'Delete' || e.key === 'Backspace') {
    viewport.deleteSelection();
  } else if (key === 'h') {
    viewport.settings.guideVisible = !viewport.settings.guideVisible;
    chkGuideVis.checked = viewport.settings.guideVisible;
    viewport.applyVisualSettings();
    showToast(viewport.settings.guideVisible ? 'Guía visible' : 'Guía oculta');
  } else if (e.key === 'Escape') {
    if (viewport.grabbingVertexId !== null) {
      viewport.cancelGrab();
    } else {
      viewport.selectedVertexIds = [];
      viewport.selectedFaceId = null;
      viewport.faceDraftVertexIds = [];
      viewport.selectedCadEdgeKey = null;
      viewport.selectedGuideChainIds = [];
      viewport.rebuildCadVisuals();
      syncUI();
    }
  }
});

// --- Boot with Demo Guide ---
const initialDemo = createDemoGuide('bracket');
viewport.setGuideAsset(initialDemo);
guideNameEl.textContent = initialDemo.name;
syncUI();
