// Overpass, drawn after the US highway sign alphabet; bundled so it works offline and loads with the game.
import '@fontsource/overpass/latin-400.css';
import '@fontsource/overpass/latin-600.css';
import '@fontsource/overpass/latin-800.css';
import './styles.css';

import * as THREE from 'three';
import { MapControls } from 'three/examples/jsm/controls/MapControls.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { createProjection, type LocalPoint, type Projection } from './geo/projection';
import { createMeshBuffers, pushArrows, pushRibbon, type Rgb } from './geo/ribbon';
import {
  createEnvironmentFromData,
  disposeEnvironment,
  removeBuildings,
  replaceRoads,
  type EnvironmentBundle,
} from './services/environment';
import { bboxAround, fetchMapFromTiles } from './services/tileSource';
import { readSave, readSaveSummary, writeSave, type GameLocation, type GameScoring } from './services/saveGame';
import { loadSettings, saveSettings, type Settings } from './services/settings';
import { createMenu } from './ui/menu';
import {
  buildRoadIndex,
  findNearestRoad,
  PLAYER_BUILT_TAG,
  sectionNodeRange,
  wayPolyline,
  type RoadHit,
  type RoadIndex,
} from './services/roadEditing';
import { isDrivableWay, PARKING_STREETS, SPEED_PRESETS_KMH, wayDirection, wayLanesPerDirection, wayspeedKmh, type Direction } from './services/roadGraph';
import { createSampleMap } from './services/sampleMap';
import { placesFromMap } from './sim/places';
import { packRoads, type PackedRoads } from './services/roadPayload';
import { ACHIEVEMENTS, recordTownPlayed, unlockAchievement, unlockedAchievements } from './game/achievements';
import { dailyChallenge, dailyResults, dailyStreak, DAILY_VEHICLES, recordDaily } from './game/daily';
import { applyEdit, crossingAt, pathLength, replayEdits, resizeQuote, roadQuote, xz, type EditOp, type EditResult } from './game/edits';
import { decodeShare, encodeShare, SHARE_PREFIX, type SharedFix } from './game/share';
import { circlePoints, MAX_ROUNDABOUT_RADIUS, MIN_ROUNDABOUT_RADIUS, ROUNDABOUT_TAG } from './game/roundabout';
import { roadKindName } from './ui/roadNames';
import { desktop, shareLink } from './services/desktop';
import { bearingDiff, bearingOf, CROSSING_TAG, PARKING_TAG, parseSigns, SIGN_NAMES, SIGNS_TAG, signsAt, STREET_SIGN_NAMES, type CrossingKind, type ParkingRule, type SignCode, type StreetSignCode } from './game/signs';
import { GREEN_TAG } from './types/graph';
import { daylightAt, hex } from './scene/daylight';
import { createConfirm } from './ui/confirm';
import { signImage } from './ui/signArt';
import { createResultCard } from './ui/resultCard';
import { createTutorial, tutorialDone } from './ui/tutorial';
import { noteUserGesture, setSoundEnabled, sounds } from './ui/sound';
import { combineMetrics } from './sim/metrics';
import {
  COSTS,
  formatMoney,
  GOALS,
  goalsMet,
  junctionChangeCost,
  residentMood,
  START_BUDGET,
  DIFFICULTIES,
  priceIn,
  type Difficulty,
  starsFor,
  starTargets,
  type ControlCode,
  type GoalId,
} from './game/rules';
import { SNAPSHOT_STRIDE } from './sim/trafficEngine';
import { PED_STRIDE } from './types/graph';
import { buildStreetLife, createPedestrianMesh, updatePedestrians } from './scene/streetLife';
import type { EvaluationRequest, GraphSummary, TownLife, LiveStats, TrafficMetrics, WorkerRequest, WorkerResponse } from './types/graph';
import type { MapData } from './types/osm';
import { createHud } from './ui/hud';
import { createScorePanel } from './ui/scorePanel';
import { createToolsUi, type Tool } from './ui/tools';

const MAX_VEHICLES = 5000;
const AUTOSAVE_DELAY_MS = 1500;
/** Very high on purpose: the game is about fixing traffic with what is already built. */
const CAR_Y = 0;
const CURVE_SAMPLE_SPACING_M = 8;
const MIN_ROAD_LENGTH_M = 10;
const CLICK_TOLERANCE_PX = 6;
const UNDO_LIMIT = 30;
const SCORING_SEED = 20261124;
/** ?map=sample or ?map=stress: test towns with every tool open. */
const DEV_MAP = new URLSearchParams(window.location.search).get('map');

// ---------------------------------------------------------------- DOM + HUD

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) {
  throw new Error('App root element not found.');
}
app.innerHTML = '<div id="viewport"></div>';
const viewport = app.querySelector<HTMLDivElement>('#viewport');
if (!viewport) {
  throw new Error('Viewport element not found.');
}
const hud = createHud(app, { onMenu: () => openPauseMenu() });

window.addEventListener('error', (event) => hud.setStatus(`Error: ${event.message}`, 'error'));
window.addEventListener('unhandledrejection', (event) => hud.setStatus(`Error: ${String(event.reason)}`, 'error'));

function flash(message: string, kind: 'info' | 'error' = 'info', ms = 3500): void {
  hud.setStatus(message, kind);
  if (kind === 'error') sounds.error();
  window.setTimeout(() => hud.clearStatus(), ms);
}

// ---------------------------------------------------------------- Scene

const scene = new THREE.Scene();
// No scene background: the canvas is transparent and the page's CSS gradient is the sky.
const HORIZON = new THREE.Color(0xe6ecee);
scene.fog = new THREE.Fog(HORIZON, 2000, 6000);

const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 1, 5000);
camera.position.set(0, 400, 400);

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setClearColor(0x000000, 0);
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.shadowMap.type = THREE.PCFShadowMap; // PCFSoftShadowMap was removed in r18x
// The town only changes on edits, so shadows are re-rendered on demand, not every frame.
renderer.shadowMap.autoUpdate = false;
let settings: Settings = loadSettings();
/**
 * Resolution follows the frame rate: when frames get slow (a big town filling
 * the screen when zoomed in), render fewer pixels; when there is headroom
 * again, go back up to the sharpest the graphics setting allows.
 */
const resolution = { cap: 1, ratio: 1, min: 0.75, slowMs: 0, fastMs: 0, frameMs: 16, last: 0, failedAt: 0, failedRatio: Infinity };
function setResolution(ratio: number): void {
  resolution.ratio = ratio;
  renderer.setPixelRatio(ratio);
  renderer.setSize(window.innerWidth, window.innerHeight);
}
function adaptResolution(now: number): void {
  const r = resolution;
  const gap = now - r.last;
  r.last = now;
  if (gap <= 0 || gap > 250) return; // first frame, or the tab was hidden
  r.frameMs = r.frameMs * 0.9 + gap * 0.1;
  if (r.frameMs > 24) {
    r.slowMs += gap;
    r.fastMs = 0;
  } else if (r.frameMs < 13) {
    r.fastMs += gap;
    r.slowMs = 0;
  } else {
    r.slowMs = 0;
    r.fastMs = 0;
  }
  if (r.slowMs > 1500 && r.ratio > r.min) {
    r.failedAt = now;
    r.failedRatio = r.ratio;
    setResolution(Math.max(r.min, r.ratio - 0.25));
    r.slowMs = 0;
  } else if (r.fastMs > 4000 && r.ratio < r.cap) {
    const next = Math.min(r.cap, r.ratio + 0.25);
    // Don't keep going back up to a resolution that was too slow a moment ago.
    if (next < r.failedRatio || now - r.failedAt > 30_000) setResolution(next);
    r.fastMs = 0;
  }
}

function applyGraphics(): void {
  const high = settings.graphics === 'high';
  resolution.cap = Math.min(window.devicePixelRatio, high ? 2 : 1);
  resolution.min = Math.min(resolution.cap, 0.75);
  resolution.failedRatio = Infinity;
  setResolution(resolution.cap);
  if (renderer.shadowMap.enabled !== high) {
    renderer.shadowMap.enabled = high;
    // Materials compile differently with shadows on or off.
    scene.traverse((object) => {
      const material = (object as THREE.Mesh).material;
      if (Array.isArray(material)) material.forEach((m) => (m.needsUpdate = true));
      else if (material) material.needsUpdate = true;
    });
  }
  refreshShadows();
}

function refreshShadows(): void {
  renderer.shadowMap.needsUpdate = true;
}
renderer.setSize(window.innerWidth, window.innerHeight);
viewport.appendChild(renderer.domElement);
const controls = new MapControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI / 2.2;
controls.minDistance = 20;

// Daylight: a cool sky fill and a warm low-ish sun from the south-east for readable shadows.
const hemiLight = new THREE.HemisphereLight(0xdde8f4, 0xbab49e, 1.5);
scene.add(hemiLight);
const sun = new THREE.DirectionalLight(0xfff1dc, 2.1);
sun.castShadow = true;
// The shadow map covers the whole town: a big one keeps building shadows crisp.
const SHADOW_MAP_SIZE = Math.min(4096, renderer.capabilities.maxTextureSize);
sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
sun.shadow.bias = -0.0003;
sun.shadow.normalBias = 0.4;
sun.shadow.radius = 1.5; // a little softening at the edges with PCF
scene.add(sun, sun.target);
/** Towards the sun; moves with the time of day (see applyDaylight). */
const sunDirection = new THREE.Vector3(0.45, 1, 0.6).normalize();
const shadowDirection = sunDirection.clone();
const mapCenter = new THREE.Vector3();
let shadowRadius = 500;

function placeSun(): void {
  sun.target.position.copy(mapCenter);
  sun.position.copy(mapCenter).addScaledVector(sunDirection, shadowRadius * 2);
  shadowDirection.copy(sunDirection);
  refreshShadows();
}

/** Light, sky and fog for an hour of the day (game clock). */
function applyDaylight(hour: number): void {
  const d = daylightAt(hour);
  sun.color.setHex(d.sunColor);
  sun.intensity = d.sunIntensity;
  hemiLight.color.setHex(d.skyColor);
  hemiLight.groundColor.setHex(d.groundColor);
  hemiLight.intensity = d.hemiIntensity;
  sunDirection.set(...d.sun);
  // Shadows are rendered on demand: only redo them once the sun has moved a little.
  if (sunDirection.angleTo(shadowDirection) > 0.03) placeSun();
  const root = document.documentElement.style;
  root.setProperty('--sky-top', hex(d.skyTop));
  root.setProperty('--sky-bottom', hex(d.skyBottom));
  (scene.fog as THREE.Fog).color.setHex(d.skyBottom);
}

/** The game clock starts at 07:00. */
const CLOCK_START_HOUR = 7;
/** Debug: lighting held at a fixed hour. */
let daylightHold: number | null = null;

// Unit plane, scaled to the map once it loads.
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(1, 1),
  new THREE.MeshLambertMaterial({ color: 0xdfe4d3 }),
);
ground.receiveShadow = true;
ground.rotation.x = -Math.PI / 2;
ground.position.y = -0.05;
ground.name = 'ground';
scene.add(ground);

// ---------------------------------------------------------------- Vehicles

/** A car is a body plus a cabin, merged so all cars stay one instanced draw call. */
function carGeometry(): THREE.BufferGeometry {
  const body = new THREE.BoxGeometry(1.8, 0.75, 4.2).translate(0, 0.45, 0);
  const cabin = new THREE.BoxGeometry(1.55, 0.6, 2.1).translate(0, 1.1, -0.25);
  const merged = mergeGeometries([body, cabin], false) ?? body;
  body.dispose();
  cabin.dispose();
  return merged;
}
const carMesh = new THREE.InstancedMesh(
  carGeometry(),
  new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 0.55, metalness: 0.15 }),
  MAX_VEHICLES,
);
carMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_VEHICLES * 3), 3);
carMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
/** Everyday car paints; each car keeps its colour (picked by its id). */
const CAR_PAINTS = [0xf4f5ef, 0xc8cdd4, 0x3a3f47, 0x3d6fb4, 0xb8413a, 0x5d7f5a, 0xe9e2d0, 0x23262b].map((hex) => new THREE.Color(hex));
/** With the jam map on, cars show their state instead: moving, slow, stopped. */
const CAR_STATE_COLORS = [new THREE.Color(0x3ccb84), new THREE.Color(0xf5a524), new THREE.Color(0xef5350)];
carMesh.name = 'vehicles';
carMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
carMesh.count = 0; // only live vehicles are drawn
carMesh.frustumCulled = false; // instances span the whole map; the base box would cull them wrongly
scene.add(carMesh);

let vehicleCount = 0;
applyGraphics();

// ---------------------------------------------------------------- Town life (parked cars, crossings, pedestrians)

const MAX_PEDESTRIANS = 800;
const pedestrianMesh = createPedestrianMesh(MAX_PEDESTRIANS);
scene.add(pedestrianMesh);
const parkedCarGeometry = carGeometry();
let streetLifeGroup: THREE.Group | null = null;

/** Rebuild parked cars, zebra stripes and street signs for the current map and game. */
function refreshStreetLife(): void {
  if (streetLifeGroup) {
    scene.remove(streetLifeGroup);
    streetLifeGroup.traverse((object: THREE.Object3D) => {
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh && mesh.geometry !== parkedCarGeometry) mesh.geometry.dispose();
      if (mesh.isMesh) (mesh.material as THREE.Material).dispose();
    });
    streetLifeGroup = null;
  }
  if (!currentMapData || !currentProjection) return;
  const townLife = gameActive || scoring ? life() : {};
  streetLifeGroup = buildStreetLife(currentMapData, currentProjection, townLife, {
    carGeometry: parkedCarGeometry,
    carPaints: CAR_PAINTS,
    signMaterial: (code) => signMaterial(code),
  });
  scene.add(streetLifeGroup);
  if (!townLife.pedestrians) pedestrianMesh.count = 0;
}

