/** The little the game needs from the desktop app: shared-fix links opened from outside. */
const { contextBridge, ipcRenderer } = require('electron');

let handler = null;
const waiting = [];
ipcRenderer.on('open-fix', (_event, hash) => {
  if (handler) handler(hash);
  else waiting.push(hash);
});

contextBridge.exposeInMainWorld('trafficFixerDesktop', {
  onOpenFix(callback) {
    handler = callback;
    while (waiting.length) callback(waiting.shift());
  },
});
