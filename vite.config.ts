import { defineConfig } from 'vite';

export default defineConfig({
  // Relative paths: the same build works at a site's root, in a subfolder
  // (GitHub Pages: username.github.io/TrafficFixer/) and in the desktop app.
  base: './',
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
  },
  worker: {
    // The simulation worker is an ES module (new Worker(..., { type: 'module' })).
    format: 'es',
  },
});