/** Write x, z, yaw snapshots straight into the instance matrices (no allocations). */
/**
 * Smooth car motion. The simulation steps every 0.1 simulated seconds, so at
 * 1x speed raw snapshots would move cars ten times a second. We keep the last
 * two snapshots and draw cars between them, matched by vehicle id; drawing one
 * snapshot behind is invisible and removes the stutter.
 */
const carFrames = {
  prev: new Float32Array(0) as Float32Array<ArrayBufferLike>,
  prevCount: 0,
  next: new Float32Array(0) as Float32Array<ArrayBufferLike>,
  nextCount: 0,
  /** Wall-clock time the newer snapshot arrived, and how long until the following one is due. */
  arrivedAt: 0,
  intervalMs: 0,
  /** prev snapshot offset per vehicle id, valid where prevStamp[id] === stamp. */
  prevIndex: new Int32Array(0),
  prevStamp: new Uint32Array(0),
  stamp: 0,
  nextTime: 0,
  done: true,
};
/** Cars that moved further than this between snapshots started a new trip: jump, don't glide. */
const CAR_TELEPORT_M = 25;

function receiveVehicleSnapshot(data: Float32Array, written: number, simTime: number, now: number): void {
  const f = carFrames;
  const count = Math.min(written, Math.floor(data.length / SNAPSHOT_STRIDE), MAX_VEHICLES);
  const lastTime = f.nextTime;
  f.prev = f.next;
  f.prevCount = f.nextCount;
  f.next = data;
  f.nextCount = count;
  f.nextTime = simTime;
  const simGap = simTime - lastTime;
  // Expected wall time to the next snapshot; too long or backwards (new network, pause) means snap.
  f.intervalMs = simGap > 0 && simSpeed > 0 ? Math.min(400, (simGap / simSpeed) * 1000) : 0;
  f.arrivedAt = now;
  f.stamp = (f.stamp + 1) >>> 0;
  let maxId = 0;
  for (let i = 0; i < f.prevCount; i += 1) maxId = Math.max(maxId, f.prev[i * SNAPSHOT_STRIDE + 4]);
  if (f.prevIndex.length <= maxId) {
    f.prevIndex = new Int32Array(maxId * 2 + 64);
    f.prevStamp = new Uint32Array(maxId * 2 + 64);
  }
  for (let i = 0; i < f.prevCount; i += 1) {
    const id = f.prev[i * SNAPSHOT_STRIDE + 4];
    f.prevIndex[id] = i * SNAPSHOT_STRIDE;
    f.prevStamp[id] = f.stamp;
  }
  f.done = false;
  colorCars();
  carMesh.count = count;
  vehicleCount = count;
  drawCars(now);
}

/** Paint (or jam-map state colour) per car; changes only with a new snapshot or the jam map toggle. */
function colorCars(): void {
  const data = carFrames.next;
  const colors = (carMesh.instanceColor as THREE.InstancedBufferAttribute).array as Float32Array;
  for (let index = 0; index < carFrames.nextCount; index += 1) {
    const o = index * SNAPSHOT_STRIDE;
    const state = data[o + 3];
    const color = jamMapVisible && state > 0 ? CAR_STATE_COLORS[state] : CAR_PAINTS[data[o + 4] % CAR_PAINTS.length];
    colors[index * 3] = color.r;
    colors[index * 3 + 1] = color.g;
    colors[index * 3 + 2] = color.b;
  }
  (carMesh.instanceColor as THREE.InstancedBufferAttribute).needsUpdate = true;
}

/** Place every car between its previous and newest snapshot position. Called each frame. */
function drawCars(now: number): void {
  const f = carFrames;
  if (f.done) return;
  const alpha = f.intervalMs > 0 ? Math.min(1, (now - f.arrivedAt) / f.intervalMs) : 1;
  const m = carMesh.instanceMatrix.array as Float32Array;
  const data = f.next;
  for (let index = 0; index < f.nextCount; index += 1) {
    const o = index * SNAPSHOT_STRIDE;
    let x = data[o];
    let z = data[o + 1];
    let yaw = data[o + 2];
    const id = data[o + 4];
    if (alpha < 1 && f.prevStamp[id] === f.stamp) {
      const p = f.prevIndex[id];
      const px = f.prev[p];
      const pz = f.prev[p + 1];
      if (Math.abs(x - px) + Math.abs(z - pz) < CAR_TELEPORT_M) {
        x = px + (x - px) * alpha;
        z = pz + (z - pz) * alpha;
        let turn = yaw - f.prev[p + 2];
        turn -= Math.round(turn / (Math.PI * 2)) * Math.PI * 2; // shortest way round
        yaw = f.prev[p + 2] + turn * alpha;
      }
    }
    const k = index * 16;
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    m[k] = c;
    m[k + 1] = 0;
    m[k + 2] = -s;
    m[k + 3] = 0;
    m[k + 4] = 0;
    m[k + 5] = 1;
    m[k + 6] = 0;
    m[k + 7] = 0;
    m[k + 8] = s;
    m[k + 9] = 0;
    m[k + 10] = c;
    m[k + 11] = 0;
    m[k + 12] = x;
    m[k + 13] = CAR_Y;
    m[k + 14] = z;
    m[k + 15] = 1;
  }
  carMesh.instanceMatrix.needsUpdate = true;
  if (alpha >= 1) f.done = true;
}

// ---------------------------------------------------------------- Editing overlays

function overlayMaterial(opacity: number): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

function createOverlay(name: string, material: THREE.Material): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
  mesh.name = name;
  mesh.renderOrder = 2;
  mesh.visible = false;
  scene.add(mesh);
  return mesh;
}

const previewOverlay = createOverlay('road-preview', overlayMaterial(0.8));
const hoverOverlay = createOverlay('road-hover', overlayMaterial(0.5));
const selectionOverlay = createOverlay('road-selection', overlayMaterial(0.9));

function rgb(hex: number): Rgb {
  const color = new THREE.Color(hex);
  return [color.r, color.g, color.b];
}
const COLORS = {
  snapped: rgb(0x2563eb),
  free: rgb(0x64748b),
  hover: rgb(0x60a5fa),
  selected: rgb(0xf59e0b),
  arrow: rgb(0x1e293b),
};

const snapMarker = new THREE.Mesh(
  new THREE.RingGeometry(0.6, 1, 32),
  new THREE.MeshBasicMaterial({ color: 0x2563eb, transparent: true, opacity: 0.9, depthWrite: false }),
);
snapMarker.rotation.x = -Math.PI / 2;
snapMarker.renderOrder = 3;
snapMarker.visible = false;
scene.add(snapMarker);

/** Ring around the selected junction. */
const junctionMarker = new THREE.Mesh(
  new THREE.RingGeometry(0.78, 1, 40),
  new THREE.MeshBasicMaterial({ color: 0xffc93c, transparent: true, opacity: 0.95, depthWrite: false }),
);
junctionMarker.rotation.x = -Math.PI / 2;
junctionMarker.renderOrder = 3;
junctionMarker.visible = false;
scene.add(junctionMarker);

// Signposts: each sign stands at the side of its road, a little before the junction.
const signGroup = new THREE.Group();
signGroup.name = 'signs';
scene.add(signGroup);
const signMaterials = new Map<SignCode | StreetSignCode, THREE.SpriteMaterial>();
function signMaterial(code: SignCode | StreetSignCode): THREE.SpriteMaterial {
  let material = signMaterials.get(code);
  if (!material) {
    const texture = new THREE.Texture();
    texture.colorSpace = THREE.SRGBColorSpace;
    void signImage(code).then((image) => {
      texture.image = image;
      texture.needsUpdate = true;
    });
    material = new THREE.SpriteMaterial({ map: texture, transparent: true });
    signMaterials.set(code, material);
  }
  return material;
}
/** Metres: sign size, distance back from the junction, and out to the side of the road. */
const SIGN_SIZE = 5;
const SIGN_BACK = 11;
const SIGN_SIDE = 6;

function refreshSignSprites(): void {
  signGroup.clear();
  if (!currentMapData || !currentProjection) return;
  for (const node of currentMapData.nodes) {
    const arms = parseSigns(node.tags?.[SIGNS_TAG]);
    if (!arms.length) continue;
    const c = currentProjection.toLocal(node.lat, node.lon);
    for (const arm of arms) {
      const rad = (arm.bearing * Math.PI) / 180;
      const dir = { x: Math.sin(rad), z: -Math.cos(rad) };
      // Traffic arrives heading -dir; its right-hand side is (dir.z, -dir.x).
      const x = c.x + dir.x * SIGN_BACK + dir.z * SIGN_SIDE;
      const z = c.z + dir.z * SIGN_BACK - dir.x * SIGN_SIDE;
      // Several signs stand one behind the other along the road, so all show from above.
      arm.signs.forEach((code, k) => {
        const sprite = new THREE.Sprite(signMaterial(code));
        const back = k * SIGN_SIZE * 1.15;
        sprite.position.set(x + dir.x * back, 2.6, z + dir.z * back);
        sprite.scale.set(SIGN_SIZE, SIGN_SIZE, 1);
        sprite.renderOrder = 4;
        signGroup.add(sprite);
      });
    }
  }
}

/** Show a highlighted ribbon along `points` (with direction arrows for one-way roads), or hide it. */
function setOverlay(
  mesh: THREE.Mesh,
  points: LocalPoint[] | null,
  color: Rgb,
  width = 8,
  arrows: Direction = 'both',
): void {
  mesh.geometry.dispose();
  mesh.geometry = new THREE.BufferGeometry();
  mesh.visible = Boolean(points && points.length >= 2);
  if (!points || points.length < 2) {
    return;
  }
  const out = createMeshBuffers();
  pushRibbon(out, points, width, 0.5, color);
  if (arrows !== 'both') {
    pushArrows(out, points, arrows === 'forward' ? 1 : -1, 0.55, width * 0.75, 15, COLORS.arrow);
  }
  mesh.geometry.setAttribute('position', new THREE.Float32BufferAttribute(out.positions, 3));
  mesh.geometry.setAttribute('color', new THREE.Float32BufferAttribute(out.colors, 3));
}

/** Smooth control points into a road path: straight for 2 points, centripetal Catmull-Rom otherwise. */
function smoothPath(controlPoints: LocalPoint[]): LocalPoint[] {
  if (controlPoints.length <= 2) {
    return controlPoints.map((p) => ({ ...p }));
  }
  const curve = new THREE.CatmullRomCurve3(
    controlPoints.map((p) => new THREE.Vector3(p.x, 0, p.z)),
    false,
    'centripetal',
  );
  const samples = Math.max(2, Math.ceil(curve.getLength() / CURVE_SAMPLE_SPACING_M));
  return curve.getSpacedPoints(samples).map((v) => ({ x: v.x, z: v.z }));
}


// ---------------------------------------------------------------- State

let currentMapData: MapData | null = null;
let currentProjection: Projection | null = null;
let currentEnvironment: EnvironmentBundle | null = null;
let roadIndex: RoadIndex | null = null;
let graphSummary: GraphSummary | null = null;
let budgetSpent = 0;

interface UndoEntry {
  data: MapData;
  budgetSpent: number;
  demolished: number;
  ops: number;
}
/** Every edit since the game started, for share links. */
let ops: EditOp[] = [];

/** Junctions reported by the simulation: position and current control. */
interface JunctionState {
  id: number;
  x: number;
  z: number;
  roads: number;
  control: ControlCode;
  /** Set for a roundabout: its ring road (the id is then the ring road's id, unique among nodes too). */
  ringWay?: number;
  /** A roundabout's ring radius (m). */
  radius?: number;
}
let junctions: JunctionState[] = [];
/** After an edit that rebuilds a junction (roundabout added, removed or resized): select what is there once the simulation reports it. */
let reselectAt: LocalPoint | null = null;
let selectedJunction: number | null = null;

/** The current game's difficulty (older saves and test towns: normal). */
function difficulty(): Difficulty {
  return scoring?.difficulty ?? 'normal';
}

/** Whether stars, goals, achievements and the budget count (not in the sandbox). */
function scored(): boolean {
  return DIFFICULTIES[difficulty()].scored;
}

/** A base price in the current difficulty. */
function price(base: number): number {
  return priceIn(difficulty(), base);
}

/** A price for display: "free" in the sandbox. */
function money(amount: number): string {
  return scored() ? formatMoney(amount) : 'free';
}

function budgetLeft(): number {
  return scored() ? START_BUDGET - budgetSpent : Infinity;
}
const undoStack: UndoEntry[] = [];

let tool: Tool = 'pan';
/** Mouse position waiting for the next frame's hover update, and the section highlighted now. */
let hoverAt: { x: number; y: number } | null = null;
let hoverQueued = false;
let hoverKey = '';
let draft: { start: RoadHit; points: LocalPoint[] } | null = null;
let cursorPoint: LocalPoint | null = null;
let cursorHit: RoadHit | null = null;
let selection: { wayId: number; segIndex: number; point?: LocalPoint } | null = null;
/** The pedestrian crossing being edited (its node id). */
let selectedCrossing: number | null = null;

function refreshStats(): void {
  hud.setStats([
    { label: 'Buildings', value: (currentEnvironment?.buildingEntries.length ?? 0).toLocaleString() },
    { label: 'Road links', value: graphSummary ? graphSummary.edgeCount.toLocaleString() : '…' },
    { label: 'Traffic lights', value: graphSummary ? String(graphSummary.signalCount) : '…' },
    { label: 'Cars driving', value: vehicleCount.toLocaleString() },
  ]);
  refreshProgress();
  toolsUi.setUndoAvailable(undoStack.length > 0);
}

// ---------------------------------------------------------------- Worker

/**
 * Vite only bundles a worker when `new URL(...)` is written inside `new Worker(...)`;
 * keep this exact shape (a URL in a variable works in dev but breaks the build).
 */
function createSimulationWorker(): Worker {
  return new Worker(new URL('./workers/osm-graph.worker.ts', import.meta.url), { type: 'module' });
}
const graphWorker = createSimulationWorker();

