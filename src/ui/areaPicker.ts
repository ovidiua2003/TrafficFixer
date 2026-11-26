import type { MvtLayer } from '../services/mvt';
import { lonLatToTile, loadTileLayers, roadTags, TILE_ZOOM, tileToLonLat } from '../services/tileSource';

/**
 * 2D map preview drawn from the same vector tiles the game uses, with a
 * square showing the play area. Drag to move the square's centre.
 */

export interface AreaSelection {
  lat: number;
  lon: number;
  sizeM: number;
}

export interface AreaPicker {
  setCenter(lat: number, lon: number): void;
  setSize(sizeM: number): void;
  selection(): AreaSelection;
  destroy(): void;
}

const EXTENT = 4096;
const VIEW_SPAN_M = 3600;
const EARTH_CIRCUMFERENCE_M = 40_075_016.686;

const MAJOR = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);

export function createAreaPicker(container: HTMLElement, initialSizeM: number): AreaPicker {
  const canvas = document.createElement('canvas');
  canvas.className = 'area-picker__canvas';
  canvas.setAttribute('aria-label', 'Map preview. Drag to move the play area.');
  const status = document.createElement('div');
  status.className = 'area-picker__status';
  container.append(canvas, status);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is not available.');

  // Centre in global z14 tile units (tile index * EXTENT + pixel).
  let centerGx = 0;
  let centerGy = 0;
  let sizeM = initialSizeM;
  let destroyed = false;
  const loaded = new Map<string, Map<string, MvtLayer>>();
  const pending = new Set<string>();
  let failed = 0;

  function metersPerUnit(): number {
    const { lat } = tileToLonLat(centerGx / EXTENT, centerGy / EXTENT, TILE_ZOOM);
    return (EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180)) / (2 ** TILE_ZOOM * EXTENT);
  }

  function unitsPerPx(): number {
    return VIEW_SPAN_M / metersPerUnit() / canvas.clientWidth;
  }

  function requestTiles(): void {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const upp = unitsPerPx();
    const x0 = Math.floor((centerGx - (w / 2) * upp) / EXTENT);
    const x1 = Math.floor((centerGx + (w / 2) * upp) / EXTENT);
    const y0 = Math.floor((centerGy - (h / 2) * upp) / EXTENT);
    const y1 = Math.floor((centerGy + (h / 2) * upp) / EXTENT);
    for (let x = x0; x <= x1; x += 1) {
      for (let y = y0; y <= y1; y += 1) {
        const key = `${x}/${y}`;
        if (loaded.has(key) || pending.has(key)) continue;
        pending.add(key);
        loadTileLayers({ x, y })
          .then((layers) => {
            loaded.set(key, layers);
          })
          .catch(() => {
            failed += 1;
          })
          .finally(() => {
            pending.delete(key);
            if (!destroyed) draw();
          });
      }
    }
  }

  function draw(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx!.fillStyle = '#eef2f6';
    ctx!.fillRect(0, 0, w, h);

    const upp = unitsPerPx();
    const toPx = (tileX: number, tileY: number, p: { x: number; y: number }, extent: number): [number, number] => [
      w / 2 + (tileX * EXTENT + (p.x / extent) * EXTENT - centerGx) / upp,
      h / 2 + (tileY * EXTENT + (p.y / extent) * EXTENT - centerGy) / upp,
    ];

    for (const [key, layers] of loaded) {
      const [tx, ty] = key.split('/').map(Number);
      const buildings = layers.get('building');
      if (buildings) {
        ctx!.fillStyle = '#cbd5e1';
        for (const feature of buildings.features) {
          ctx!.beginPath();
          for (const ring of feature.geometry) {
            ring.forEach((p, i) => {
              const [x, y] = toPx(tx, ty, p, buildings.extent);
              if (i === 0) ctx!.moveTo(x, y);
              else ctx!.lineTo(x, y);
            });
            ctx!.closePath();
          }
          ctx!.fill('evenodd');
        }
      }
      const roads = layers.get('transportation');
      if (roads) {
        for (const pass of ['minor', 'major'] as const) {
          for (const feature of roads.features) {
            const mapped = roadTags(feature.properties);
            if (!mapped) continue;
            const highway = mapped.tags.highway ?? '';
            const isMajor = MAJOR.has(highway.replace('_link', ''));
            if ((pass === 'major') !== isMajor) continue;
            const isPath = ['footway', 'path', 'cycleway', 'steps', 'pedestrian', 'track', 'bridleway'].includes(highway);
            ctx!.strokeStyle = isMajor ? '#475569' : isPath ? '#d6dce4' : '#94a3b8';
            ctx!.lineWidth = isMajor ? 3 : isPath ? 1 : 1.6;
            ctx!.lineCap = 'round';
            for (const line of feature.geometry) {
              ctx!.beginPath();
              line.forEach((p, i) => {
                const [x, y] = toPx(tx, ty, p, roads.extent);
                if (i === 0) ctx!.moveTo(x, y);
                else ctx!.lineTo(x, y);
              });
              ctx!.stroke();
            }
          }
        }
      }
    }

    // Play area: dim the outside, outline the square.
    const side = sizeM / metersPerUnit() / upp;
    const left = w / 2 - side / 2;
    const top = h / 2 - side / 2;
    ctx!.fillStyle = 'rgba(15, 23, 42, 0.28)';
    ctx!.beginPath();
    ctx!.rect(0, 0, w, h);
    ctx!.rect(left, top, side, side);
    ctx!.fill('evenodd');
    ctx!.strokeStyle = '#2563eb';
    ctx!.lineWidth = 2.5;
    ctx!.strokeRect(left, top, side, side);

    status.textContent =
      pending.size > 0
        ? 'Loading map preview…'
        : loaded.size === 0 && failed > 0
          ? 'Map preview unavailable. You can still start here.'
          : '';
  }

  // Dragging moves the map under the fixed square.
  let drag: { x: number; y: number; gx: number; gy: number } | null = null;
  canvas.addEventListener('pointerdown', (event) => {
    drag = { x: event.clientX, y: event.clientY, gx: centerGx, gy: centerGy };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const upp = unitsPerPx();
    centerGx = drag.gx - (event.clientX - drag.x) * upp;
    centerGy = drag.gy - (event.clientY - drag.y) * upp;
    draw();
  });
  const endDrag = (): void => {
    if (drag) {
      drag = null;
      requestTiles();
    }
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  const resizeObserver = new ResizeObserver(() => {
    requestTiles();
    draw();
  });
  resizeObserver.observe(canvas);

  return {
    setCenter(lat, lon) {
      const t = lonLatToTile(lon, lat, TILE_ZOOM);
      centerGx = t.x * EXTENT;
      centerGy = t.y * EXTENT;
      requestTiles();
      draw();
    },
    setSize(next) {
      sizeM = next;
      draw();
    },
    selection() {
      const { lat, lon } = tileToLonLat(centerGx / EXTENT, centerGy / EXTENT, TILE_ZOOM);
      return { lat, lon, sizeM };
    },
    destroy() {
      destroyed = true;
      resizeObserver.disconnect();
      canvas.remove();
      status.remove();
    },
  };
}
