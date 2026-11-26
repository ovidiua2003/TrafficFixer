import type { Direction } from '../services/roadGraph';
import { SIGN_CODES, SIGN_NAMES, type CrossingKind, type ParkingRule, type SignCode } from '../game/signs';
import { icons } from './icons';
import { SIGN_SVG, STREET_SIGN_SVG } from './signArt';

export type Tool = 'pan' | 'draw' | 'select';

export interface RoadInfo {
  name: string;
  type: string;
  lengthM: number;
  direction: Direction;
  speedKmh: number;
  /** Lanes each way, 1 or 2, and the price to widen this section. */
  lanes: number;
  widenPrice: string;
  /** Parking on this section (only in games with parked cars, on side streets), and the price of each choice. */
  parking: { rule: ParkingRule; prices: Record<ParkingRule, string> } | null;
  /** Price of a pedestrian crossing here (games with pedestrians), or null. */
  crossingPrice: string | null;
}

export interface CrossingInfo {
  road: string;
  kind: CrossingKind;
  /** Prices to switch to the other kind, and to remove the crossing. */
  prices: Record<CrossingKind, string>;
  removePrice: string;
}

/** Junction control codes as the engine reports them. */
export type ControlCode = 1 | 2 | 3 | 4;

export interface JunctionInfo {
  name: string;
  roads: number;
  control: ControlCode;
  /** Main road's share of green, 0.2-0.8, when the junction has lights. */
  green: number;
  /** Price to switch to each control from the current one. */
  prices: Record<ControlCode, string>;
  retimePrice: string;
  /** The roads meeting here, for signs. */
  arms: ArmInfo[];
  /** Index into arms of the road whose signs are being edited. */
  selectedArm: number | null;
  signPrice: string;
  /** Set for a roundabout: its size (ring radius, m) and the range it can be resized to. */
  size: { radius: number; min: number; max: number } | null;
}

export interface ArmInfo {
  /** Letter shown on the map at this road ("A"). */
  label: string;
  /** Road name, or what kind of road it is when it has none. */
  road: string;
  /** What kind of road ("Main road"), shown under a named road. */
  kind: string;
  signs: SignCode[];
  /** Cars can drive in from this road (needed for give way, stop and turn signs). */
  inbound: boolean;
  /** Cars can drive out into this road (needed for no entry). */
  outbound: boolean;
}

/** Prices shown next to road edits. */
export interface RoadPrices {
  direction: string;
  speed: string;
  close: string;
}

export interface ToolsUiCallbacks {
  onToolChange(tool: Tool): void;
  onDirection(direction: Direction): void;
  onSpeed(kmh: number): void;
  onDelete(): void;
  onJunctionControl(control: ControlCode): void;
  onLanes(lanes: 1 | 2): void;
  onSelectArm(index: number): void;
  onToggleSign(code: SignCode): void;
  onGreenSplit(share: number): void;
  /** Resize the selected roundabout (ring radius, m). */
  onRoundaboutSize(radius: number): void;
  /** While the size slider moves: show the new size on the map; returns its price. Null when done. */
  onRoundaboutPreview(radius: number | null): string;
  onDeselect(): void;
  onUndo(): void;
  onParking(rule: ParkingRule): void;
  onAddCrossing(): void;
  onCrossingKind(kind: CrossingKind | 'none'): void;
}

export interface ToolsUi {
  setTool(tool: Tool): void;
  setHint(text: string): void;
  showRoad(info: RoadInfo | null): void;
  showJunction(info: JunctionInfo | null): void;
  showCrossing(info: CrossingInfo | null): void;
  setRoadPrices(prices: RoadPrices): void;
  setUndoAvailable(available: boolean): void;
  /** Lock a tool with a reason shown as its tooltip; clicking it still calls onToolChange so the game can explain. */
  setToolLocked(tool: Tool, reason: string | null): void;
}

const TOOLS: { tool: Tool; label: string; icon: string; key: string }[] = [
  { tool: 'select', label: 'Edit', icon: icons.edit, key: '1' },
  { tool: 'pan', label: 'Move', icon: icons.move, key: '2' },
  { tool: 'draw', label: 'Build road', icon: icons.road, key: '3' },
];