function postToWorker(message: WorkerRequest): void {
  graphWorker.postMessage(message);
}

/** Scoring settings for the current game (fixed when the game starts). */
let scoring: GameScoring | null = null;

/**
 * The simulation only needs drivable roads and their nodes. Buildings are
 * most of a map's data, so leaving them out makes every edit's hand-off to
 * the worker an order of magnitude cheaper.
 */
const roadPayloadCache = new WeakMap<MapData, PackedRoads>();
/** Drivable roads packed for workers, cached per map version. */
function roadsOnly(data: MapData): PackedRoads {
  let payload = roadPayloadCache.get(data);
  if (!payload) {
    payload = packRoads(data);
    roadPayloadCache.set(data, payload);
  }
  return payload;
}

function sendGraph(kind: 'build-graph' | 'update-graph'): void {
  if (!currentMapData) {
    return;
  }
  const roads = roadsOnly(currentMapData);
  postToWorker({
    type: kind,
    payload: {
      roads,
      bbox: currentMapData.bbox,
      vehicleCount: scoring?.mode === 'daily' || scoring?.mode === 'shared' ? scoring.vehicleCount : settings.vehicleCount,
      places: scoring?.places,
      seed: scoring?.seed ?? SCORING_SEED,
      life: gameActive || scoring ? scoring?.life : undefined,
    },
  });
}

graphWorker.onmessage = (event: MessageEvent<WorkerResponse>) => {
  const message = event.data;
  switch (message.type) {
    case 'graph-built':
      graphSummary = message.payload;
      buildTrafficOverlays(message.payload.edgeGeometry, message.payload.signalApproaches);
      readJunctions(message.payload.junctions);
      if (message.payload.edgeCount === 0) {
        hud.setStatus('No drivable roads found in this area.', 'error');
      }
      refreshStats();
      break;
    case 'simulation-tick':
      receiveVehicleSnapshot(message.payload.positions, message.payload.count, message.payload.time, performance.now());
      updatePedestrians(pedestrianMesh, message.payload.pedestrians, message.payload.pedCount, PED_STRIDE);
      break;
    case 'stats':
      applyLiveStats(message.payload);
      break;
    case 'error':
      hud.setStatus(`Simulation error: ${message.payload}`, 'error');
      break;
  }
};
graphWorker.onerror = (event) => hud.setStatus(`Worker failed: ${event.message}`, 'error');

// ---------------------------------------------------------------- Jam map and traffic lights

const jamMaterial = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide });
const jamMesh = new THREE.Mesh(new THREE.BufferGeometry(), jamMaterial);
jamMesh.name = 'jam-map';
jamMesh.renderOrder = 1;
scene.add(jamMesh);
let jamMapVisible = true;

const signalMesh = new THREE.InstancedMesh(
  new THREE.SphereGeometry(1.1, 12, 8),
  new THREE.MeshBasicMaterial({ color: 0xffffff }),
  2000,
);
signalMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(2000 * 3), 3);
signalMesh.count = 0;
signalMesh.frustumCulled = false;
signalMesh.name = 'traffic-lights';
scene.add(signalMesh);
/** Red, amber, green lights; white marks an all-way stop line. */
const SIGNAL_COLORS = [new THREE.Color(0xef4444), new THREE.Color(0xf59e0b), new THREE.Color(0x22c55e), new THREE.Color(0xf4f5ef)];
const JAM_SLOW = new THREE.Color(0xf5a524);
const JAM_STOPPED = new THREE.Color(0xef5350);

function buildTrafficOverlays(edges: Float32Array, approaches: Int32Array): void {
  // One quad per lane, coloured later from live congestion.
  const edgeCount = edges.length / 4;
  const positions = new Float32Array(edgeCount * 6 * 3);
  const half = 1.2;
  for (let e = 0; e < edgeCount; e += 1) {
    const [x1, z1, x2, z2] = edges.subarray(e * 4, e * 4 + 4);
    const len = Math.hypot(x2 - x1, z2 - z1) || 1;
    const nx = (-(z2 - z1) / len) * half;
    const nz = ((x2 - x1) / len) * half;
    const y = 0.32;
    // counter-clockwise from above
    const quad = [x1 + nx, y, z1 + nz, x2 + nx, y, z2 + nz, x1 - nx, y, z1 - nz, x2 + nx, y, z2 + nz, x2 - nx, y, z2 - nz, x1 - nx, y, z1 - nz];
    positions.set(quad, e * 18);
  }
  jamMesh.geometry.dispose();
  jamMesh.geometry = new THREE.BufferGeometry();
  jamMesh.geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  jamMesh.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(edgeCount * 6 * 4), 4));
  // Draw only lanes that are currently coloured (almost none of ~20,000 on a big map).
  const index = new THREE.BufferAttribute(new Uint32Array(edgeCount * 6), 1);
  index.setUsage(THREE.DynamicDrawUsage);
  jamMesh.geometry.setIndex(index);
  jamMesh.geometry.setDrawRange(0, 0);

  // A light ball over the right-hand kerb, just before each stop line.
  const matrix = new THREE.Matrix4();
  const count = Math.min(approaches.length, signalMesh.instanceMatrix.count);
  for (let i = 0; i < count; i += 1) {
    const e = approaches[i];
    const [x1, z1, x2, z2] = edges.subarray(e * 4, e * 4 + 4);
    const len = Math.hypot(x2 - x1, z2 - z1) || 1;
    const dx = (x2 - x1) / len;
    const dz = (z2 - z1) / len;
    const back = Math.min(4, len / 2);
    matrix.makeTranslation(x2 - dx * back - dz * 2.2, 3.2, z2 - dz * back + dx * 2.2);
    signalMesh.setMatrixAt(i, matrix);
    signalMesh.setColorAt(i, SIGNAL_COLORS[0]);
  }
  signalMesh.count = count;
  signalMesh.instanceMatrix.needsUpdate = true;
  (signalMesh.instanceColor as THREE.InstancedBufferAttribute).needsUpdate = true;
}

function applyLiveStats(stats: LiveStats): void {
  scorePanel.setClock(stats.time);
  scorePanel.setLive(stats.metrics);
  liveClock = stats.time;
  applyDaylight(daylightHold ?? CLOCK_START_HOUR + stats.time / 3600);

  const colors = jamMesh.geometry.getAttribute('color') as THREE.BufferAttribute | undefined;
  const index = jamMesh.geometry.getIndex();
  if (colors && index && colors.count === stats.congestion.length * 6) {
    const array = colors.array as Float32Array;
    const indices = index.array as Uint32Array;
    let visible = 0;
    for (let e = 0; e < stats.congestion.length; e += 1) {
      const ratio = stats.congestion[e];
      // Only problems are painted; flowing roads keep their normal colour and aren't drawn at all.
      if (ratio < 0 || ratio >= 0.7) continue;
      const color = ratio < 0.35 ? JAM_STOPPED : JAM_SLOW;
      const alpha = ratio < 0.35 ? 0.9 : 0.8;
      for (let v = 0, k = e * 24; v < 6; v += 1, k += 4) {
        array[k] = color.r;
        array[k + 1] = color.g;
        array[k + 2] = color.b;
        array[k + 3] = alpha;
        indices[visible * 6 + v] = e * 6 + v;
      }
      visible += 1;
    }
    jamMesh.geometry.setDrawRange(0, visible * 6);
    colors.needsUpdate = true;
    index.needsUpdate = true;
  }

  const count = Math.min(stats.signalStates.length, signalMesh.count);
  for (let i = 0; i < count; i += 1) signalMesh.setColorAt(i, SIGNAL_COLORS[stats.signalStates[i]] ?? SIGNAL_COLORS[0]);
  if (signalMesh.instanceColor) signalMesh.instanceColor.needsUpdate = true;
}

function setJamMap(visible: boolean): void {
  jamMapVisible = visible;
  jamMesh.visible = visible;
  colorCars();
  scorePanel.setJamMap(visible);
  hud.setJamLegend(visible);
}

// ---------------------------------------------------------------- Scoring

let liveClock = 0;
let simSpeed = 1;
let evaluating = false;

function setSimSpeed(speed: number): void {
  simSpeed = speed;
  postToWorker({ type: 'set-speed', payload: speed });
  scorePanel.setSpeed(speed);
}

/** Parallel scoring runs for a new game: one per spare core, at most four. */
function scoringRunsForThisDevice(): number {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
  return Math.max(1, Math.min(4, cores - 1));
}

/** Total simulated seconds measured per scoring pass, shared between the runs. */
const SCORING_MEASURE_S = 600;

function evaluateRun(roads: PackedRoads, request: Omit<EvaluationRequest, 'roads'>, onProgress: (fraction: number) => void): Promise<TrafficMetrics> {
  return new Promise((resolve, reject) => {
    const worker = createSimulationWorker();
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const message = event.data;
      if (message.type === 'evaluation-progress') onProgress(message.payload);
      else if (message.type === 'evaluation-result') {
        worker.terminate();
        resolve(message.payload);
      } else if (message.type === 'error') {
        worker.terminate();
        reject(new Error(message.payload));
      }
    };
    worker.onerror = (event) => {
      worker.terminate();
      reject(new Error(event.message));
    };
    worker.postMessage({ type: 'evaluate', payload: { ...request, roads } } satisfies WorkerRequest);
  });
}

/**
 * Score a network in short-lived workers so the live view keeps going. The
 * measurement is split across `game.runs` workers with seeds seed, seed+1, ...
 * and their raw totals are combined. Saves from before parallel scoring have
 * no `runs` and keep their original single 240 s warm-up run, so their
 * baseline and tests stay comparable.
 */
async function evaluate(data: MapData, game: GameScoring, onProgress: (fraction: number) => void): Promise<TrafficMetrics> {
  const roads = roadsOnly(data);
  const legacy = game.runs === undefined;
  const runs = game.runs ?? 1;
  const fractions = new Array<number>(runs).fill(0);
  const results = await Promise.all(
    Array.from({ length: runs }, (_, i) =>
      evaluateRun(
        roads,
        {
          bbox: data.bbox,
          seed: game.seed + i,
          vehicleCount: game.vehicleCount,
          places: game.places,
          life: game.life,
          warmupS: legacy ? 240 : undefined,
          measureS: SCORING_MEASURE_S / runs,
        },
        (f) => {
          fractions[i] = f;
          onProgress(fractions.reduce((a, b) => a + b, 0) / runs);
        },
      ),
    ),
  );
  return runs === 1 ? results[0] : combineMetrics(results);
}

async function measureBaseline(original: MapData): Promise<void> {
  const game = scoring;
  if (!game) return;
  evaluating = true;
  scorePanel.setBaseline(null, 0);
  try {
    const result = await evaluate(original, game, (f) => scorePanel.setBaseline(null, f));
    if (scoring !== game) return; // a different game started meanwhile
    game.baseline = result;
    scorePanel.setBaseline(result);
    refreshProgress();
    scheduleSave();
  } catch (error) {
    console.warn('Could not measure the starting traffic', error);
    scorePanel.setBaseline(null);
    flash('Could not measure the starting traffic.', 'error');
  } finally {
    evaluating = false;
  }
}

async function testChanges(): Promise<void> {
  const game = scoring;
  if (!game || !game.baseline || !currentMapData || evaluating) return;
  evaluating = true;
  resultCard.hide();
  sounds.testStart();
  scorePanel.setTest(game.lastTest, game.baseline, 0);
  try {
    const result = await evaluate(currentMapData, game, (f) => scorePanel.setTest(null, game.baseline, f));
    if (scoring !== game) return;
    const starsBefore = game.bestTest ? starsFor(game.bestTest.score, game.baseline.score, difficulty()) : 0;
    const goalsBefore = new Set(game.goals ?? []);
    game.lastTest = result;
    if (!game.bestTest || result.score > game.bestTest.score) game.bestTest = result;
    const newGoals = goalsMet(result, game.baseline, game.demolished ?? 0, difficulty()).filter((g) => !goalsBefore.has(g));
    game.goals = [...goalsBefore, ...newGoals];
    scorePanel.setTest(result, game.baseline);
    refreshProgress();
    if (game.mode === 'daily' && game.dailyKey) {
      recordDaily(game.dailyKey, { stars: starsFor(game.bestTest.score, game.baseline.score, 'normal'), score: game.bestTest.score });
    }
    checkTestAchievements();
    const starsAfter = starsFor(game.bestTest.score, game.baseline.score, difficulty());
    resultCard.show({
      baseline: game.baseline,
      test: result,
      targets: scored() ? starTargets(game.baseline.score, difficulty()) : null,
      starsBefore,
      starsAfter,
      mood: residentMood(result, game.baseline),
      newGoals: newGoals.map((g) => GOALS.find((goal) => goal.id === g)?.label ?? g),
      budgetLeft: scored() ? formatMoney(budgetLeft()) : null,
    });
    tutorial.notify('test-done');
    if (starsAfter > starsBefore) sounds.star();
    else if (result.score > game.baseline.score) sounds.better();
    else sounds.worse();
    if (starsBefore === 0 && starsAfter > 0 && !ops.some((op) => op.t === 'road') && game.mode !== 'shared') {
      window.setTimeout(() => flash('Build road is now unlocked. New roads are expensive; demolition even more so.', 'info', 6000), 900);
    }
    await saveNow();
  } catch (error) {
    console.warn('Test failed', error);
    scorePanel.setTest(game.lastTest, game.baseline);
    flash('The test run failed.', 'error');
  } finally {
    evaluating = false;
  }
}

// ---------------------------------------------------------------- Map loading

