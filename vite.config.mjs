import {releasePaths} from './build/release-paths.mjs';
import {defineConfig} from 'vite';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';

// Vite's normal HTML transform inserts a dev client into the verified startup document.
function serveProtectedPage(server) {
  const release = new URL('./dist/surveillance_analysis.html', import.meta.url);
  const entries = new Set([
    '/',
    '/dist/',
    '/surveillance_analysis.html',
    ...releasePaths.map((p) => '/' + p),
  ]);
  server.middlewares.use(async (request, response, next) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (!['GET', 'HEAD'].includes(request.method) || !entries.has(pathname)) return next();
    try {
      const file = await readFile(release);
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.setHeader('Content-Length', file.length);
      response.setHeader('Cache-Control', 'no-store');
      response.end(request.method === 'HEAD' ? undefined : file);
    } catch (e) {
      next(e);
    }
  });
}
export default defineConfig({
  base: './',
  plugins: [
    {
      name: 'serve-protected-page',
      configureServer: serveProtectedPage,
      configurePreviewServer: serveProtectedPage,
    },
  ],
  optimizeDeps: {entries: ['index.html']},
  resolve: {
    alias: [
      {
        find: /^@babel\/runtime\/helpers\/(?:esm\/)?regeneratorRuntime$/,
        replacement: fileURLToPath(new URL('./buildtools/regenerator-compat.mjs', import.meta.url)),
      },
      {find: /^@babel\/runtime\/helpers\/esm\/(.+)$/, replacement: '@babel/runtime/helpers/$1'},
    ],
  },
  worker: {format: 'es'},
  build: {target: 'es2022', assetsInlineLimit: 0, chunkSizeWarningLimit: 2200},
  server: {host: '127.0.0.1'},
});