const CONTROLS: { control: ControlCode; label: string; icon: string; help: string }[] = [
  { control: 1, label: 'Priority', icon: icons.priority, help: 'The busiest road goes first; side roads give way.' },
  { control: 3, label: 'All stop', icon: icons.stop, help: 'Everyone stops, then goes in turn. Calms traffic, slows it too.' },
  { control: 2, label: 'Lights', icon: icons.signal, help: 'Traffic lights take turns between the two directions.' },
  { control: 4, label: 'Roundabout', icon: icons.roundabout, help: 'A one-way ring round an island. Cars entering give way to cars already on it. Good for steady traffic from all sides; needs about 12 m of road before the next junction.' },
];

const PARKING: { rule: ParkingRule; label: string; art: string; help: string }[] = [
  { rule: 'yes', label: 'Allowed', art: '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="4" y="4" width="56" height="56" rx="8" fill="#1f5fbf"/><text x="32" y="47" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="40" fill="#fff">P</text></svg>', help: 'Cars park along the kerb. They narrow the street and hold traffic up as they pull in and out.' },
  { rule: 'no', label: 'No parking', art: STREET_SIGN_SVG.np, help: 'No parked cars, but drivers still stop briefly to drop off or deliver.' },
  { rule: 'nostop', label: 'No stopping', art: STREET_SIGN_SVG.nx, help: 'Nobody parks or stops here: the lane stays clear.' },
];

const CROSSING_HELP: Record<CrossingKind, string> = {
  zebra: 'Drivers stop for anyone waiting to cross. Cheap, but a busy crossing holds traffic up often.',
  signals: 'People press a button and wait for their green; cars get at least 20 s of green between them. Fewer stops for busy crossings.',
};

const DIRECTIONS: { direction: Direction; label: string; icon: string }[] = [
  { direction: 'both', label: 'Two-way', icon: icons.twoWay },
  { direction: 'forward', label: 'One-way', icon: icons.oneWayForward },
  { direction: 'backward', label: 'One-way', icon: icons.oneWayBackward },
];

