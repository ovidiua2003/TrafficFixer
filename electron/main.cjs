/**
 * TrafficFixer desktop app (Electron).
 *
 * The game is the same web build (`npm run build` writes it to dist/). It is
 * served from a private app:// address rather than opened as files, so saves
 * (IndexedDB), the simulation worker and network requests behave exactly as
 * on the web. Share links of the form trafficfixer://fix/<code> open the
 * shared fix in the app.
 */
const { app, BrowserWindow, net, protocol, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SCHEME = 'app';
const HOST = 'trafficfixer';
const LINK_SCHEME = 'trafficfixer';
const DIST = path.join(__dirname, '..', 'dist');

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

/** The fix in a trafficfixer:// link, as the game's "#fix=" form, or null. */
function fixFromLink(link) {
  if (typeof link !== 'string' || !link.toLowerCase().startsWith(`${LINK_SCHEME}://`)) return null;
  const code = link.slice(`${LINK_SCHEME}://`.length).replace(/^fix\/?/i, '').replace(/^#?fix=/i, '').replace(/[/\s]+$/, '');
  return /^[A-Za-z0-9_-]+$/.test(code) ? `#fix=${code}` : null;
}
const fixFromArgs = (argv) => argv.map(fixFromLink).find(Boolean) ?? null;

// One app at a time: a link opened while it runs goes to the open window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;
  let pendingFix = fixFromArgs(process.argv);

  // Register trafficfixer:// links (the installer does this too). In development Electron
  // runs as `electron .`, so the app path has to be passed along.
  if (process.defaultApp) app.setAsDefaultProtocolClient(LINK_SCHEME, process.execPath, [path.resolve(process.argv[1] ?? '.')]);
  else app.setAsDefaultProtocolClient(LINK_SCHEME);

  const sendFix = (hash) => {
    if (!hash) return;
    if (win && !win.webContents.isLoading()) win.webContents.send('open-fix', hash);
    else pendingFix = hash;
  };

  app.on('second-instance', (_event, argv) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    sendFix(fixFromArgs(argv));
  });
  app.on('open-url', (event, link) => {
    // macOS delivers links here.
    event.preventDefault();
    sendFix(fixFromLink(link));
  });

  app.whenReady().then(() => {
    protocol.handle(SCHEME, (request) => {
      const url = new URL(request.url);
      const file = path.normalize(path.join(DIST, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)));
      // Only files of the game itself.
      if (url.host !== HOST || !file.startsWith(DIST)) return new Response('Not found', { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    });

    win = new BrowserWindow({
      width: 1600,
      height: 920,
      minWidth: 960,
      minHeight: 600,
      title: 'TrafficFixer',
      backgroundColor: '#2a2e35',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win.once('ready-to-show', () => win.show());
    win.webContents.on('did-finish-load', () => {
      if (pendingFix) win.webContents.send('open-fix', pendingFix);
      pendingFix = null;
    });

    // Links in the game (map credits) open in the normal browser; the game window never navigates away.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith(`${SCHEME}://${HOST}/`)) {
        event.preventDefault();
        if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      }
    });

    // F11 for full screen, F12 for the developer tools (handy for bug reports).
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F11') {
        win.setFullScreen(!win.isFullScreen());
        event.preventDefault();
      } else if (input.key === 'F12') {
        win.webContents.toggleDevTools();
        event.preventDefault();
      }
    });

    void win.loadURL(`${SCHEME}://${HOST}/index.html`);
  });

  app.on('window-all-closed', () => app.quit());
}
