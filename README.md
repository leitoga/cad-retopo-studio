# CAD Retopo Studio

Herramienta minimalista de **retopología manual en modo CAD (B-Rep / NURBS)** sobre guías `.stl` o `.step` con navegación estilo Blender y exportación real a `.step` (ISO-10303-21 AP214) para **Fusion 360, SolidWorks, SolidCraft, FreeCAD**, etc.

## Funciones principales

- **Guía bloqueada (`.stl` / `.step`):** se carga como referencia visual con imán a vértices y superficie, pero **nunca se puede seleccionar ni editar**.
- **Modos separados y claros:**
  - `V` — **Poner Vértices:** crea vértices CAD imantados a la guía.
  - `F` — **Crear Caras:** une tus vértices CAD para generar caras B-Rep reales.
  - `C` — **Curvar Cara:** selecciona una cara CAD y la curva en NURBS (Domo, Arco U/V, arrastrando puntos 3D o con *Ajustar a Guía*).
  - `S` — **Mover / Borrar:** selecciona vértices (`G` mover con imán) o caras (`X` borrar).
- **Opacidades independientes** de la guía y de las caras CAD + **color y tamaño personalizable de vértices**.
- **Navegación estilo Blender (Z-Up)** con **Gizmo 3D interactivo** (ejes X/Y/Z, Zoom, Pan, Persp/Orto, Encuadrar y opciones).
- **Cerrar Agujeros** automático + **Exportar `.STEP` real** (`MANIFOLD_SOLID_BREP` cuando está cerrado, `SHELL_BASED_SURFACE_MODEL` si es superficie abierta).

## Usar en Kubuntu / Linux (AppImage)

Descargá el archivo `CAD-Retopo-Studio-0.1.0-x86_64.AppImage` desde la pestaña **Releases** de este repositorio y ejecutalo:

```bash
chmod +x CAD-Retopo-Studio-0.1.0-x86_64.AppImage
./CAD-Retopo-Studio-0.1.0-x86_64.AppImage
```

*(Si en Kubuntu 24.04+ te pide `--no-sandbox` por AppArmor, ejecutalo con `./CAD-Retopo-Studio-0.1.0-x86_64.AppImage --no-sandbox`).*

## Desarrollo local

```bash
npm install
npm run dev        # Modo web en http://localhost:5190
npm run appimage   # Compila el .AppImage en release/
```