function frameCamera(bounds: THREE.Box3): void {
  const size = bounds.getSize(new THREE.Vector3());
  const center = bounds.getCenter(new THREE.Vector3());
  const extent = Math.max(size.x, size.z, 100);

  ground.scale.set(size.x * 1.6 + 400, size.z * 1.6 + 400, 1);
  ground.position.set(center.x, ground.position.y, center.z);

  const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
  const distance = (extent / 2 / Math.tan(halfFov)) * 1.1;
  const direction = new THREE.Vector3(0, 0.8, 0.6).normalize(); // looking north, tilted

  // Aim a little north of the centre so the town sits below the score panel.
  controls.target.copy(center).add(new THREE.Vector3(0, 0, -extent * 0.08));
  camera.position.copy(center).addScaledVector(direction, distance);
  camera.near = Math.max(0.5, distance / 2000);
  camera.far = distance * 6;
  camera.updateProjectionMatrix();
  controls.maxDistance = distance * 2.5;
  controls.update();

  // Fade the far edge of the map into the horizon.
  const fog = scene.fog as THREE.Fog;
  fog.near = distance * 1.4;
  fog.far = distance * 3.2;

  // Fit the sun's shadow camera tightly around the map.
  const radius = Math.hypot(size.x, size.z) / 2 + 50;
  mapCenter.copy(center);
  shadowRadius = radius;
  placeSun();
  const shadowCamera = sun.shadow.camera;
  shadowCamera.left = -radius;
  shadowCamera.right = radius;
  shadowCamera.top = radius;
  shadowCamera.bottom = -radius;
  shadowCamera.near = radius * 0.5;
  shadowCamera.far = radius * 4;
  shadowCamera.updateProjectionMatrix();
  refreshShadows();
}

let sourceLabel = '';
let currentLocation: GameLocation | null = null;
/** True while a real game is being played (false in the menu's background town). */
let gameActive = false;

function showMap(data: MapData, label: string, spent = 0): void {
  if (currentEnvironment) {
    disposeEnvironment(currentEnvironment);
  }
  currentMapData = data;
  currentProjection = createProjection(data.bbox);
  currentEnvironment = createEnvironmentFromData(data);
  roadIndex = buildRoadIndex(data, currentProjection);
  scene.add(currentEnvironment.group);
  frameCamera(currentEnvironment.bounds);

  graphSummary = null;
  budgetSpent = spent;
  undoStack.length = 0;
  selection = null;
  selectedJunction = null;
  selectedCrossing = null;
  junctions = [];
  draft = null;
  sourceLabel = label;
  const match = /^(.*) \((.*)\)$/.exec(label);
  hud.setSource(match ? match[1] : label, match ? `Map data: ${match[2]}` : '');
  refreshStats();
  refreshSelection();
  refreshSignSprites();
  refreshStreetLife();
  sendGraph('build-graph');
}

function sampleTown(): MapData {
  // Pucioasa, Romania: the backdrop town behind the menus.
  const centerLat = 45.075;
  const centerLon = 25.435;
  return createSampleMap(centerLat, centerLon);
}

/** The menu's backdrop: the current (or sample) town slowly turning, cars still driving. */
function enterMenuMode(): void {
  gameActive = false;
  setTool('pan');
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.35;
  postToWorker({ type: 'set-paused', payload: false });
}

async function openMainMenu(): Promise<void> {
  enterMenuMode();
  menu.showMain(await readSaveSummary());
}

function beginPlaying(): void {
  gameActive = true;
  controls.autoRotate = false;
  postToWorker({ type: 'set-paused', payload: false });
  setSimSpeed(1);
  menu.hide();
  setTool('select');
  // First real game in this browser: show the coach tips (not on test towns).
  if (!tutorialDone() && !DEV_MAP && !tutorial.active) window.setTimeout(() => tutorial.start(), 900);
}

/** Stars, bonus goals, budget and resident mood in the score panel. */
function refreshProgress(): void {
  refreshToolLocks();
  const game = scoring;
  const baseline = game?.baseline ?? null;
  const achieved = new Set(game?.goals ?? []);
  scorePanel.setProgress({
    sandbox: !scored(),
    targets: baseline ? starTargets(baseline.score, difficulty()) : null,
    stars: baseline && game?.bestTest ? starsFor(game.bestTest.score, baseline.score, difficulty()) : 0,
    goals: GOALS.map((goal) => ({ label: goal.label, hint: goal.hint, done: achieved.has(goal.id as GoalId) })),
    mood: baseline && game?.lastTest ? residentMood(game.lastTest, baseline) : null,
    budgetLeft: scored() ? `${formatMoney(budgetLeft())} left` : 'Free',
    budgetShare: scored() ? budgetLeft() / START_BUDGET : 1,
  });
}

function resetScorePanel(): void {
  refreshProgress();
  refreshRoadPrices();
  const match = /^(.*) \((.*)\)$/.exec(sourceLabel);
  hud.setSource(match ? match[1] : sourceLabel, `${DIFFICULTIES[difficulty()].label}, map data: ${match ? match[2] : 'OpenFreeMap'}`);
  scorePanel.setBaseline(scoring?.baseline ?? null);
  scorePanel.setTest(scoring?.lastTest ?? null, scoring?.baseline ?? null);
  scorePanel.setLive(null);
  setJamMap(jamMapVisible);
}

async function downloadArea(location: GameLocation): Promise<{ data: MapData; label: string }> {
  const bbox = bboxAround(location.lat, location.lon, location.sizeM);
  menu.showLoading('Downloading map tiles…', 0);
  const data = await fetchMapFromTiles(bbox, ({ loaded, total }) =>
    menu.showLoading(`Downloading map tiles ${loaded} of ${total}…`, total ? (loaded / total) * 0.9 : 0),
  );
  if (!data.ways.some(isDrivableWay)) {
    throw new Error('There are no drivable roads in that area. Try moving the square onto a town.');
  }
  return { data, label: `${location.name} (OpenFreeMap)` };
}

/** Town life with only the options that are on (undefined when neither is). */
function lifeOf(life: TownLife | undefined): TownLife | undefined {
  if (!life?.parking && !life?.pedestrians) return undefined;
  return { ...(life.parking ? { parking: true } : {}), ...(life.pedestrians ? { pedestrians: true } : {}) };
}

/** This game's town life options. */
function life(): TownLife {
  return scoring?.life ?? {};
}

interface GameSetup {
  mode: 'free' | 'daily' | 'shared';
  seed: number;
  vehicleCount: number;
  dailyKey?: string;
  shared?: SharedFix;
  difficulty?: Difficulty;
  life?: TownLife;
}

async function startNewGame(location: GameLocation, setup?: GameSetup): Promise<void> {
  const mode = setup?.mode ?? 'free';
  try {
    const { data: original, label } = await downloadArea(location);
    menu.showLoading(setup?.shared ? 'Rebuilding the shared changes…' : 'Placing buildings and cars…', 0.95);
    await new Promise((resolve) => requestAnimationFrame(resolve)); // let the loading text paint
    currentLocation = location;
    scoring = {
      seed: setup?.seed ?? SCORING_SEED,
      vehicleCount: setup?.vehicleCount ?? settings.vehicleCount,
      places: placesFromMap(original),
      baseline: null,
      lastTest: null,
      bestTest: null,
      runs: setup?.shared?.runs ?? scoringRunsForThisDevice(),
      mode,
      dailyKey: setup?.dailyKey,
      difficulty: setup?.difficulty ?? 'normal',
      life: lifeOf(setup?.life),
      sharedScore: setup?.shared?.score,
      demolished: 0,
      goals: [],
    };
    let data = original;
    let spent = 0;
    let replayNote = '';
    if (setup?.shared) {
      const replay = replayEdits(original, setup.shared.ops, createProjection(original.bbox), DIFFICULTIES[setup.difficulty ?? 'normal'].costScale);
      data = replay.data;
      spent = replay.spent;
      scoring.demolished = replay.demolished;
      replayNote = replay.failed
        ? ` ${replay.failed} of ${setup.shared.ops.length} changes no longer fit the map and were skipped.`
        : '';
    }
    showMap(data, label, spent);
    ops = setup?.shared ? [...setup.shared.ops] : [];
    if (vehicleCountDiffers()) sendGraph('update-graph');
    resetScorePanel();
    beginPlaying();
    await saveNow();
    void measureBaseline(original);
    if (mode === 'daily') {
      flash(`Daily challenge: ${location.name}. Everyone gets the same town and traffic today.`, 'info', 7000);
    } else if (setup?.shared) {
      const target = setup.shared.score !== undefined ? ` Their best test scored ${setup.shared.score}.` : '';
      flash(`A shared fix with ${setup.shared.ops.length} change${setup.shared.ops.length === 1 ? '' : 's'}. Press Test to score it.${target}${replayNote}`, 'info', 9000);
    }
    const towns = recordTownPlayed(location.lat, location.lon);
    if (towns >= 3) announceAchievement(unlockAchievement('globetrotter'));
  } catch (error) {
    console.warn('Could not start a game here.', error);
    menu.showError(loadErrorText(error), () => void startNewGame(location, setup));
  }
}

/** Daily and shared games fix the number of cars; the live view follows the game, not the setting. */
function vehicleCountDiffers(): boolean {
  return scoring !== null && scoring.vehicleCount !== settings.vehicleCount;
}

function startDaily(): void {
  const daily = dailyChallenge();
  void startNewGame(daily.location, { mode: 'daily', seed: daily.seed, vehicleCount: DAILY_VEHICLES, dailyKey: daily.key, difficulty: 'normal' });
}

/** A failed download in words a player can act on (browsers only say "Failed to fetch"). */
function loadErrorText(error: unknown): string {
  if (!navigator.onLine) return 'You seem to be offline. Connect to the internet and try again: the streets are downloaded from OpenFreeMap.';
  if (error instanceof TypeError || (error instanceof Error && /fetch|network/i.test(error.message))) {
    return 'The map server could not be reached. Check your internet connection and try again in a moment.';
  }
  return error instanceof Error ? error.message : String(error);
}

async function openSharedLink(hash: string): Promise<void> {
  try {
    menu.showLoading('Opening the shared fix…');
    const fix = await decodeShare(hash.slice(SHARE_PREFIX.length));
    history.replaceState(null, '', window.location.pathname + window.location.search);
    await startNewGame(fix.loc, { mode: 'shared', seed: fix.seed, vehicleCount: fix.cars, shared: fix, difficulty: fix.diff ?? 'normal', life: fix.life });
  } catch (error) {
    menu.showError(error instanceof TypeError ? loadErrorText(error) : error instanceof Error ? error.message : 'This share link could not be opened.');
  }
}

async function shareFix(): Promise<void> {
  if (!scoring || !currentLocation) return;
  const fix: SharedFix = {
    v: 1,
    loc: currentLocation,
    cars: scoring.vehicleCount,
    seed: scoring.seed,
    runs: scoring.runs ?? 1,
    ops,
    score: scoring.bestTest?.score,
    diff: difficulty() === 'normal' ? undefined : difficulty(),
    life: scoring.life,
  };
  const link = shareLink(await encodeShare(fix));
  let copied = false;
  try {
    await navigator.clipboard.writeText(link);
    copied = true;
  } catch {
    // Clipboard blocked: the share card shows the link to copy by hand.
  }
  menu.showShare(link, copied);
  announceAchievement(unlockAchievement('sharer'));
}

function announceAchievement(achievement: { label: string; hint: string } | null): void {
  if (!achievement) return;
  window.setTimeout(() => {
    sounds.achievement();
    flash(`Achievement unlocked: ${achievement.label}. ${achievement.hint}`, 'info', 6000);
  }, 1600);
}

/** Achievements that depend on a test result. */
function checkTestAchievements(): void {
  const game = scoring;
  if (!game?.baseline || !game.bestTest) return;
  if (!scored()) return; // no achievements in the sandbox
  const stars = starsFor(game.bestTest.score, game.baseline.score, difficulty());
  const found: (string | false)[] = [
    stars >= 1 && 'first-star',
    stars >= 3 && 'three-stars',
    (game.goals?.length ?? 0) >= GOALS.length && 'all-goals',
    stars >= 3 && budgetSpent < 25_000 && 'thrifty',
    stars >= 1 && ops.some((op) => op.t === 'junction' && op.from === 2 && op.to !== 2) && 'lights-out',
    stars >= 1 && game.mode === 'daily' && 'daily',
    game.mode === 'daily' && dailyStreak() >= 3 && 'streak',
  ];
  for (const id of found) if (id) announceAchievement(unlockAchievement(id));
}

/** Build road opens up once the player has earned a star using the streets as they are. */
function roadToolUnlocked(): boolean {
  if (!scoring || DEV_MAP) return true;
  if (scoring.mode === 'shared' || ops.some((op) => op.t === 'road')) return true;
  if (!scored()) return true;
  return Boolean(scoring.baseline && scoring.bestTest && starsFor(scoring.bestTest.score, scoring.baseline.score, difficulty()) >= 1);
}

function refreshToolLocks(): void {
  toolsUi.setToolLocked('draw', roadToolUnlocked() ? null : 'Build road unlocks with your first star: try signs, lights and one-way streets first.');
}

async function continueGame(): Promise<void> {
  menu.showLoading('Loading your saved game…');
  const save = await readSave();
  if (!save) {
    menu.showError('No saved game was found.');
    return;
  }
  currentLocation = save.location;
  scoring = save.scoring ?? {
    seed: SCORING_SEED,
    vehicleCount: settings.vehicleCount,
    places: placesFromMap(save.data),
    baseline: null,
    lastTest: null,
    bestTest: null,
    runs: scoringRunsForThisDevice(),
  };
  showMap(save.data, save.sourceLabel, save.budgetSpent);
  ops = save.ops ? [...save.ops] : [];
  if (vehicleCountDiffers()) sendGraph('update-graph');
  resetScorePanel();
  beginPlaying();
  // Saves from before scoring existed: the original map is gone, so measure from here.
  if (!scoring.baseline) void measureBaseline(save.data);
}

// ---------------------------------------------------------------- Autosave

let saveTimer: number | undefined;

async function saveNow(): Promise<void> {
  window.clearTimeout(saveTimer);
  saveTimer = undefined;
  if (!currentMapData || !currentLocation) return;
  try {
    await writeSave({
      version: 1,
      savedAt: Date.now(),
      location: currentLocation,
      sourceLabel,
      data: currentMapData,
      budgetSpent,
      scoring: scoring ?? undefined,
      ops,
      simTime: liveClock,
    });
  } catch (error) {
    console.warn('Autosave failed', error);
    flash('Could not save the game in this browser.', 'error');
  }
}

