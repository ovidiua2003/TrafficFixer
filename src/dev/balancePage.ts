/**
 * Balance check (developer page): open the game with ?balance. For each daily
 * challenge town it downloads the map, lets the balance bot try to fix it
 * within the budget, and shows whether the star targets are reachable.
 * "Copy report" puts the results on the clipboard to send back for tuning.
 */
import { DAILY_TOWNS, DAILY_VEHICLES } from '../game/daily';
import { formatMoney } from '../game/rules';
import { isDrivableWay } from '../services/roadGraph';
import { packRoads } from '../services/roadPayload';
import { bboxAround, fetchMapFromTiles } from '../services/tileSource';
import { combineMetrics } from '../sim/metrics';
import { placesFromMap } from '../sim/places';
import type { TrafficMetrics, WorkerRequest, WorkerResponse } from '../types/graph';
import type { MapData } from '../types/osm';
import { playTown, type BotReport, type Evaluator } from './balanceBot';

const SEED = 20261124;
/** ?balance=fast: tiny runs that only check the page works (numbers are meaningless). */
const FAST = new URLSearchParams(window.location.search).get('balance') === 'fast';
const RUN_MEASURE_S = FAST ? 20 : 150;
const RUN_WARMUP_S = FAST ? 20 : undefined;

/** A small pool of simulation workers running scoring jobs in parallel. */
function createPool(size: number) {
  const idle: Worker[] = [];
  const queue: { request: WorkerRequest; resolve: (m: TrafficMetrics) => void; reject: (e: Error) => void }[] = [];
  const pump = (): void => {
    while (idle.length && queue.length) {
      const worker = idle.pop() as Worker;
      const job = queue.shift() as (typeof queue)[number];
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const message = event.data;
        if (message.type === 'evaluation-result') job.resolve(message.payload);
        else if (message.type === 'error') job.reject(new Error(message.payload));
        else return;
        idle.push(worker);
        pump();
      };
      worker.onerror = (event) => {
        // A worker that fails (or fails to load) fails its job instead of hanging the page.
        event.preventDefault();
        job.reject(new Error(event.message || 'The simulation worker failed to start.'));
        idle.push(worker);
        pump();
      };
      worker.postMessage(job.request);
    }
  };
  for (let i = 0; i < size; i += 1) {
    // Written inline so Vite bundles the worker (see main.ts).
    idle.push(new Worker(new URL('../workers/osm-graph.worker.ts', import.meta.url), { type: 'module' }));
  }
  return {
    run(request: WorkerRequest): Promise<TrafficMetrics> {
      return new Promise((resolve, reject) => {
        queue.push({ request, resolve, reject });
        pump();
      });
    },
  };
}

interface Row {
  town: string;
  status: string;
  report?: BotReport;
  error?: string;
}

export function runBalancePage(root: HTMLElement): void {
  const cores = navigator.hardwareConcurrency || 4;
  const pool = createPool(Math.max(1, Math.min(6, cores - 1)));
  const rows: Row[] = DAILY_TOWNS.map((t) => ({ town: t.name, status: 'waiting' }));

  const panel = document.createElement('section');
  panel.className = 'balance-page slab';
  root.appendChild(panel);

  const render = (): void => {
    const done = rows.filter((r) => r.report).length;
    panel.innerHTML = `
      <h1>Balance check</h1>
      <p>A bot tries to fix each daily-challenge town with the usual fixes (roundabouts, lights, a second lane) at the worst junctions, within the ${formatMoney(150_000)} budget, using the daily settings (${DAILY_VEHICLES} cars). It shows whether the star targets are reachable. Each town takes a few minutes; keep this tab open.</p>
      <div class="balance-page__actions">
        <button type="button" class="button button--primary" data-action="start">Start</button>
        <button type="button" class="button" data-action="copy" ${done ? '' : 'disabled'}>Copy report (${done} of ${rows.length})</button>
      </div>
      <table class="balance-table">
        <thead><tr><th>Town</th><th>Start</th><th>Stars at</th><th>Bot</th><th>Stars</th><th>Spent</th><th>Fixes / status</th></tr></thead>
        <tbody>${rows
          .map((r) => {
            const rep = r.report;
            return `<tr><td>${r.town}</td><td>${rep?.baseline ?? ''}</td><td>${rep ? rep.targets.join(' / ') : ''}</td><td>${rep?.final ?? ''}</td><td>${rep ? '★'.repeat(rep.stars) + '☆'.repeat(3 - rep.stars) : ''}</td><td>${rep ? formatMoney(rep.spent) : ''}</td><td>${
              rep ? rep.steps.map((s) => s.label).join(', ') || 'nothing helped' : (r.error ?? r.status)
            }</td></tr>`;
          })
          .join('')}</tbody>
      </table>`;
    panel.querySelector('[data-action="start"]')?.addEventListener('click', () => void start(), { once: true });
    panel.querySelector('[data-action="copy"]')?.addEventListener('click', () => void copy());
  };

  let started = false;
  const start = async (): Promise<void> => {
    if (started) return;
    started = true;
    for (const [i, town] of DAILY_TOWNS.entries()) {
      const row = rows[i];
      try {
        row.status = 'downloading';
        render();
        const map = await fetchMapFromTiles(bboxAround(town.lat, town.lon, town.sizeM));
        if (!map.ways.some(isDrivableWay)) throw new Error('no roads in the downloaded map');
        const places = placesFromMap(map);
        const evaluate: Evaluator = async (data: MapData, request) => {
          const roads = packRoads(data);
          const runs = request.kind === 'full' ? 4 : 2;
          const parts = await Promise.all(
            Array.from({ length: runs }, (_, k) =>
              pool.run({
                type: 'evaluate',
                payload: { roads, bbox: data.bbox, seed: SEED + k, vehicleCount: FAST ? 50 : DAILY_VEHICLES, places, warmupS: RUN_WARMUP_S, measureS: RUN_MEASURE_S, hotspots: k === 0 ? request.hotspots : undefined },
              }),
            ),
          );
          return { ...combineMetrics(parts), hotspots: parts[0].hotspots };
        };
        row.report = await playTown(map, evaluate, (message) => {
          row.status = message;
          render();
        });
      } catch (error) {
        row.error = error instanceof Error ? error.message : String(error);
      }
      render();
    }
  };

  const copy = async (): Promise<void> => {
    const lines = rows.map((r) =>
      r.report
        ? `${r.town}: start ${r.report.baseline}, stars at ${r.report.targets.join('/')}, bot ${r.report.final} (${r.report.stars} stars), spent ${formatMoney(r.report.spent)}: ${r.report.steps.map((s) => `${s.label} ${formatMoney(s.cost)} -> ${s.quickScore}`).join('; ') || 'nothing helped'}`
        : `${r.town}: ${r.error ?? r.status}`,
    );
    const text = `TrafficFixer balance report\n${lines.join('\n')}\n\n${JSON.stringify(rows.map((r) => ({ town: r.town, ...r.report, error: r.error })))}`;
    try {
      await navigator.clipboard.writeText(text);
      (panel.querySelector('[data-action="copy"]') as HTMLButtonElement).textContent = 'Copied';
    } catch {
      window.prompt('Copy the report:', text);
    }
  };

  render();
}
