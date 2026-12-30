'use strict';
// The configurator as a desktop app: serves the built web app (dist/, firmware included) on 127.0.0.1 and opens it
// in a browser window. Packaged into a single executable with Node's single executable applications
// (scripts/package-desktop.mjs), where the files come from the executable's embedded assets; run with plain node
// (`node desktop/launcher.cjs`) it serves configurator/web/dist instead.
//
// WebHID and WebUSB need a secure context, which http://127.0.0.1 is, and a Chromium browser: on Windows it opens
// Edge (always installed) or Chrome as an app window, falling back to the default browser.
//
// Logging: the page sends its own debug log here (POST /__log, see src/main.ts), so everything the configurator
// does (USB reports, saves, firmware updates, errors) shows in this console window and is appended to a log file
// next to the executable (or in the temp folder when that isn't writable), alongside the server's own messages.
//
// Options:
//   --log <level>      trace | debug | info | warn | error: what the console window shows of the page's log, and
//                      the page's own level (it opens with ?log=<level>). Default info; the log file always gets
//                      debug and up (trace too while trace is chosen).
//   --log-file <path>  where to write the log file
//   --port <n>         default: the first free one from 5173
//   --no-open          don't open a browser
//   --verbose          also log every request
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const verbose = args.includes('--verbose');
const noOpen = args.includes('--no-open');
const portArg = option('--port') !== undefined ? Number(option('--port')) : undefined;
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error'];
const logLevelArg = option('--log');
if (logLevelArg !== undefined && !LEVELS.includes(logLevelArg)) {
  console.error(`--log must be one of ${LEVELS.join(', ')}`);
  process.exit(2);
}
const consoleLevel = logLevelArg || 'info';
const started = Date.now();

// ---------------------------------------------------------------- log file
let logFile;
let logStream;
const MAX_LOG_BYTES = 10 * 1024 * 1024;

function openLogFile(name) {
  const candidates = option('--log-file')
    ? [path.resolve(option('--log-file'))]
    : [path.join(path.dirname(process.execPath), `${name}.log`), path.join(os.tmpdir(), `${name}.log`)];
  for (const file of candidates) {
    try {
      // Keep one previous log; start a new one when it gets big
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, file + '.old');
      fs.appendFileSync(file, '');
      logFile = file;
      logStream = fs.createWriteStream(file, { flags: 'a' });
      logStream.on('error', () => (logStream = undefined));
      logStream.write(`\n===== ${new Date().toISOString()} ${name} started: ${process.argv.slice(1).join(' ')} =====\n`);
      for (const line of early) logStream.write(line + '\n');
      early = undefined;
      return;
    } catch {
      // not writable (eg Program Files), try the next
    }
  }
}

// Lines from before the file is open (the startup messages) wait here
let early = [];

function toFile(line) {
  if (logStream) logStream.write(line + '\n');
  else if (early) early.push(line);
}

function log(message) {
  const t = ((Date.now() - started) / 1000).toFixed(1).padStart(6);
  console.log(`[${t}s] ${message}`);
  toFile(`${new Date().toISOString()} SERVER ${message}`);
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

openLogFile(packaged ? assetsName() : 'Configurator');
if (logFile) log(`Log file: ${logFile}`);
else {
  early = undefined;
  log('Could not open a log file; logging to this window only');
}

function assetsName() {
  try {
    return JSON.parse(sea.getAsset('manifest.json', 'utf8')).name.replace(/[^A-Za-z0-9 _-]+/g, '').trim() || 'Configurator';
  } catch {
    return 'Configurator';
  }
}

// ---------------------------------------------------------------- the page's log
const RANK = Object.fromEntries(LEVELS.map((l, i) => [l, i]));
const MAX_LOG_POST = 1024 * 1024;

function stringify(data) {
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

/** One entry of the page's log (src/log.ts LogEntry): to the file always, to the console from --log up */
function pageEntry(e) {
  if (!e || typeof e.message !== 'string') return;
  const level = LEVELS.includes(e.level) ? e.level : 'info';
  const data = e.data === undefined ? '' : ' ' + stringify(e.data);
  const when = typeof e.time === 'number' ? new Date(e.time).toISOString() : new Date().toISOString();
  toFile(`${when} PAGE ${level.toUpperCase().padEnd(5)} [${e.scope}] ${e.message}${data}`);
  if (RANK[level] >= RANK[consoleLevel]) {
    const line = `[page ${level}] [${e.scope}] ${e.message}${data.length > 600 ? data.slice(0, 600) + ' …' : data}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  }
}

let serverOrigin = '';

function handleLogPost(req, res) {
  // Only the configurator page itself: another site open in the browser could otherwise post to 127.0.0.1
  if (req.headers.origin && req.headers.origin !== serverOrigin) {
    res.writeHead(403).end();
    return;
  }
  let size = 0;
  const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_LOG_POST) {
      res.writeHead(413).end();
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (res.writableEnded) return;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      for (const e of body.entries || []) pageEntry(e);
      res.writeHead(204).end();
    } catch (err) {
      log(`Bad log post: ${err.message}`);
      res.writeHead(400).end();
    }
  });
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
  if (urlPath === '/__log' && req.method === 'POST') {
    handleLogPost(req, res);
    return;
  }
  if (urlPath === '/__launcher.json') {
    // Tells the page it runs in the desktop app: it then sends its log here
    const body = JSON.stringify({ launcher: true, logLevel: logLevelArg || null, logFile: logFile || null });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body);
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
    serverOrigin = `http://127.0.0.1:${port}`;
    const url = `${serverOrigin}/${logLevelArg ? `?log=${logLevelArg}` : ''}`;
    log(`Configurator running at ${url}`);
    log(`The configurator's log shows here from level ${consoleLevel} up${logLevelArg ? '' : ' (more with --log debug or --log trace)'}${logFile ? ', and all of it goes to the log file' : ''}.`);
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

process.on('exit', () => toFile(`${new Date().toISOString()} SERVER stopped`));
process.on('SIGINT', () => {
  log('Stopping');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
});