function scheduleSave(): void {
  if (!gameActive) return;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void saveNow(), AUTOSAVE_DELAY_MS);
}

// ---------------------------------------------------------------- Edits

/** Apply an edit: remember the old state for undo, refresh meshes, index and simulation. */
function commitEdit(next: MapData, options: { demolished?: number[]; cost?: number; op?: EditOp } = {}): boolean {
  if (!currentMapData || !currentProjection || !currentEnvironment) {
    return false;
  }
  const cost = options.cost ?? 0;
  if (cost > budgetLeft()) {
    flash(`That costs ${formatMoney(cost)}, but only ${formatMoney(budgetLeft())} is left. Undo something to free up money.`, 'error', 5000);
    return false;
  }
  undoStack.push({ data: currentMapData, budgetSpent, demolished: scoring?.demolished ?? 0, ops: ops.length });
  if (options.op) ops.push(options.op);
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();

  budgetSpent += cost;
  if (scoring && options.demolished?.length) scoring.demolished = (scoring.demolished ?? 0) + options.demolished.length;
  applyMapData(next, options.demolished?.length ? { demolished: options.demolished } : false);
  return true;
}

/**
 * Show a new version of the map. `buildings`: false when only roads changed,
 * `{ demolished }` to remove those buildings in place, true to rebuild them all
 * (undo, where buildings come back).
 */
function applyMapData(next: MapData, buildings: boolean | { demolished: number[] }): void {
  if (!currentProjection || !currentEnvironment) {
    return;
  }
  currentMapData = next;
  if (buildings === true) {
    disposeEnvironment(currentEnvironment);
    currentEnvironment = createEnvironmentFromData(next);
    scene.add(currentEnvironment.group);
  } else {
    if (buildings) removeBuildings(currentEnvironment, buildings.demolished);
    replaceRoads(currentEnvironment, next);
  }
  roadIndex = buildRoadIndex(next, currentProjection);
  refreshSignSprites();
  refreshStreetLife();
  refreshShadows();
  refreshStats();
  refreshSelection();
  sendGraph('update-graph');
  scheduleSave();
}

function undo(): void {
  const entry = undoStack.pop();
  if (!entry || !currentMapData) {
    flash('Nothing to undo.');
    return;
  }
  const buildingsChanged =
    entry.data.ways.filter((way) => way.tags?.building).length !==
    currentMapData.ways.filter((way) => way.tags?.building).length;
  budgetSpent = entry.budgetSpent;
  if (scoring) scoring.demolished = entry.demolished;
  ops.length = Math.min(ops.length, entry.ops);
  selection = null;
  selectedJunction = null;
  selectedCrossing = null;
  applyMapData(entry.data, buildingsChanged);
  sounds.undo();
  flash('Undone.');
}

/**
 * Apply one edit op to the current map and commit it. `keep` keeps the edited
 * section selected. Returns null when nothing changed, the money ran out, or
 * the op didn't fit.
 */
function runEdit(op: EditOp, options: { hits?: { start: RoadHit; end: RoadHit }; keep?: boolean } = {}): EditResult | null {
  if (!currentMapData || !currentProjection || !roadIndex || !currentEnvironment) return null;
  let result: EditResult;
  try {
    result = applyEdit(
      currentMapData,
      op,
      { projection: currentProjection, index: roadIndex, buildings: currentEnvironment.buildingEntries },
      options.hits,
    );
  } catch (error) {
    flash(error instanceof Error ? error.message : String(error), 'error');
    return null;
  }
  if (result.cost === 0 && (op.t === 'dir' || op.t === 'speed' || op.t === 'lanes' || op.t === 'signs' || op.t === 'rsize' || op.t === 'parking' || op.t === 'crossing')) return null; // already like that
  result = { ...result, cost: price(result.cost) };
  const previous = selection;
  selection = options.keep && result.wayId !== undefined ? { wayId: result.wayId, segIndex: 0 } : null;
  if (!commitEdit(result.data, { cost: result.cost, demolished: result.demolished, op })) {
    selection = previous;
    return null;
  }
  if (op.t === 'road') sounds.build();
  else sounds.place();
  tutorial.notify('edit');
  return result;
}

async function finishRoad(end: RoadHit): Promise<void> {
  if (!draft || !currentMapData || !currentProjection || !roadIndex || !currentEnvironment) {
    return;
  }
  const controlPoints = [draft.start.point, ...draft.points, end.point];
  const path = smoothPath(controlPoints);
  if (pathLength(path) < MIN_ROAD_LENGTH_M) {
    flash('That road is too short.');
    return;
  }
  const op: EditOp = { t: 'road', path: path.map(xz) };
  const baseQuote = roadQuote(op, { projection: currentProjection, index: roadIndex, buildings: currentEnvironment.buildingEntries });
  const quote = {
    cost: price(baseQuote.cost),
    roadCost: price(baseQuote.roadCost),
    demolition: { ids: baseQuote.demolition.ids, cost: price(baseQuote.demolition.cost) },
  };
  const knocked = quote.demolition.ids.length;
  if (quote.cost > budgetLeft()) {
    flash(
      `This road costs ${formatMoney(quote.cost)}${knocked ? `, including knocking down ${knocked} building${knocked > 1 ? 's' : ''}` : ''}. Only ${formatMoney(budgetLeft())} is left.`,
      'error',
      6000,
    );
    return;
  }
  const start = draft.start;
  if (knocked) {
    const ok = await confirmDialog.ask({
      title: `Knock down ${knocked} building${knocked > 1 ? 's' : ''}?`,
      body: 'This road goes through people\'s homes and shops. Demolition is the most expensive change in the game.',
      lines: [
        [`Road, ${Math.round(pathLength(path))} m`, money(quote.roadCost)],
        [`Demolition, ${knocked} building${knocked > 1 ? 's' : ''}`, money(quote.demolition.cost)],
        ['Total', money(quote.cost)],
      ],
      confirm: `Build for ${money(quote.cost)}`,
      cancel: 'Keep the buildings',
    });
    if (!ok || !draft) return;
  }
  const result = runEdit(op, { hits: { start, end } });
  if (!result) return;
  const created = result.junctionsCreated;
  flash(
    `Road built: ${Math.round(pathLength(path))} m${created ? `, ${created} new junction${created > 1 ? 's' : ''}` : ''}, ${money(result.cost)}.`,
  );
  draft = null;
  updateDrawPreview();
  updateHint();
}

/** Position identifying the selected section (middle of its clicked segment). */
function selectionAt(): [number, number] | null {
  if (!selection || !currentMapData || !currentProjection) return null;
  const points = wayPolyline(currentMapData, currentProjection, selection.wayId);
  const a = points[selection.segIndex];
  const b = points[selection.segIndex + 1];
  if (!a || !b) return null;
  return xz({ x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 });
}


// ---------------------------------------------------------------- Selection

function selectedSection(): { points: LocalPoint[]; wayId: number } | null {
  if (!selection || !currentMapData || !currentProjection) {
    return null;
  }
  const range = sectionNodeRange(currentMapData, selection.wayId, selection.segIndex);
  if (!range) {
    return null;
  }
  const points = wayPolyline(currentMapData, currentProjection, selection.wayId).slice(range.lo, range.hi + 1);
  return { points, wayId: selection.wayId };
}

function refreshSelection(): void {
  hoverKey = ''; // the map may have changed under the highlight
  const crossingNode = selectedCrossing !== null ? currentMapData?.nodes.find((n) => n.id === selectedCrossing) : undefined;
  const crossingKind = crossingNode?.tags?.[CROSSING_TAG];
  if (crossingNode && currentProjection && (crossingKind === 'zebra' || crossingKind === 'signals')) {
    const c = currentProjection.toLocal(crossingNode.lat, crossingNode.lon);
    setOverlay(selectionOverlay, null, COLORS.selected);
    toolsUi.showRoad(null);
    toolsUi.showJunction(null);
    showArmTags(null, [], -1);
    const r = Math.max(7, snapRadius() * 0.45);
    junctionMarker.position.set(c.x, 0.7, c.z);
    junctionMarker.scale.set(r, r, r);
    junctionMarker.visible = true;
    const road = currentMapData?.ways.find((w) => isDrivableWay(w) && w.nodes.includes(crossingNode.id));
    toolsUi.showCrossing({
      road: road ? (road.tags?.name ?? roadKindName(road.tags?.highway)) : '',
      kind: crossingKind,
      prices: { zebra: money(price(COSTS.removeCrossingLights)), signals: money(price(COSTS.crossingLights)) },
      removePrice: money(price(COSTS.removeCrossing + (crossingKind === 'signals' ? COSTS.removeCrossingLights : 0))),
    });
    return;
  }
  selectedCrossing = null;
  toolsUi.showCrossing(null);
  if (selectedJunction !== null) {
    const j = junctions.find((candidate) => candidate.id === selectedJunction);
    if (j) {
      const arms = junctionArms(j.id);
      const armIndex = selectedArmBearing === null ? -1 : arms.findIndex((a) => bearingDiff(a.bearing, selectedArmBearing as number) < 1);
      const arm = armIndex >= 0 ? arms[armIndex] : null;
      // The selected road's first stretch out of the junction.
      setOverlay(
        selectionOverlay,
        arm ? [{ x: j.x, z: j.z }, { x: j.x + arm.dir.x * arm.reach, z: j.z + arm.dir.z * arm.reach }] : null,
        COLORS.selected,
        8,
      );
      // Round the outside of a roundabout's ring; round the middle of an ordinary junction.
      const r = Math.max(9, snapRadius() * 0.6, (j.radius ?? 0) + 6);
      junctionMarker.position.set(j.x, 0.7, j.z);
      junctionMarker.scale.set(r, r, r);
      junctionMarker.visible = true;
      const controlPrice = (to: ControlCode): string => money(price(junctionChangeCost(j.control, to)));
      toolsUi.showJunction({
        name: junctionName(j.id),
        roads: j.roads,
        control: j.control,
        green: junctionGreen(j.id),
        prices: { 1: controlPrice(1), 2: controlPrice(2), 3: controlPrice(3), 4: controlPrice(4) },
        retimePrice: money(price(COSTS.retimeLights)),
        arms: arms.map((a) => ({ label: a.label, road: a.road, kind: a.kind, signs: a.signs, inbound: a.inbound, outbound: a.outbound })),
        selectedArm: armIndex >= 0 ? armIndex : null,
        signPrice: money(price(COSTS.sign)),
        size: j.radius !== undefined ? { radius: j.radius, min: MIN_ROUNDABOUT_RADIUS, max: MAX_ROUNDABOUT_RADIUS } : null,
      });
      showArmTags(j, arms, armIndex);
      return;
    }
    // Wait for the simulation to report junctions after an edit rather than dropping the selection.
    if (junctions.length) selectedJunction = null;
  }
  junctionMarker.visible = false;
  selectedArmBearing = null;
  toolsUi.showJunction(null);
  showArmTags(null, [], -1);
  const section = selectedSection();
  const way = section ? currentMapData?.ways.find((candidate) => candidate.id === section.wayId) : undefined;
  if (!section || !way) {
    selection = null;
    setOverlay(selectionOverlay, null, COLORS.selected);
    toolsUi.showRoad(null);
    return;
  }
  const direction = wayDirection(way);
  setOverlay(selectionOverlay, section.points, COLORS.selected, 9, direction);
  toolsUi.showRoad({
    name: way.tags?.name ?? (way.tags?.[PLAYER_BUILT_TAG] === 'yes' ? 'New road' : 'Unnamed road'),
    type: roadKindName(way.tags?.highway),
    lengthM: pathLength(section.points),
    direction,
    speedKmh: wayspeedKmh(way),
    lanes: wayLanesPerDirection(way),
    widenPrice: money(price(pathLength(section.points) * COSTS.lanePerMeter)),
    parking: life().parking && PARKING_STREETS.has(way.tags?.highway ?? '') && way.tags?.junction !== 'roundabout' ? parkingInfo(way.tags?.[PARKING_TAG]) : null,
    crossingPrice:
      life().pedestrians && !['motorway', 'motorway_link', 'trunk', 'trunk_link'].includes(way.tags?.highway ?? '') && way.tags?.junction !== 'roundabout'
        ? money(price(COSTS.crossing))
        : null,
  });
}

function parkingInfo(tag: string | undefined): { rule: ParkingRule; prices: Record<ParkingRule, string> } {
  const rule: ParkingRule = tag === 'no' || tag === 'nostop' ? tag : 'yes';
  // Signs at each end of the section; changing them means taking the old ones down.
  const cost = (to: ParkingRule): number => (rule !== 'yes' ? 2 * COSTS.removeSign : 0) + (to !== 'yes' ? 2 * COSTS.sign : 0);
  return { rule, prices: { yes: money(price(cost('yes'))), no: money(price(cost('no'))), nostop: money(price(cost('nostop'))) } };
}

const PARKING_NAMES: Record<ParkingRule, string> = { yes: 'Parking allowed', no: 'No parking', nostop: 'No stopping' };

function setParking(rule: ParkingRule): void {
  const at = selectionAt();
  if (!at) return;
  const result = runEdit({ t: 'parking', at, rule }, { keep: true });
  if (result) flash(`${PARKING_NAMES[rule]} on this stretch (${money(result.cost)}).`);
}

function addCrossingHere(): void {
  if (!selection?.point || !currentMapData || !currentProjection) return;
  const point = selection.point;
  const result = runEdit({ t: 'crossing', at: xz(point), kind: 'zebra' });
  if (!result || !currentMapData) return;
  selection = null;
  selectedCrossing = crossingAt(currentMapData, currentProjection, point)?.id ?? null;
  refreshSelection();
  flash(`Pedestrian crossing added (${money(result.cost)}). People nearby now walk to it to cross.`);
}

