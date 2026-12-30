'use strict';
// The configurator as a desktop app: serves the built web app (dist/, firmware included) on 127.0.0.1 and opens it
// in a browser window. Packaged into a single executable with Node's single executable applications
// (scripts/package-desktop.mjs), where the files come from the executable's embedded assets; run with plain node
// (`node desktop/launcher.cjs`) it serves configurator/web/dist instead.
//
// WebHID and WebUSB need a secure context, which http://127.0.0.1 is, and a Chromium browser: on Windows it opens
// Edge (always installed) or Chrome as an app window, falling back to the default browser.
//
// Options: --port <n> (default: the first free one from 5173), --no-open, --verbose (log every request)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const args = process.argv.slice(2);
const verbose = args.includes('--verbose');
const noOpen = args.includes('--no-open');
const portArg = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : undefined;
const started = Date.now();

function log(message) {
  const t = ((Date.now() - started) / 1000).toFixed(1).padStart(6);
  console.log(`[${t}s] ${message}`);
}

// ---------------------------------------------------------------- where the files come from
let sea;
try {
  sea = require('node:sea');
} catch {
  sea = undefined;
}
const packaged = !!(sea && sea.isSea && sea.isSea());

/** The manifest the packager embeds: url path -> asset key */
let assets = new Map();
let distDir;
if (packaged) {
  const manifest = JSON.parse(sea.getAsset('manifest.json', 'utf8'));
  assets = new Map(Object.entries(manifest.files));
  log(`${manifest.name} ${manifest.version}: ${assets.size} files embedded (built ${manifest.built})`);
  // The firmware was copied in when the exe was packaged; it isn't read from disk
  const boards = Object.values(manifest.firmware || {});
  log(boards.length
    ? `Firmware inside: ${boards.map((b) => `${b.board} ${b.version} (build ${b.build})`).join(', ')}`
    : 'No firmware inside: this exe was packaged before the firmware was built, so it cannot flash controllers');
} else {
  distDir = path.resolve(__dirname, '..', 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    console.error(`No built app in ${distDir}. Run "npm run build" in configurator/web first.`);
    process.exit(1);
  }
  log(`Serving ${distDir}`);
}

function readFile(urlPath) {
  if (packaged) {
    const key = assets.get(urlPath);
    return key ? Buffer.from(sea.getAsset(key)) : undefined;
  }
  const file = path.resolve(distDir, '.' + urlPath);
  if (!file.startsWith(distDir + path.sep) && file !== distDir) return undefined;
  try {
    return fs.statSync(file).isFile() ? fs.readFileSync(file) : undefined;
  } catch {
    return undefined;
  }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.uf2': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

// ---------------------------------------------------------------- server
const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }
  if (urlPath.endsWith('/')) urlPath += 'index.html';
  const body = readFile(urlPath);
  if (!body) {
    if (verbose || !urlPath.endsWith('.map')) log(`404 ${req.method} ${urlPath}`);
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
    return;
  }
  if (verbose) log(`200 ${req.method} ${urlPath} (${body.length} bytes)`);
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(urlPath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
});

server.on('clientError', (err, socket) => {
  if (verbose) log(`client error: ${err.message}`);
  socket.destroy();
});

function listen(port, triesLeft) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      if (err.code === 'EADDRINUSE' && triesLeft > 0 && portArg === undefined) {
        log(`Port ${port} is in use, trying ${port + 1}`);
        resolve(listen(port + 1, triesLeft - 1));
      } else reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    // Only this computer can reach it
    server.listen(port, '127.0.0.1');
  });
}

// ---------------------------------------------------------------- browser
function exists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Edge or Chrome on Windows, as an app window (WebHID / WebUSB need Chromium) */
function windowsBrowser() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  return candidates.find(exists);
}

function openBrowser(url) {
  const detached = { detached: true, stdio: 'ignore' };
  try {
    if (process.platform === 'win32') {
      const browser = windowsBrowser();
      if (browser) {
        log(`Opening ${path.basename(browser)}`);
        spawn(browser, [`--app=${url}`, '--new-window'], detached).unref();
        return;
      }
      log('Edge or Chrome not found, opening the default browser (it needs to be Chrome or Edge for USB)');
      spawn('cmd', ['/c', 'start', '', url], { ...detached, windowsVerbatimArguments: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', ['-a', 'Google Chrome', url], detached).on('error', () => spawn('open', [url], detached).unref()).unref();
    } else {
      spawn('xdg-open', [url], detached).on('error', (e) => log(`Could not open a browser (${e.message}); open ${url} yourself`)).unref();
    }
  } catch (e) {
    log(`Could not open a browser (${e.message}); open ${url} yourself`);
  }
}

// ---------------------------------------------------------------- start
listen(portArg ?? 5173, 20)
  .then((port) => {
    const url = `http://127.0.0.1:${port}/`;
    log(`Configurator running at ${url}`);
    log('Keep this window open while you use it; close it (or press Ctrl+C) to quit.');
    if (!noOpen) openBrowser(url);
  })
  .catch((err) => {
    console.error(`Could not start the configurator: ${err.message}`);
    if (process.platform === 'win32' && packaged) {
      console.error('Press Enter to close.');
      process.stdin.once('data', () => process.exit(1));
    } else process.exit(1);
  });

process.on('SIGINT', () => {
  log('Stopping');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
});