export function createToolsUi(root: HTMLElement, speeds: readonly number[], callbacks: ToolsUiCallbacks): ToolsUi {
  root.insertAdjacentHTML(
    'beforeend',
    `<div class="dock slab" role="toolbar" aria-label="Tools">
       ${TOOLS.map(
         (t) =>
           `<button type="button" class="dock__tool" data-tool="${t.tool}" title="${t.label} (${t.key})">
              ${t.icon}<span class="dock__label">${t.label}</span><kbd>${t.key}</kbd>
            </button>`,
       ).join('')}
       <span class="dock__divider" aria-hidden="true"></span>
       <button type="button" class="dock__tool dock__tool--undo" data-action="undo" title="Undo (Ctrl+Z)" disabled>
         ${icons.undo}<span class="dock__label">Undo</span>
       </button>
     </div>
     <div class="tool-hint" aria-live="polite" hidden></div>
     <aside class="road-panel slab" hidden aria-label="Selected road">
       <header class="road-panel__head">
         <div>
           <h2 class="road-panel__name"></h2>
           <div class="road-panel__meta"></div>
         </div>
         <button type="button" class="icon-button road-panel__close" aria-label="Close">${icons.close}</button>
       </header>
       <div class="road-panel__group">
         <div class="road-panel__label" id="dir-label">Direction <span class="price" data-price="direction"></span></div>
         <div class="road-panel__directions" role="group" aria-labelledby="dir-label">
           ${DIRECTIONS.map(
             (d) =>
               `<button type="button" class="chip-button" data-direction="${d.direction}" aria-label="${d.label}${d.direction === 'both' ? '' : d.direction === 'forward' ? ', along the arrows' : ', against the arrows'}">${d.icon}<span>${d.label}</span></button>`,
           ).join('')}
         </div>
       </div>
       <div class="road-panel__group">
         <div class="road-panel__label" id="speed-label">Speed limit <span class="price" data-price="speed"></span></div>
         <div class="road-panel__speeds" role="group" aria-labelledby="speed-label">
           ${speeds
             .map(
               (kmh) =>
                 `<button type="button" class="speed-sign" data-speed="${kmh}" aria-label="${kmh} km/h"><span>${kmh}</span></button>`,
             )
             .join('')}
         </div>
       </div>
       <div class="road-panel__group">
         <div class="road-panel__label" id="lanes-label">Lanes each way <span class="price" data-widen-price></span></div>
         <div class="road-panel__lanes" role="group" aria-labelledby="lanes-label">
           <button type="button" class="chip-button chip-button--row" data-lanes="1"><span>1 lane</span></button>
           <button type="button" class="chip-button chip-button--row" data-lanes="2">${icons.lanes}<span>2 lanes</span></button>
         </div>
       </div>
       <div class="road-panel__group road-panel__parking" hidden>
         <div class="road-panel__label" id="parking-label">Parking <span class="price" data-parking-price></span></div>
         <div class="road-panel__directions" role="group" aria-labelledby="parking-label">
           ${PARKING.map(
             (p) =>
               `<button type="button" class="chip-button chip-button--sign" data-parking="${p.rule}" title="${p.help}"><span class="chip-sign">${p.art}</span><span>${p.label}</span></button>`,
           ).join('')}
         </div>
         <p class="junction-panel__help" data-parking-help></p>
       </div>
       <button type="button" class="road-panel__action road-panel__add-crossing" hidden><span class="chip-sign">${STREET_SIGN_SVG.pc}</span><span>Add a pedestrian crossing here</span><span class="price" data-crossing-price></span></button>
       <button type="button" class="road-panel__delete">${icons.trash}<span>Close this section</span><span class="price" data-price="close"></span></button>
     </aside>
     <aside class="road-panel crossing-panel slab" hidden aria-label="Selected pedestrian crossing">
       <header class="road-panel__head">
         <div>
           <h2 class="road-panel__name">Pedestrian crossing</h2>
           <div class="road-panel__meta" data-crossing-road></div>
         </div>
         <button type="button" class="icon-button road-panel__close" aria-label="Close">${icons.close}</button>
       </header>
       <div class="road-panel__group">
         <div class="road-panel__label" id="crossing-label">Who goes first</div>
         <div class="road-panel__directions" role="group" aria-labelledby="crossing-label">
           <button type="button" class="chip-button chip-button--control" data-crossing="zebra"><span class="chip-sign">${STREET_SIGN_SVG.pc}</span><span>Zebra</span><span class="price" data-crossing-kind-price="zebra"></span></button>
           <button type="button" class="chip-button chip-button--control" data-crossing="signals">${icons.signal}<span>Lights</span><span class="price" data-crossing-kind-price="signals"></span></button>
         </div>
         <p class="junction-panel__help" data-crossing-help></p>
       </div>
       <button type="button" class="road-panel__delete" data-crossing="none">${icons.trash}<span>Remove the crossing</span><span class="price" data-crossing-remove-price></span></button>
     </aside>
     <aside class="road-panel junction-panel slab" hidden aria-label="Selected junction">
       <header class="road-panel__head">
         <div>
           <h2 class="road-panel__name" data-junction-name></h2>
           <div class="road-panel__meta" data-junction-meta></div>
         </div>
         <button type="button" class="icon-button road-panel__close" aria-label="Close">${icons.close}</button>
       </header>
       <div class="road-panel__group">
         <div class="road-panel__label" id="control-label">Who goes first</div>
         <div class="road-panel__directions junction-controls" role="group" aria-labelledby="control-label">
           ${CONTROLS.map(
             (c) =>
               `<button type="button" class="chip-button chip-button--control" data-control="${c.control}" title="${c.help}">${c.icon}<span>${c.label}</span><span class="price" data-control-price="${c.control}"></span></button>`,
           ).join('')}
         </div>
         <p class="junction-panel__help" data-control-help></p>
       </div>
       <div class="road-panel__group junction-panel__size" hidden>
         <label class="road-panel__label" for="roundabout-size">Size <span class="price" data-size-price></span></label>
         <div class="green-split">
           <input id="roundabout-size" type="range" step="1" />
           <output for="roundabout-size" data-size-value></output>
         </div>
         <p class="junction-panel__help">Drag the slider, or the white handle on the ring. Bigger roundabouts take more traffic but cost more, and may need buildings knocked down.</p>
       </div>
       <button type="button" class="road-panel__delete junction-panel__remove-lights" hidden>${icons.trash}<span>Remove traffic lights</span><span class="price" data-remove-lights-price></span></button>
       <div class="road-panel__group junction-panel__timing" hidden>
         <label class="road-panel__label" for="green-split">Green for the main road <span class="price" data-retime-price></span></label>
         <div class="green-split">
           <input id="green-split" type="range" min="20" max="80" step="5" />
           <output for="green-split" data-green-value></output>
         </div>
       </div>
       <div class="road-panel__group">
         <div class="road-panel__label" id="signs-label">Signs <span class="price" data-sign-price></span></div>
         <p class="junction-panel__help junction-panel__help--top">Signs apply to drivers coming in on that road. The letters match the labels on the map.</p>
         <ul class="arm-list" aria-labelledby="signs-label" data-arms></ul>
         <div class="sign-palette" role="group" aria-label="Signs for the selected road" hidden>
           ${SIGN_CODES.map(
             (code) =>
               `<button type="button" class="sign-button" data-sign="${code}" aria-pressed="false" title="${SIGN_NAMES[code]}" aria-label="${SIGN_NAMES[code]}">${SIGN_SVG[code]}</button>`,
           ).join('')}
         </div>
         <p class="junction-panel__help" data-sign-help></p>
       </div>
     </aside>`,
  );

  const query = <T extends Element>(selector: string): T => {
    const element = root.querySelector<T>(selector);
    if (!element) throw new Error(`Missing UI element ${selector}`);
    return element;
  };
  const dock = query<HTMLDivElement>('.dock');
  const undoButton = query<HTMLButtonElement>('[data-action="undo"]');
  const hint = query<HTMLDivElement>('.tool-hint');
  const panel = query<HTMLElement>('.road-panel');
  const name = query<HTMLHeadingElement>('.road-panel__name');
  const meta = query<HTMLDivElement>('.road-panel__meta');
  const junctionPanel = query<HTMLElement>('.junction-panel');
  const junctionName = query<HTMLElement>('[data-junction-name]');
  const junctionMeta = query<HTMLElement>('[data-junction-meta]');
  const controlHelp = query<HTMLElement>('[data-control-help]');
  const timing = query<HTMLElement>('.junction-panel__timing');
  const greenInput = query<HTMLInputElement>('#green-split');
  const greenValue = query<HTMLOutputElement>('[data-green-value]');
  const retimePrice = query<HTMLElement>('[data-retime-price]');
  const removeLights = query<HTMLButtonElement>('.junction-panel__remove-lights');
  const armList = query<HTMLUListElement>('[data-arms]');
  const palette = query<HTMLElement>('.sign-palette');
  const signHelp = query<HTMLElement>('[data-sign-help]');
  const parkingGroup = query<HTMLElement>('.road-panel__parking');
  const addCrossing = query<HTMLButtonElement>('.road-panel__add-crossing');
  const crossingPanel = query<HTMLElement>('.crossing-panel');
  const sizeGroup = query<HTMLElement>('.junction-panel__size');
  const sizeInput = query<HTMLInputElement>('#roundabout-size');
  const sizeValue = query<HTMLOutputElement>('[data-size-value]');
  const sizePrice = query<HTMLElement>('[data-size-price]');
  let sizeNow = 0;
  const across = (radius: number): string => `${Math.round(radius * 2)} m across`;

  dock.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!button) return;
    if (button.dataset.tool) callbacks.onToolChange(button.dataset.tool as Tool);
    else if (button === undoButton) callbacks.onUndo();
  });
  panel.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!target) return;
    if (target.dataset.direction) callbacks.onDirection(target.dataset.direction as Direction);
    else if (target.dataset.speed) callbacks.onSpeed(Number(target.dataset.speed));
    else if (target.dataset.lanes) callbacks.onLanes(Number(target.dataset.lanes) === 2 ? 2 : 1);
    else if (target.dataset.parking) callbacks.onParking(target.dataset.parking as ParkingRule);
    else if (target === addCrossing) callbacks.onAddCrossing();
    else if (target.classList.contains('road-panel__delete')) callbacks.onDelete();
    else if (target.classList.contains('road-panel__close')) callbacks.onDeselect();
  });

  junctionPanel.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!target) return;
    if (target.dataset.control) callbacks.onJunctionControl(Number(target.dataset.control) as ControlCode);
    else if (target === removeLights) callbacks.onJunctionControl(1);
    else if (target.dataset.arm) callbacks.onSelectArm(Number(target.dataset.arm));
    else if (target.dataset.sign && !target.disabled) callbacks.onToggleSign(target.dataset.sign as SignCode);
    else if (target.classList.contains('road-panel__close')) callbacks.onDeselect();
  });
  sizeInput.addEventListener('input', () => {
    const radius = Number(sizeInput.value);
    sizeValue.textContent = across(radius);
    sizePrice.textContent = radius === sizeNow ? '' : callbacks.onRoundaboutPreview(radius);
  });
  sizeInput.addEventListener('change', () => {
    callbacks.onRoundaboutPreview(null);
    const radius = Number(sizeInput.value);
    if (radius !== sizeNow) callbacks.onRoundaboutSize(radius);
  });
  crossingPanel.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!target) return;
    if (target.dataset.crossing) callbacks.onCrossingKind(target.dataset.crossing as CrossingKind | 'none');
    else if (target.classList.contains('road-panel__close')) callbacks.onDeselect();
  });
  greenInput.addEventListener('input', () => {
    greenValue.textContent = `${greenInput.value}%`;
  });
  // Commit on release, so dragging the slider is one (paid) change.
  greenInput.addEventListener('change', () => callbacks.onGreenSplit(Number(greenInput.value) / 100));

  return {
    setTool(tool) {
      dock.querySelectorAll<HTMLButtonElement>('button[data-tool]').forEach((button) => {
        button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
      });
    },
    setHint(text) {
      hint.textContent = text;
      hint.hidden = text.length === 0;
    },
    showRoad(info) {
      panel.hidden = info === null;
      if (!info) return;
      junctionPanel.hidden = true;
      crossingPanel.hidden = true;
      parkingGroup.hidden = !info.parking;
      if (info.parking) {
        const now = info.parking.rule;
        panel.querySelectorAll<HTMLButtonElement>('button[data-parking]').forEach((button) => {
          const rule = button.dataset.parking as ParkingRule;
          button.setAttribute('aria-pressed', String(rule === now));
          button.title = `${PARKING.find((p) => p.rule === rule)?.help ?? ''}${rule === now ? '' : ` (${info.parking?.prices[rule]})`}`;
        });
        (panel.querySelector('[data-parking-help]') as HTMLElement).textContent = PARKING.find((p) => p.rule === now)?.help ?? '';
        (panel.querySelector('[data-parking-price]') as HTMLElement).textContent = now === 'yes' ? `${info.parking.prices.no} for signs` : '';
      }
      addCrossing.hidden = info.crossingPrice === null;
      (panel.querySelector('[data-crossing-price]') as HTMLElement).textContent = info.crossingPrice ?? '';
      name.textContent = info.name;
      meta.textContent = `${info.type[0].toUpperCase()}${info.type.slice(1)}, ${Math.round(info.lengthM)} m`;
      panel.querySelectorAll<HTMLButtonElement>('button[data-direction]').forEach((button) => {
        button.setAttribute('aria-pressed', String(button.dataset.direction === info.direction));
      });
      panel.querySelectorAll<HTMLButtonElement>('button[data-lanes]').forEach((button) => {
        button.setAttribute('aria-pressed', String(Number(button.dataset.lanes) === info.lanes));
      });
      (panel.querySelector('[data-widen-price]') as HTMLElement).textContent = info.lanes === 2 ? '' : `${info.widenPrice} to widen`;
      panel.querySelectorAll<HTMLButtonElement>('button[data-speed]').forEach((button) => {
        button.setAttribute('aria-pressed', String(Math.abs(Number(button.dataset.speed) - info.speedKmh) < 1));
      });
    },
    showJunction(info) {
      junctionPanel.hidden = info === null;
      if (!info) return;
      panel.hidden = true;
      crossingPanel.hidden = true;
      junctionName.textContent = info.name;
      junctionMeta.textContent = `Junction of ${info.roads} roads`;
      junctionPanel.querySelectorAll<HTMLButtonElement>('button[data-control]').forEach((button) => {
        button.setAttribute('aria-pressed', String(Number(button.dataset.control) === info.control));
      });
      junctionPanel.querySelectorAll<HTMLElement>('[data-control-price]').forEach((el) => {
        const code = Number(el.dataset.controlPrice) as ControlCode;
        el.textContent = code === info.control ? '' : info.prices[code];
      });
      controlHelp.textContent = CONTROLS.find((c) => c.control === info.control)?.help ?? '';
      timing.hidden = info.control !== 2;
      const percent = Math.round(info.green * 100);
      greenInput.value = String(percent);
      greenValue.textContent = `${percent}%`;
      retimePrice.textContent = info.retimePrice;
      removeLights.hidden = info.control !== 2;
      sizeGroup.hidden = !info.size;
      if (info.size) {
        sizeNow = Math.round(info.size.radius);
        sizeInput.min = String(info.size.min);
        sizeInput.max = String(info.size.max);
        sizeInput.value = String(sizeNow);
        sizeValue.textContent = across(sizeNow);
        sizePrice.textContent = '';
      }
      (junctionPanel.querySelector('[data-remove-lights-price]') as HTMLElement).textContent = info.prices[1];

      (junctionPanel.querySelector('[data-sign-price]') as HTMLElement).textContent = info.signPrice === 'free' ? 'free' : `${info.signPrice} each`;
      // A roundabout's entries already give way to the ring: no signs to place there.
      (armList.closest('.road-panel__group') as HTMLElement).hidden = info.arms.length === 0;
      armList.innerHTML = info.arms
        .map(
          (arm, i) =>
            `<li><button type="button" class="arm" data-arm="${i}" aria-pressed="${i === info.selectedArm}">
               <span class="arm__letter" aria-hidden="true">${arm.label}</span>
               <span class="arm__text"><span class="arm__label">${escapeHtml(arm.road)}</span><span class="arm__road">${[arm.kind, arm.inbound ? '' : 'One-way out of here'].filter(Boolean).join(', ')}</span></span>
               <span class="arm__signs">${arm.signs.map((c) => `<span class="arm__sign" title="${SIGN_NAMES[c]}">${SIGN_SVG[c]}</span>`).join('') || '<span class="arm__none">No signs</span>'}</span>
             </button></li>`,
        )
        .join('');
      const arm = info.selectedArm === null ? null : info.arms[info.selectedArm];
      palette.hidden = !arm;
      // Lights, all-way stops and roundabouts already decide who goes first.
      const ownRules = info.control !== 1;
      if (arm) {
        palette.querySelectorAll<HTMLButtonElement>('[data-sign]').forEach((button) => {
          const code = button.dataset.sign as SignCode;
          const applies = code === 'ne' ? arm.outbound : arm.inbound && !((code === 'gw' || code === 'st') && ownRules);
          button.disabled = !applies;
          button.setAttribute('aria-pressed', String(arm.signs.includes(code)));
        });
      }
      signHelp.textContent = !arm
        ? 'Pick a road, in the list or by its letter on the map.'
        : !arm.inbound
          ? 'This road is one-way out of the junction, so nobody comes in on it. Only No entry fits here.'
          : ownRules
            ? 'Turn bans and No entry work here. Give way and Stop only work where nothing else decides who goes first, so not with lights or an all-way stop.'
            : 'Give way and Stop make drivers on this road wait for the others. Turn signs are seen from a driver coming in on this road: left is their left. Blue signs allow only the way they point.';
    },
    showCrossing(info) {
      crossingPanel.hidden = info === null;
      if (!info) return;
      panel.hidden = true;
      junctionPanel.hidden = true;
      (crossingPanel.querySelector('[data-crossing-road]') as HTMLElement).textContent = info.road;
      crossingPanel.querySelectorAll<HTMLButtonElement>('.chip-button[data-crossing]').forEach((button) => {
        button.setAttribute('aria-pressed', String(button.dataset.crossing === info.kind));
      });
      crossingPanel.querySelectorAll<HTMLElement>('[data-crossing-kind-price]').forEach((el) => {
        const kind = el.dataset.crossingKindPrice as CrossingKind;
        el.textContent = kind === info.kind ? '' : info.prices[kind];
      });
      (crossingPanel.querySelector('[data-crossing-remove-price]') as HTMLElement).textContent = info.removePrice;
      (crossingPanel.querySelector('[data-crossing-help]') as HTMLElement).textContent = CROSSING_HELP[info.kind];
    },
    setRoadPrices(prices) {
      panel.querySelectorAll<HTMLElement>('[data-price]').forEach((el) => {
        el.textContent = prices[el.dataset.price as keyof RoadPrices];
      });
    },
    setToolLocked(tool, reason) {
      const button = dock.querySelector<HTMLButtonElement>(`button[data-tool="${tool}"]`);
      if (!button) return;
      const label = TOOLS.find((t) => t.tool === tool);
      button.classList.toggle('dock__tool--locked', reason !== null);
      button.setAttribute('aria-disabled', String(reason !== null));
      button.title = reason ?? `${label?.label} (${label?.key})`;
    },
    setUndoAvailable(available) {
      undoButton.disabled = !available;
    },
  };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
}