function setCrossingKind(kind: CrossingKind | 'none'): void {
  const node = currentMapData?.nodes.find((n) => n.id === selectedCrossing);
  if (!node || !currentProjection) return;
  const at = xz(currentProjection.toLocal(node.lat, node.lon));
  const result = runEdit({ t: 'crossing', at, kind });
  if (!result) return;
  if (kind === 'none') selectedCrossing = null;
  refreshSelection();
  flash(
    kind === 'none'
      ? `Crossing removed (${money(result.cost)}).`
      : kind === 'signals'
        ? `Lights for pedestrians put up (${money(result.cost)}).`
        : `Back to a zebra crossing (${money(result.cost)}).`,
  );
}

function sectionPoints(hit: RoadHit): LocalPoint[] {
  if (!currentMapData || !currentProjection) return [];
  const range = sectionNodeRange(currentMapData, hit.segment.wayId, hit.segment.segIndex);
  if (!range) return [];
  return wayPolyline(currentMapData, currentProjection, hit.segment.wayId).slice(range.lo, range.hi + 1);
}

// ---------------------------------------------------------------- Tools

const scorePanel = createScorePanel(app, {
  onSpeed: (speed) => setSimSpeed(speed),
  onTest: () => void testChanges(),
  onToggleJamMap: (visible) => setJamMap(visible),
});

const confirmDialog = createConfirm(app);
const tutorial = createTutorial(app);

const resultCard = createResultCard(app, {
  onShare: () => {
    resultCard.hide();
    pauseGame();
    void shareFix();
  },
  onClose: () => resultCard.hide(),
});

setSoundEnabled(settings.sound);
for (const type of ['pointerdown', 'keydown'] as const) window.addEventListener(type, noteUserGesture, { capture: true, once: true });

const toolsUi = createToolsUi(app, SPEED_PRESETS_KMH, {
  onToolChange: (next) => setTool(next),
  onDirection: (direction) => {
    const at = selectionAt();
    if (at) runEdit({ t: 'dir', at, dir: direction }, { keep: true });
  },
  onSpeed: (kmh) => {
    const at = selectionAt();
    if (at) runEdit({ t: 'speed', at, kmh }, { keep: true });
  },
  onDelete: () => deleteSelection(),
  onJunctionControl: (control) => setJunctionControl(control),
  onSelectArm: (index) => selectArm(index),
  onToggleSign: (code) => toggleSign(code),
  onLanes: (lanes) => {
    const at = selectionAt();
    if (at && runEdit({ t: 'lanes', at, lanes }, { keep: true })) {
      flash(lanes === 2 ? 'Widened to two lanes each way.' : 'Back to one lane each way.');
    }
  },
  onGreenSplit: (share) => setJunctionGreen(share),
  onRoundaboutSize: (radius) => void resizeSelectedRoundabout(radius),
  onParking: (rule) => setParking(rule),
  onAddCrossing: () => addCrossingHere(),
  onCrossingKind: (kind) => setCrossingKind(kind),
  onRoundaboutPreview: (radius) => {
    const j = selectedRoundabout();
    previewRoundabout(j && radius !== null ? radius : null);
    return j && radius !== null ? `${money(resizePrice(j, radius))}` : '';
  },
  onDeselect: () => {
    selection = null;
    selectedJunction = null;
    selectedCrossing = null;
    refreshSelection();
  },
  onUndo: () => {
    draft = null;
    undo();
    updateDrawPreview();
  },
});

function deleteSelection(): void {
  if (!selection) return;
  const at = selectionAt();
  if (at && runEdit({ t: 'close', at })) flash('Road section closed. Ctrl+Z to undo.');
}

// ---------------------------------------------------------------- Junctions

function readJunctions(pairs: Float64Array): void {
  junctions = [];
  if (!currentMapData || !currentProjection) return;
  const controls = new Map<number, ControlCode>();
  for (let i = 0; i < pairs.length; i += 2) controls.set(pairs[i], pairs[i + 1] as ControlCode);
  // Arms per junction: a road through it counts twice, a road ending there once.
  const arms = new Map<number, number>();
  for (const way of currentMapData.ways) {
    if (!isDrivableWay(way)) continue;
    way.nodes.forEach((id, k) => {
      if (!controls.has(id)) return;
      const end = k === 0 || k === way.nodes.length - 1;
      arms.set(id, (arms.get(id) ?? 0) + (end ? 1 : 2));
    });
  }
  // A roundabout is one thing to click: its centre, not the junctions where roads join the ring.
  const ringNodes = new Set<number>();
  const nodeById = new Map(currentMapData.nodes.map((n) => [n.id, n]));
  for (const way of currentMapData.ways) {
    if (way.tags?.[ROUNDABOUT_TAG] !== 'yes') continue;
    const ring = way.nodes.slice(0, -1);
    for (const id of ring) ringNodes.add(id);
    let x = 0;
    let z = 0;
    for (const id of ring) {
      const n = nodeById.get(id);
      if (!n) continue;
      const p = currentProjection.toLocal(n.lat, n.lon);
      x += p.x;
      z += p.z;
    }
    const entries = ring.filter((id) => currentMapData?.ways.some((w) => w.id !== way.id && isDrivableWay(w) && w.nodes.includes(id))).length;
    const cx = x / ring.length;
    const cz = z / ring.length;
    let radius = 0;
    for (const id of ring) {
      const n = nodeById.get(id);
      if (!n) continue;
      const p = currentProjection.toLocal(n.lat, n.lon);
      radius += Math.hypot(p.x - cx, p.z - cz) / ring.length;
    }
    junctions.push({ id: way.id, x: cx, z: cz, roads: entries, control: 4, ringWay: way.id, radius });
  }
  for (const node of currentMapData.nodes) {
    const control = controls.get(node.id);
    if (control === undefined || ringNodes.has(node.id)) continue;
    const p = currentProjection.toLocal(node.lat, node.lon);
    junctions.push({ id: node.id, x: p.x, z: p.z, roads: Math.max(3, arms.get(node.id) ?? 3), control });
  }
  if (reselectAt) {
    const found = junctionAt(reselectAt, 6);
    if (found) selectedJunction = found.id;
    reselectAt = null;
  }
  refreshSelection();
}

function junctionAt(point: LocalPoint, radius: number): JunctionState | null {
  let best: JunctionState | null = null;
  let bestD = radius;
  for (const j of junctions) {
    const d = Math.hypot(j.x - point.x, j.z - point.z);
    if (d < bestD) [best, bestD] = [j, d];
  }
  return best;
}

/** Junction ids are node ids; a roundabout's is its ring road's id. */
function junctionName(id: number): string {
  const names = new Set<string>();
  const ringWay = junctions.find((j) => j.id === id)?.ringWay;
  const ring = ringWay !== undefined ? currentMapData?.ways.find((w) => w.id === ringWay) : undefined;
  if (ring) {
    // The roads joining the ring.
    const joins = new Set(ring.nodes);
    for (const way of currentMapData?.ways ?? []) {
      if (way !== ring && way.tags?.name && isDrivableWay(way) && way.nodes.some((n) => joins.has(n))) names.add(way.tags.name);
    }
    const list = [...names];
    return list.length ? `Roundabout: ${list.join(', ')}` : 'Roundabout';
  }
  for (const way of currentMapData?.ways ?? []) {
    if (way.tags?.name && isDrivableWay(way) && way.nodes.includes(id)) names.add(way.tags.name);
  }
  const list = [...names];
  if (list.length === 0) return 'Junction';
  if (list.length === 1) return list[0];
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

function junctionGreen(id: number): number {
  const value = Number.parseFloat(currentMapData?.nodes.find((n) => n.id === id)?.tags?.[GREEN_TAG] ?? '');
  return Number.isFinite(value) ? value : 0.5;
}

/** Road being edited at the selected junction, by its bearing (stable across rebuilds). */
let selectedArmBearing: number | null = null;

interface Arm {
  bearing: number;
  dir: LocalPoint;
  /** How far to highlight along it (m). */
  reach: number;
  label: string;
  road: string;
  kind: string;
  signs: SignCode[];
  inbound: boolean;
  outbound: boolean;
}

/** The roads meeting at a junction, clockwise from north, with their signs. */
function junctionArms(id: number): Arm[] {
  if (!currentMapData || !currentProjection) return [];
  if (junctions.find((j) => j.id === id)?.ringWay !== undefined) return []; // roundabout entries already give way
  const projection = currentProjection;
  const nodes = new Map(currentMapData.nodes.map((n) => [n.id, n]));
  const centre = nodes.get(id);
  if (!centre) return [];
  const c = projection.toLocal(centre.lat, centre.lon);
  const signs = parseSigns(centre.tags?.[SIGNS_TAG]);
  const arms: Arm[] = [];
  for (const way of currentMapData.ways) {
    if (!isDrivableWay(way)) continue;
    const k = way.nodes.indexOf(id);
    if (k < 0) continue;
    const direction = wayDirection(way);
    for (const n of [k - 1, k + 1]) {
      const neighbour = n >= 0 && n < way.nodes.length ? nodes.get(way.nodes[n]) : undefined;
      if (!neighbour) continue;
      const p = projection.toLocal(neighbour.lat, neighbour.lon);
      const length = Math.hypot(p.x - c.x, p.z - c.z);
      if (length < 0.01) continue;
      const bearing = bearingOf(p.x - c.x, p.z - c.z);
      if (arms.some((a) => bearingDiff(a.bearing, bearing) < 5)) continue;
      // Along the node order = "forward": traffic arrives from the earlier node.
      const arrivesForward = n < k;
      arms.push({
        bearing,
        dir: { x: (p.x - c.x) / length, z: (p.z - c.z) / length },
        reach: Math.min(30, length),
        label: '',
        road: way.tags?.name ?? roadKindName(way.tags?.highway),
        kind: way.tags?.name ? roadKindName(way.tags?.highway) : '',
        signs: signsAt(signs, bearing),
        inbound: direction === 'both' || (direction === 'forward') === arrivesForward,
        outbound: direction === 'both' || (direction === 'forward') !== arrivesForward,
      });
    }
  }
  // Letters clockwise from north, matching the tags shown on the map.
  return arms.sort((a, b) => a.bearing - b.bearing).map((arm, i) => ({ ...arm, label: String.fromCharCode(65 + i) }));
}

function selectArm(index: number): void {
  const j = junctions.find((candidate) => candidate.id === selectedJunction);
  const arm = j ? junctionArms(j.id)[index] : undefined;
  if (!arm) return;
  selectedArmBearing = selectedArmBearing !== null && bearingDiff(selectedArmBearing, arm.bearing) < 1 ? null : arm.bearing;
  sounds.click();
  refreshSelection();
}

function toggleSign(code: SignCode): void {
  const j = junctions.find((candidate) => candidate.id === selectedJunction);
  if (!j || selectedArmBearing === null) return;
  const arm = junctionArms(j.id).find((a) => bearingDiff(a.bearing, selectedArmBearing as number) < 1);
  if (!arm) return;
  const has = arm.signs.includes(code);
  // Give way and Stop replace each other.
  const next = has ? arm.signs.filter((c) => c !== code) : [...arm.signs.filter((c) => !(code === 'gw' && c === 'st') && !(code === 'st' && c === 'gw')), code];
  const result = runEdit({ t: 'signs', at: xz(j), bearing: Math.round(arm.bearing), signs: next });
  if (!result) return;
  selectedArmBearing = arm.bearing;
  refreshSelection();
  flash(`${SIGN_NAMES[code]} ${has ? 'taken down' : 'put up'} for traffic coming in on ${arm.road} (${arm.label}), ${money(result.cost)}.`);
}

const CONTROL_NAMES: Record<ControlCode, string> = { 1: 'priority signs', 2: 'traffic lights', 3: 'an all-way stop', 4: 'a roundabout' };

function setJunctionControl(control: ControlCode): void {
  const j = junctions.find((candidate) => candidate.id === selectedJunction);
  if (!j || !currentMapData || control === j.control) return;
  const name = junctionName(j.id).replace(/^Roundabout: /, '');
  const result = runEdit({ t: 'junction', at: xz(j), from: j.control, to: control, green: control === 2 ? junctionGreen(j.id) : undefined });
  if (!result) return;
  j.control = control; // until the simulation reports back
  // A roundabout added or removed changes the junction itself: pick the new one once the simulation reports it.
  if (control === 4 || j.ringWay !== undefined) {
    selectedJunction = null;
    reselectAt = { x: j.x, z: j.z };
  }
  refreshSelection();
  flash(`${name} now has ${CONTROL_NAMES[control]} (${money(result.cost)}).`);
}

function setJunctionGreen(share: number): void {
  const j = junctions.find((candidate) => candidate.id === selectedJunction);
  if (!j || !currentMapData || j.control !== 2) return;
  if (Math.abs(junctionGreen(j.id) - share) < 0.01) return;
  if (!runEdit({ t: 'junction', at: xz(j), from: 2, to: 2, green: Math.round(share * 100) / 100 })) {
    refreshSelection(); // put the slider back
    return;
  }
  flash(`Lights retimed: ${Math.round(share * 100)}% of green for the main road.`);
  if (scored()) announceAchievement(unlockAchievement('retimer'));
}

/** Prices in the road panel, for the current difficulty. */
function refreshRoadPrices(): void {
  toolsUi.setRoadPrices({
    direction: money(price(COSTS.oneWay)),
    speed: money(price(COSTS.speedLimit)),
    close: money(price(COSTS.closeRoad)),
  });
}
refreshRoadPrices();

function updateHint(): void {
  if (tool === 'draw') {
    toolsUi.setHint(
      draft
        ? 'Click to add a bend, or click another road to finish. Backspace removes the last bend, Esc cancels.'
        : 'Click an existing road to start the new one.',
    );
  } else if (tool === 'select') {
    toolsUi.setHint('Click a road to change its direction or speed limit, or a junction to choose who goes first. Drag or use the arrow keys to move the map.');
  } else {
    toolsUi.setHint(
      window.matchMedia('(pointer: coarse)').matches
        ? 'Drag to move, pinch to zoom, twist with two fingers to turn.'
        : 'Drag or use the arrow keys (or WASD) to move the map, right-drag to turn it, scroll to zoom.',
    );
  }
}

function setTool(next: Tool): void {
  if (next === 'draw' && !roadToolUnlocked()) {
    flash('Build road unlocks with your first star. New roads are expensive: try signs, lights and one-way streets first.', 'info', 6000);
    return;
  }
  if (next !== tool) sounds.click();
  if (next === 'select') tutorial.notify('tool-edit');
  tool = next;
  draft = null;
  if (tool !== 'select') {
    selection = null;
    selectedJunction = null;
    selectedCrossing = null;
    refreshSelection();
  }
  setOverlay(hoverOverlay, null, COLORS.hover);
  hoverKey = '';
  updateDrawPreview();
  toolsUi.setTool(tool);
  renderer.domElement.style.cursor = tool === 'pan' ? '' : 'crosshair';
  updateHint();
}

/** Snap radius scales with zoom so snapping feels the same near and far. */
function snapRadius(): number {
  return THREE.MathUtils.clamp(camera.position.distanceTo(controls.target) * 0.025, 4, 40);
}

function updateDrawPreview(): void {
  snapMarker.visible = false;
  if (tool !== 'draw' || !cursorPoint) {
    setOverlay(previewOverlay, null, COLORS.free);
    return;
  }

  const target = cursorHit ? cursorHit.point : cursorPoint;
  const r = snapRadius() * 0.35;
  snapMarker.position.set(target.x, 0.6, target.z);
  snapMarker.scale.set(r, r, r);
  (snapMarker.material as THREE.MeshBasicMaterial).color.set(cursorHit ? 0x2563eb : 0x94a3b8);
  snapMarker.visible = true;

  if (!draft) {
    setOverlay(previewOverlay, null, COLORS.free);
    return;
  }
  const path = smoothPath([draft.start.point, ...draft.points, target]);
  // Blue when the next click would finish on a road, grey for a bend point.
  setOverlay(previewOverlay, path, cursorHit ? COLORS.snapped : COLORS.free, 6);
}

// ---------------------------------------------------------------- Roundabout size

/** White handle on the selected roundabout's ring: drag it to resize. */
const sizeHandle = new THREE.Mesh(
  new THREE.CircleGeometry(1, 32),
  new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, depthWrite: false }),
);
sizeHandle.rotation.x = -Math.PI / 2;
sizeHandle.renderOrder = 4;
sizeHandle.visible = false;
const sizeHandleRim = new THREE.Mesh(
  new THREE.RingGeometry(1, 1.35, 32),
  new THREE.MeshBasicMaterial({ color: 0x2563eb, transparent: true, opacity: 0.95, depthWrite: false }),
);
sizeHandleRim.renderOrder = 4;
sizeHandle.add(sizeHandleRim);
scene.add(sizeHandle);
/** A drag of the size handle in progress. */
let resizing: { j: JunctionState; radius: number } | null = null;

