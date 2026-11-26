/**
 * Running as the desktop app (Electron)? Then the page has a small bridge
 * from electron/preload.cjs. In the browser it is absent.
 */
export interface DesktopBridge {
  /** Called with "#fix=..." when a trafficfixer:// link is opened. */
  onOpenFix(callback: (hash: string) => void): void;
}

export const desktop: DesktopBridge | null =
  (window as unknown as { trafficFixerDesktop?: DesktopBridge }).trafficFixerDesktop ?? null;

/**
 * Where share links point. Set VITE_WEB_ADDRESS (e.g. https://trafficfixer.example/)
 * once the web version is hosted, and desktop players share web links too;
 * until then the desktop app shares trafficfixer:// links that open in the app.
 */
// Filled in by Vite at build time from .env.production.
const WEB_ADDRESS: string | undefined = import.meta.env.VITE_WEB_ADDRESS || undefined;

export function shareLink(code: string): string {
  if (WEB_ADDRESS) return `${WEB_ADDRESS.replace(/#.*$/, '')}#fix=${code}`;
  if (desktop) return `trafficfixer://fix/${code}`;
  return `${window.location.origin}${window.location.pathname}#fix=${code}`;
}
