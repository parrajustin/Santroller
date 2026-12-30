import { defineConfig, type Plugin } from 'vite';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createRemoteLog, handleLogRequest, loadConfig } = require('./desktop/remote-log.cjs');
const webDir = fileURLToPath(new URL('.', import.meta.url));

/**
 * The log upload for npm run dev / npm run preview, like the desktop app's: the page posts its log to /__log and
 * this server sends it to OpenObserve (O2_* in the environment or .env.local; see desktop/remote-log.cjs). The
 * credentials stay in Node: browsers can't post to the ingest gateway themselves (it refuses the CORS preflight).
 * A static build (npm run build) has no server, so it keeps its log local.
 */
function remoteLogPlugin(): Plugin {
  let remote: ReturnType<typeof createRemoteLog> | undefined;
  const start = (where: string) => {
    if (remote) return remote;
    const config = loadConfig(webDir);
    remote = createRemoteLog({ config, meta: { app: `Configurator (${where})`, version: process.env.npm_package_version ?? 'dev', os: process.platform }, say: (m: string) => console.log(`[log upload] ${m}`) });
    console.log(config ? `[log upload] on: session ${remote.session}, to ${config.url} (stream ${config.stream})` : '[log upload] off (no O2_URL in the environment or .env.local)');
    return remote;
  };
  const middleware = (r: ReturnType<typeof createRemoteLog>) => (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = (req.url ?? '').split('?')[0];
    if (url === '/__launcher.json') {
      // Not the desktop app, but it takes the page's log the same way
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ launcher: false, logSink: true, logLevel: null, logFile: null, remoteLog: r.status() }));
      return;
    }
    const sameOrigin = (origin: string | undefined) => {
      if (!origin) return true;
      try {
        return new URL(origin).host === req.headers.host;
      } catch {
        return false;
      }
    };
    if (handleLogRequest(req, res, { remote: r, allowedOrigin: sameOrigin, onToggle: (on: boolean) => console.log(`[log upload] ${on ? 'on' : 'off'} (from the app)`) })) return;
    next();
  };
  return {
    name: 'configurator-remote-log',
    configureServer(server) {
      if (process.env.VITEST) return;
      server.middlewares.use(middleware(start('dev server')));
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware(start('preview')));
    },
  };
}

// The app reads the firmware's .proto files straight from the repo (../../proto), so allow serving them
export default defineConfig({
  base: './',
  plugins: [remoteLogPlugin()],
  server: { fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] } },
  test: { environment: 'node' },
});