function selectedRoundabout(): JunctionState | null {
  const j = junctions.find((candidate) => candidate.id === selectedJunction);
  return j && j.radius !== undefined && tool === 'select' ? j : null;
}

/** The ground direction pointing right on screen, so the handle sits on the side of the ring facing the player. */
function screenRight(): LocalPoint {
  const forward = new THREE.Vector3();
  camera.getWorldDirection(forward);
  const length = Math.hypot(forward.x, forward.z) || 1;
  return { x: -forward.z / length, z: forward.x / length };
}

function placeSizeHandle(): void {
  const j = selectedRoundabout();
  sizeHandle.visible = j !== null;
  if (!j) return;
  const radius = resizing?.radius ?? (j.radius as number);
  const right = screenRight();
  const r = Math.max(2.2, snapRadius() * 0.32);
  sizeHandle.position.set(j.x + right.x * radius, 0.8, j.z + right.z * radius);
  sizeHandle.scale.set(r, r, r);
}

function handleScreenDistance(clientX: number, clientY: number): number {
  if (!sizeHandle.visible) return Infinity;
  const v = sizeHandle.position.clone().project(camera);
  const rect = renderer.domElement.getBoundingClientRect();
  return Math.hypot(rect.left + ((v.x + 1) / 2) * rect.width - clientX, rect.top + ((1 - v.y) / 2) * rect.height - clientY);
}

function resizePrice(j: JunctionState, radius: number): number {
  if (!currentMapData || !currentProjection || !roadIndex || !currentEnvironment) return 0;
  try {
    const quote = resizeQuote(
      currentMapData,
      { t: 'rsize', at: xz(j), radius },
      { projection: currentProjection, index: roadIndex, buildings: currentEnvironment.buildingEntries },
    );
    return price(quote.cost);
  } catch {
    return 0;
  }
}

/** Outline of the roundabout at a new size while the player chooses it (null clears it). */
function previewRoundabout(radius: number | null): void {
  const j = selectedRoundabout();
  setOverlay(previewOverlay, j && radius !== null ? circlePoints(j, radius, 64) : null, COLORS.snapped, 7);
}

async function resizeSelectedRoundabout(radius: number): Promise<void> {
  const j = selectedRoundabout();
  if (!j || !currentMapData || !currentProjection || !roadIndex || !currentEnvironment) return;
  const size = Math.round(THREE.MathUtils.clamp(radius, MIN_ROUNDABOUT_RADIUS, MAX_ROUNDABOUT_RADIUS));
  if (Math.abs(size - (j.radius as number)) < 0.5) {
    refreshSelection();
    return;
  }
  const op: EditOp = { t: 'rsize', at: xz(j), radius: size };
  let quote;
  try {
    quote = resizeQuote(currentMapData, op, { projection: currentProjection, index: roadIndex, buildings: currentEnvironment.buildingEntries });
  } catch (error) {
    flash(error instanceof Error ? error.message : String(error), 'error');
    return;
  }
  const knocked = quote.demolition.ids.length;
  const total = price(quote.cost);
  if (total > budgetLeft()) {
    flash(`Making it ${size * 2} m across costs ${formatMoney(total)}. Only ${formatMoney(budgetLeft())} is left.`, 'error', 6000);
    refreshSelection();
    return;
  }
  if (knocked) {
    previewRoundabout(size);
    const ok = await confirmDialog.ask({
      title: `Knock down ${knocked} building${knocked > 1 ? 's' : ''}?`,
      body: 'The bigger roundabout runs through people\'s homes and shops. Demolition is the most expensive change in the game.',
      lines: [
        [`Roundabout, ${size * 2} m across`, money(price(quote.works))],
        [`Demolition, ${knocked} building${knocked > 1 ? 's' : ''}`, money(price(quote.demolition.cost))],
        ['Total', money(total)],
      ],
      confirm: `Resize for ${money(total)}`,
      cancel: 'Keep the buildings',
    });
    previewRoundabout(null);
    if (!ok) {
      refreshSelection();
      return;
    }
  }
  const centre = { x: j.x, z: j.z };
  const result = runEdit(op);
  if (!result) {
    refreshSelection();
    return;
  }
  selectedJunction = null;
  reselectAt = centre;
  refreshSelection();
  flash(`Roundabout resized to ${size * 2} m across (${money(result.cost)}).`);
}

// ---------------------------------------------------------------- Road letters

/** Letters on the map at each road into the selected junction, matching the junction panel. */
const armTagLayer = document.createElement('div');
armTagLayer.className = 'arm-tags';
viewport.appendChild(armTagLayer);
let armTags: { el: HTMLButtonElement; at: THREE.Vector3; centre: THREE.Vector3 }[] = [];
armTagLayer.addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-arm-tag]');
  if (button) selectArm(Number(button.dataset.armTag));
});

function showArmTags(j: JunctionState | null, arms: Arm[], selected: number): void {
  if (!j || arms.length === 0) {
    armTagLayer.replaceChildren();
    armTags = [];
    return;
  }
  armTags = arms.map((arm, i) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'arm-tag';
    el.dataset.armTag = String(i);
    el.textContent = arm.label;
    el.title = `${arm.road}: click to choose its signs`;
    el.setAttribute('aria-pressed', String(i === selected));
    const reach = THREE.MathUtils.clamp(arm.reach, 10, 24);
    return { el, at: new THREE.Vector3(j.x + arm.dir.x * reach, 1, j.z + arm.dir.z * reach), centre: new THREE.Vector3(j.x, 1, j.z) };
  });
  armTagLayer.replaceChildren(...armTags.map((t) => t.el));
  placeArmTags();
}

function placeArmTags(): void {
  armTagLayer.hidden = !gameActive || menu.isOpen || confirmDialog.isOpen;
  if (!armTags.length || armTagLayer.hidden) return;
  const rect = renderer.domElement.getBoundingClientRect();
  const v = new THREE.Vector3();
  const c = new THREE.Vector3();
  const toPx = (p: THREE.Vector3): [number, number] => [((p.x + 1) / 2) * rect.width, ((1 - p.y) / 2) * rect.height];
  for (const tag of armTags) {
    v.copy(tag.at).project(camera);
    c.copy(tag.centre).project(camera);
    const visible = v.z < 1 && Math.abs(v.x) < 1.1 && Math.abs(v.y) < 1.1;
    tag.el.hidden = !visible;
    if (!visible) continue;
    // At least 40 px out from the junction, so the letters don't pile up when zoomed out.
    const [cx, cy] = toPx(c);
    let [x, y] = toPx(v);
    const d = Math.hypot(x - cx, y - cy);
    if (d < 40 && d > 0.01) [x, y] = [cx + ((x - cx) / d) * 40, cy + ((y - cy) / d) * 40];
    tag.el.style.transform = `translate(${x - 13}px, ${y - 13}px)`;
  }
}

// ---------------------------------------------------------------- Keyboard panning

/** Arrow keys and WASD held down. */
const panKeys = new Set<string>();
const PAN_KEYS: Record<string, [number, number]> = {
  ArrowUp: [0, 1],
  KeyW: [0, 1],
  ArrowDown: [0, -1],
  KeyS: [0, -1],
  ArrowLeft: [-1, 0],
  KeyA: [-1, 0],
  ArrowRight: [1, 0],
  KeyD: [1, 0],
};
let lastPanTime = performance.now();

/** Move the camera and its target together along the ground, faster when zoomed out. */
function keyboardPan(now: number): void {
  const dt = Math.min(0.1, (now - lastPanTime) / 1000);
  lastPanTime = now;
  if (!panKeys.size || !gameActive || menu.isOpen || confirmDialog.isOpen) return;
  let side = 0;
  let ahead = 0;
  for (const code of panKeys) {
    const [x, y] = PAN_KEYS[code] ?? [0, 0];
    side += x;
    ahead += y;
  }
  if (!side && !ahead) return;
  const right = screenRight();
  const forward = { x: right.z, z: -right.x };
  const speed = camera.position.distanceTo(controls.target) * 0.6 * dt;
  const length = Math.hypot(side, ahead);
  const dx = ((right.x * side + forward.x * ahead) / length) * speed;
  const dz = ((right.z * side + forward.z * ahead) / length) * speed;
  camera.position.x += dx;
  camera.position.z += dz;
  controls.target.x += dx;
  controls.target.z += dz;
}

window.addEventListener('keyup', (event) => panKeys.delete(event.code));
window.addEventListener('blur', () => panKeys.clear());

// ---------------------------------------------------------------- Pointer input

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let pointerDown: { x: number; y: number; button: number } | null = null;

function groundPointAt(clientX: number, clientY: number): LocalPoint | null {
  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const hit = raycaster.intersectObject(ground)[0];
  return hit ? { x: hit.point.x, z: hit.point.z } : null;
}

// Grabbing the roundabout's size handle: before the map controls see the press, so the map doesn't pan.
renderer.domElement.addEventListener(
  'pointerdown',
  (event: PointerEvent) => {
    const j = selectedRoundabout();
    if (!j || event.button !== 0 || handleScreenDistance(event.clientX, event.clientY) > 22) return;
    event.stopImmediatePropagation();
    renderer.domElement.setPointerCapture(event.pointerId);
    resizing = { j, radius: j.radius as number };
    renderer.domElement.style.cursor = 'grabbing';
  },
  { capture: true },
);

renderer.domElement.addEventListener('pointermove', (event: PointerEvent) => {
  if (resizing) {
    const p = groundPointAt(event.clientX, event.clientY);
    if (p) {
      const raw = Math.hypot(p.x - resizing.j.x, p.z - resizing.j.z);
      resizing.radius = Math.round(THREE.MathUtils.clamp(raw, MIN_ROUNDABOUT_RADIUS, MAX_ROUNDABOUT_RADIUS));
      previewRoundabout(resizing.radius);
      const same = Math.abs(resizing.radius - (resizing.j.radius as number)) < 0.5;
      toolsUi.setHint(same ? 'Drag out to make the roundabout bigger, or in to make it smaller.' : `Let go to make it ${resizing.radius * 2} m across, ${money(resizePrice(resizing.j, resizing.radius))}.`);
    }
    return;
  }
  if (tool === 'pan') return;
  // While a button is held the map is being dragged: no hover highlights to work out.
  if (event.buttons !== 0) return;
  // At most once a frame, however fast the mouse reports.
  hoverAt = { x: event.clientX, y: event.clientY };
  if (!hoverQueued) {
    hoverQueued = true;
    requestAnimationFrame(updateHover);
  }
});

function updateHover(): void {
  hoverQueued = false;
  const at = hoverAt;
  if (!at || tool === 'pan' || resizing) return;
  const event = { clientX: at.x, clientY: at.y };
  if (tool === 'select') renderer.domElement.style.cursor = handleScreenDistance(event.clientX, event.clientY) <= 22 ? 'grab' : 'crosshair';
  cursorPoint = groundPointAt(event.clientX, event.clientY);
  cursorHit = cursorPoint && roadIndex ? findNearestRoad(roadIndex, cursorPoint, snapRadius()) : null;

  if (tool === 'draw') {
    updateDrawPreview();
  } else if (tool === 'select') {
    const j = cursorPoint ? junctionAt(cursorPoint, snapRadius()) : null;
    snapMarker.visible = j !== null;
    if (j) {
      const r = Math.max(7, snapRadius() * 0.45);
      snapMarker.position.set(j.x, 0.6, j.z);
      snapMarker.scale.set(r, r, r);
      (snapMarker.material as THREE.MeshBasicMaterial).color.set(0x60a5fa);
    }
    // Only rebuild the highlight when the mouse moves onto another section.
    const key = !j && cursorHit ? `${cursorHit.segment.wayId}:${cursorHit.segment.segIndex}` : '';
    if (key !== hoverKey) {
      hoverKey = key;
      setOverlay(hoverOverlay, !j && cursorHit ? sectionPoints(cursorHit) : null, COLORS.hover, 9);
    }
  }
}

renderer.domElement.addEventListener('pointerdown', (event: PointerEvent) => {
  pointerDown = { x: event.clientX, y: event.clientY, button: event.button };
});

renderer.domElement.addEventListener('pointerup', (event: PointerEvent) => {
  if (resizing) {
    const { radius } = resizing;
    resizing = null;
    previewRoundabout(null);
    renderer.domElement.style.cursor = 'crosshair';
    updateHint();
    void resizeSelectedRoundabout(radius);
    return;
  }
  const down = pointerDown;
  pointerDown = null;
  // A drag pans the map; only a near-stationary left click uses the tool.
  if (!down || down.button !== 0 || Math.hypot(event.clientX - down.x, event.clientY - down.y) > CLICK_TOLERANCE_PX) {
    return;
  }
  const point = groundPointAt(event.clientX, event.clientY);
  if (!point || !roadIndex) return;
  const hit = findNearestRoad(roadIndex, point, snapRadius());

  if (tool === 'draw') {
    if (!draft) {
      if (hit) {
        draft = { start: hit, points: [] };
      } else {
        flash('Start the new road on an existing road.');
      }
    } else if (hit && Math.hypot(hit.point.x - draft.start.point.x, hit.point.z - draft.start.point.z) > MIN_ROAD_LENGTH_M) {
      void finishRoad(hit);
    } else {
      const last = draft.points[draft.points.length - 1] ?? draft.start.point;
      if (Math.hypot(point.x - last.x, point.z - last.z) > 5) {
        draft.points.push(point);
      }
    }
    updateDrawPreview();
    updateHint();
  } else if (tool === 'select') {
    const j = junctionAt(point, snapRadius());
    if (!j || j.id !== selectedJunction) selectedArmBearing = null;
    selectedJunction = j ? j.id : null;
    if (j) tutorial.notify('junction-selected');
    // Pedestrian crossings first: they sit on a road.
    let crossing = life().pedestrians && !j && currentMapData && currentProjection ? crossingAt(currentMapData, currentProjection, point, Math.max(4, snapRadius() * 0.5)) : null;
    // On a divided road, a click on the other half picks that road, not the crossing next to it.
    if (crossing && hit && currentProjection && !currentMapData?.ways.find((w) => w.id === hit.segment.wayId)?.nodes.includes(crossing.id)) {
      const c = currentProjection.toLocal(crossing.lat, crossing.lon);
      if (Math.hypot(c.x - point.x, c.z - point.z) > 2.5) crossing = null;
    }
    selectedCrossing = crossing ? crossing.id : null;
    selection = !j && !crossing && hit ? { wayId: hit.segment.wayId, segIndex: hit.segment.segIndex, point: hit.point } : null;
    refreshSelection();
  }
});

window.addEventListener('keydown', (event: KeyboardEvent) => {
  if ((event.target as HTMLElement | null)?.closest('input, textarea')) return;
  if (confirmDialog.isOpen) return;
  if (menu.isOpen) {
    if (event.key === 'Escape' && gameActive) resumeGame();
    return;
  }
  if (!gameActive) return;

  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    draft = null;
    undo();
    updateDrawPreview();
    return;
  }
  if (PAN_KEYS[event.code] && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    panKeys.add(event.code);
    return;
  }
  switch (event.key) {
    case ' ':
      event.preventDefault();
      setSimSpeed(simSpeed === 0 ? 1 : 0);
      break;
    case 'h':
    case 'H':
      scorePanel.toggleCollapsed();
      break;
    case 'j':
    case 'J':
      setJamMap(!jamMapVisible);
      break;
    case '1':
      setTool('select');
      break;
    case '2':
      setTool('pan');
      break;
    case '3':
      setTool('draw');
      break;
    case 'Escape':
      if (draft) {
        draft = null;
        updateDrawPreview();
        updateHint();
      } else if (selection || selectedJunction !== null || selectedCrossing !== null) {
        selection = null;
        selectedJunction = null;
        selectedCrossing = null;
        refreshSelection();
      } else if (tool !== 'select') {
        setTool('select');
      } else {
        pauseGame();
      }
      break;
    case 'Backspace':
      if (draft) {
        event.preventDefault();
        if (draft.points.length) draft.points.pop();
        else draft = null;
        updateDrawPreview();
        updateHint();
      } else if (selection) {
        event.preventDefault();
        deleteSelection();
      }
      break;
    case 'Delete':
      deleteSelection();
      break;
  }
});

// ---------------------------------------------------------------- Loop

window.setInterval(refreshStats, 1000);

/** Rolling frame statistics for the ?debug hook (render-call time includes driver work). */
const frameStats = { renderMs: 0, frames: 0 };
renderer.setAnimationLoop(() => {
  adaptResolution(performance.now());
  keyboardPan(performance.now());
  controls.update();
  placeSizeHandle();
  placeArmTags();
  drawCars(performance.now());
  const t0 = performance.now();
  renderer.render(scene, camera);
  frameStats.renderMs = frameStats.renderMs * 0.9 + (performance.now() - t0) * 0.1;
  frameStats.frames += 1;
});

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  // The window may have moved to a screen with another pixel density.
  resolution.cap = Math.min(window.devicePixelRatio, settings.graphics === 'high' ? 2 : 1);
  resolution.ratio = Math.min(resolution.ratio, resolution.cap);
  renderer.setPixelRatio(resolution.ratio);
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// Test hook for end-to-end checks: open the app with ?debug to expose it.
if (new URLSearchParams(window.location.search).has('debug')) {
  Object.assign(window, {
    __trafficFixer: {
      toScreen(x: number, z: number): { x: number; y: number } {
        const v = new THREE.Vector3(x, 0, z).project(camera);
        const rect = renderer.domElement.getBoundingClientRect();
        return { x: rect.left + ((v.x + 1) / 2) * rect.width, y: rect.top + ((1 - v.y) / 2) * rect.height };
      },
      state: () => ({
        tool,
        ways: currentMapData?.ways.length ?? 0,
        roadWays: currentMapData?.ways.filter(isDrivableWay).length ?? 0,
        graph: graphSummary && {
          nodeCount: graphSummary.nodeCount,
          edgeCount: graphSummary.edgeCount,
          signalCount: graphSummary.signalCount,
        },
        vehicles: vehicleCount,
        pedestrians: pedestrianMesh.count,
        selection,
        undo: undoStack.length,
        budgetSpent,
      }),
      frame: () => ({
        renderMs: Math.round(frameStats.renderMs * 10) / 10,
        drawCalls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        lines: renderer.info.render.lines,
        frames: frameStats.frames,
        pixelRatio: resolution.ratio,
        frameMs: Math.round(resolution.frameMs * 10) / 10,
      }),
      setGraphics: (quality: 'low' | 'high') => {
        settings = { ...settings, graphics: quality };
        applyGraphics();
      },
      junctions: () => junctions.map((j) => ({ ...j })),
      /** Hold the lighting at an hour (null follows the game clock again). */
      daylight: (hour: number | null) => {
        daylightHold = hour;
        if (hour !== null) applyDaylight(hour);
      },
      budgetLeft: () => budgetLeft(),
      /** Where the first pedestrian on the map stands, if any. */
      firstPedestrian: () => {
        if (!pedestrianMesh.count) return null;
        const m = pedestrianMesh.instanceMatrix.array as Float32Array;
        return { x: m[12], z: m[14] };
      },
      /** Testing only: centre the view on a point, from `distance` metres away. */
      lookAt: (x: number, z: number, distance = 160) => {
        const offset = camera.position.clone().sub(controls.target).setLength(distance);
        controls.target.set(x, 0, z);
        camera.position.copy(controls.target).add(offset);
        controls.update();
      },
      /** Testing only: spend less so expensive edits can be tried. */
      grantBudget: (amount: number) => {
        budgetSpent -= amount;
        refreshProgress();
      },
      vehicleBuffer: () => Array.from(carMesh.instanceMatrix.array.slice(0, vehicleCount * 16)),
    },
  });
}

// ---------------------------------------------------------------- Menus

function openPauseMenu(): void {
  if (gameActive && !menu.isOpen) pauseGame();
}

function pauseGame(): void {
  draft = null;
  updateDrawPreview();
  postToWorker({ type: 'set-paused', payload: true });
  menu.showPause();
}

function resumeGame(): void {
  postToWorker({ type: 'set-paused', payload: false });
  menu.hide();
}

const menu = createMenu(
  app,
  () => settings,
  {
    daily: () => {
      const today = dailyChallenge();
      const result = dailyResults()[today.key];
      const streak = dailyStreak();
      const parts = [
        result ? `${result.stars} star${result.stars === 1 ? '' : 's'} today` : 'not played yet',
        streak > 1 ? `${streak}-day streak` : '',
      ].filter(Boolean);
      return { town: today.location.name.split(',')[0], detail: parts.join(', ') };
    },
    achievements: () => {
      const unlocked = unlockedAchievements();
      return ACHIEVEMENTS.map((a) => ({ label: a.label, hint: a.hint, unlocked: Boolean(unlocked[a.id]) }));
    },
  },
  {
  onNewGame: (location, chosen, life) => {
    settings = { ...settings, difficulty: chosen, life };
    saveSettings(settings);
    void startNewGame(location, { mode: 'free', seed: SCORING_SEED, vehicleCount: settings.vehicleCount, difficulty: chosen, life });
  },
  onDaily: () => startDaily(),
  onShare: () => void shareFix(),
  onTutorial: () => {
    resumeGame();
    tutorial.start();
  },
  onContinue: () => void continueGame(),
  onSettingsChange: (next) => {
    const vehiclesChanged = next.vehicleCount !== settings.vehicleCount;
    settings = next;
    saveSettings(settings);
    setSoundEnabled(settings.sound);
    applyGraphics();
    if (vehiclesChanged && currentMapData) sendGraph('update-graph');
  },
  onResume: () => resumeGame(),
  onSaveAndQuit: () => {
    void saveNow().then(() => openMainMenu());
  },
});

window.addEventListener('beforeunload', () => {
  if (gameActive) void saveNow();
});

setTool('pan');
// Background town for the start screen; ?map=sample skips the menu (used by tests).
const backdrop = sampleTown();
showMap(backdrop, 'Sample town');
const testMap = DEV_MAP;
/** Test towns: ?life=parking,pedestrians turns town life on. */
const DEV_LIFE = lifeOf({
  parking: /parking/.test(new URLSearchParams(window.location.search).get('life') ?? ''),
  pedestrians: /pedestrians/.test(new URLSearchParams(window.location.search).get('life') ?? ''),
});
if (testMap === 'stress') {
  // Performance testing: a realistic 2 x 2 km town (~6,000 buildings). Loaded on demand, not in the normal bundle.
  void import('./dev/stressMap').then(({ createStressMap }) => {
    const t0 = performance.now();
    const stress = createStressMap(45.075, 25.435);
    currentLocation = { name: 'Stress town', lat: 45.075, lon: 25.435, sizeM: 2000 };
    scoring = { seed: SCORING_SEED, vehicleCount: settings.vehicleCount, places: placesFromMap(stress), baseline: null, lastTest: null, bestTest: null, runs: scoringRunsForThisDevice(), life: DEV_LIFE };
    showMap(stress, 'Stress town (generated)');
    console.info(`stress town shown in ${Math.round(performance.now() - t0)} ms`);
    resetScorePanel();
    beginPlaying();
    void measureBaseline(stress);
  });
} else if (testMap === 'sample') {
  currentLocation = { name: 'Sample town', lat: 0, lon: 0, sizeM: 720 };
  const sample = backdrop;
  scoring = {
    seed: SCORING_SEED,
    vehicleCount: settings.vehicleCount,
    places: placesFromMap(sample),
    baseline: null,
    lastTest: null,
    bestTest: null,
    runs: scoringRunsForThisDevice(),
    life: DEV_LIFE,
  };
  refreshStreetLife();
  sendGraph('build-graph');
  resetScorePanel();
  beginPlaying();
  void measureBaseline(sample);
} else if (new URLSearchParams(window.location.search).has('balance')) {
  // Developer page: checks the star targets on the daily towns (see dev/balancePage.ts).
  void import('./dev/balancePage').then((page) => page.runBalancePage(app));
}

// Desktop app: a trafficfixer:// link opened while the game runs (or that started it).
desktop?.onOpenFix((hash) => {
  void (async () => {
    if (gameActive) {
      const ok = await confirmDialog.ask({
        title: 'Open the shared fix?',
        body: 'Someone shared their fix for a town. Your current game is saved first, so you can continue it later.',
        confirm: 'Open the shared fix',
        cancel: 'Keep playing',
      });
      if (!ok) return;
      await saveNow();
    }
    await openSharedLink(hash);
  })();
});

if (DEV_MAP || new URLSearchParams(window.location.search).has('balance')) {
  // Handled above.
} else if (window.location.hash.startsWith(SHARE_PREFIX)) {
  void openSharedLink(window.location.hash);
} else {
  void openMainMenu();
}
