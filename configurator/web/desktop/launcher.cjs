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
//   --no-usb-scan      don't list the PC's USB devices (on Windows they are logged at start and as they change)
//   --no-send-logs     don't send the log to support (OpenObserve), even when the exe was packaged with a destination
//
// Remote logs (desktop/remote-log.cjs): when packaged with O2_URL set (scripts/package-desktop.mjs), or run with
// node and O2_URL in the environment or .env.local, everything that goes to the log file is also sent to
// OpenObserve in batches, tagged with a random session id that the console window and the app show. The user
// folder and user name are replaced before sending. Sending never blocks the app. At startup it checks that the
// server takes the log; when the server refuses it (or can't be reached), or uploads later keep failing, the same
// records are written to "<name> support log.jsonl" next to the log file instead, for the user to send to support.
// A failed check is retried with backoff, 5 times at most per run. Credentials refused (a revoked service token):
// no retries, and "<name> log upload.json" remembers it so this version never asks again.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createRemoteLog, handleLogRequest, loadConfig, scrub } = require('./remote-log.cjs');
const { watchUsbDevices } = require('./usb-inventory.cjs');

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const verbose = args.includes('--verbose');
const noOpen = args.includes('--no-open');
const noSendLogs = args.includes('--no-send-logs');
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
    : [path.join(packaged ? path.dirname(process.execPath) : bundle ? bundleDir : os.tmpdir(), `${name}.log`), path.join(os.tmpdir(), `${name}.log`)];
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
  consoleOnly(message);
  if (remote) remote.add({ source: 'server', level: 'info', scope: 'launcher', message });
  else pendingRemote.push({ source: 'server', level: 'info', scope: 'launcher', message, time: Date.now() });
}

/** Console and file only: for messages about the log upload itself */
function consoleOnly(message) {
  const t = ((Date.now() - started) / 1000).toFixed(1).padStart(6);
  console.log(`[${t}s] ${message}`);
  toFile(`${new Date().toISOString()} SERVER ${message}`);
}

// The uploader is created once the destination is known (from the manifest or the environment); startup lines wait
let remote;
let pendingRemote = [];
function startRemote(config, meta) {
  remote = createRemoteLog({ config, meta, enabled: !noSendLogs, say: consoleOnly });
  for (const e of pendingRemote) remote.add(e);
  pendingRemote = undefined;
}

// ---------------------------------------------------------------- where the files come from
let sea;
try {
  sea = require('node:sea');
} catch {
  sea = undefined;
}
const packaged = !!(sea && sea.isSea && sea.isSea());

/** The Mac / Linux archive's manifest.json, next to this script (see scripts/package-unix.mjs) */
const bundleDir = __dirname;
let bundle;
if (!packaged) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'));
    if (m && m.bundle) bundle = m;
  } catch {
    // not the archive: run from the repo
  }
}

/** The manifest the packager embeds: url path -> asset key */
let assets = new Map();
let distDir;
if (packaged) {
  const manifest = JSON.parse(sea.getAsset('manifest.json', 'utf8'));
  assets = new Map(Object.entries(manifest.files));
  startRemote(manifest.remoteLog, { app: manifest.name, version: manifest.version, os: `${process.platform} ${os.release()}` });
  log(`${manifest.name} ${manifest.version}: ${assets.size} files embedded (built ${manifest.built})`);
  // The firmware was copied in when the exe was packaged; it isn't read from disk
  const boards = Object.values(manifest.firmware || {});
  log(boards.length
    ? `Firmware inside: ${boards.map((b) => `${b.board} ${b.version} (build ${b.build})`).join(', ')}`
    : 'No firmware inside: this exe was packaged before the firmware was built, so it cannot flash controllers');
} else if (bundle) {
  // The Mac / Linux archive (npm run package:unix): run.sh, this script, manifest.json and the app in app/
  distDir = path.join(bundleDir, 'app');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    console.error(`The app is missing from ${distDir}; unpack the whole archive again.`);
    process.exit(1);
  }
  startRemote(bundle.remoteLog, { app: bundle.name, version: bundle.version, os: `${process.platform} ${os.release()} ${process.arch}` });
  log(`${bundle.name} ${bundle.version} (built ${bundle.built}), running on Node ${process.version}`);
  const boards = Object.values(bundle.firmware || {});
  log(boards.length
    ? `Firmware inside: ${boards.map((b) => `${b.board} ${b.version} (build ${b.build})`).join(', ')}`
    : 'No firmware inside: this was packaged before the firmware was built, so it cannot flash controllers');
} else {
  distDir = path.resolve(__dirname, '..', 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    console.error(`No built app in ${distDir}. Run "npm run build" in configurator/web first.`);
    process.exit(1);
  }
  log(`Serving ${distDir}`);
  startRemote(loadConfig(path.resolve(__dirname, '..')), { app: 'Configurator (node)', version: 'dev', os: `${process.platform} ${os.release()}` });
}
const appName = packaged ? assetsName() : bundle ? String(bundle.name).replace(/[^A-Za-z0-9 _-]+/g, '').trim() || 'Configurator' : 'Configurator';
openLogFile(appName);
if (logFile) log(`Log file: ${logFile}`);
else {
  early = undefined;
  log('Could not open a log file; logging to this window only');
}

// When the support server refuses the log (checked now, at startup), the records go to this file instead, next to
// the log file, for the user to send to support by hand
const logDir = logFile ? path.dirname(logFile) : os.tmpdir();
remote.fallbackFile = path.join(logDir, `${appName} support log.jsonl`);
// When the server refuses the credentials themselves (eg a revoked Cloudflare Access service token), that answer is
// saved here with this version, so later runs of this version don't contact the server; an update checks again
remote.stateFile = path.join(logDir, `${appName} log upload.json`);
if (!remote.config) log('Log upload: not set up in this build (the log stays on this PC)');
else if (remote.enabled) {
  log(`Support session: ${remote.session}. The log is sent to support so problems can be looked into; give them this code. Start with --no-send-logs to turn it off.`);
  void remote.probe();
} else log('Log upload is off (--no-send-logs)');

function assetsName() {
  try {
    return JSON.parse(sea.getAsset('manifest.json', 'utf8')).name.replace(/[^A-Za-z0-9 _-]+/g, '').trim() || 'Configurator';
  } catch {
    return 'Configurator';
  }
}

// ---------------------------------------------------------------- the page's log
const RANK = Object.fromEntries(LEVELS.map((l, i) => [l, i]));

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
/**
 * Tells the page it runs in the desktop app: it then sends its log here. While the log goes to support (or to the
 * support log file), the page logs everything, every USB report included (unless --log says otherwise), so support
 * gets the detail; the console window still shows only --log's level (default info)
 */
function launcherJson(res) {
  const pageLevel = logLevelArg || (remote.enabled ? 'trace' : null);
  const body = JSON.stringify({ launcher: true, logSink: true, logLevel: pageLevel, logFile: logFile ? scrub(logFile) : null, remoteLog: remote.status() });
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body);
}

const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }
  if (handleLogRequest(req, res, {
    remote,
    allowedOrigin: serverOrigin,
    onEntry: pageEntry,
    onToggle: (on) => log(on ? `Sending the log to support again (session ${remote.session})` : 'Stopped sending the log to support (it is still written to the log file)'),
  })) return;
  if (urlPath === '/__usb-hint.json') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ hint: usbHint || null }));
    return;
  }
  if (urlPath === '/__launcher.json') {
    // Answer once the startup upload check has, so the page shows whether the log is sent or saved to a file
    void remote.probeDone.then(() => launcherJson(res));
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

/** A Chromium browser on macOS, as an app bundle name for `open -a` */
function macBrowser() {
  const apps = ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Vivaldi', 'Arc'];
  const dirs = ['/Applications', path.join(os.homedir(), 'Applications')];
  for (const app of apps) for (const dir of dirs) if (fs.existsSync(path.join(dir, `${app}.app`))) return app;
  return undefined;
}

/** A Chromium browser on Linux, from PATH */
function linuxBrowser() {
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser', 'brave', 'vivaldi'];
  for (const dir of (process.env.PATH || '').split(':')) for (const n of names) if (dir && exists(path.join(dir, n))) return path.join(dir, n);
  return undefined;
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
      const app = macBrowser();
      if (app) {
        log(`Opening ${app}`);
        spawn('open', ['-na', app, '--args', `--app=${url}`, '--new-window'], detached).on('error', (e) => log(`Could not open ${app} (${e.message}); open ${url} in Chrome or Edge yourself`)).unref();
        return;
      }
      log(`Chrome or Edge not found, opening the default browser. Safari and Firefox can't talk to USB controllers: open ${url} in Chrome or Edge.`);
      spawn('open', [url], detached).on('error', (e) => log(`Could not open a browser (${e.message}); open ${url} yourself`)).unref();
    } else {
      const browser = linuxBrowser();
      if (browser) {
        log(`Opening ${path.basename(browser)}`);
        spawn(browser, [`--app=${url}`, '--new-window'], detached).on('error', (e) => log(`Could not open ${browser} (${e.message}); open ${url} yourself`)).unref();
        return;
      }
      log(`Chrome, Chromium or Edge not found, opening the default browser. Firefox can't talk to USB controllers: open ${url} in a Chromium browser.`);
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
    // Every USB device the computer sees, and changes while running: shows whether a controller or its RPI-RP2 drive
    // reached the PC at all, even when the browser can't see it
    if (!args.includes('--no-usb-scan')) {
      stopUsbWatch = watchUsbDevices(log, {
        // For testing on Linux: a fake /sys/bus/usb/devices
        root: process.env.CONFIGURATOR_USB_SYSFS || undefined,
        // The page shows it (GET /__usb-hint.json): eg the old firmware in a mode that can't be switched
        onHint: (hint, removedId) => {
          if (hint) usbHint = { ...hint, at: Date.now() };
          else if (usbHint && usbHint.device === removedId) usbHint = undefined;
        },
      });
    }
  })
  .catch((err) => {
    console.error(`Could not start the configurator: ${err.message}`);
    if (process.platform === 'win32' && packaged) {
      console.error('Press Enter to close.');
      process.stdin.once('data', () => process.exit(1));
    } else process.exit(1);
  });

process.on('exit', () => stopUsbWatch());
process.on('exit', () => toFile(`${new Date().toISOString()} SERVER stopped`));
let stopUsbWatch = () => undefined;
let usbHint;
let quitting = false;
async function quit() {
  if (quitting) return;
  quitting = true;
  log('Stopping');
  stopUsbWatch();
  server.close();
  await remote.drain(2000);
  process.exit(0);
}
process.on('SIGINT', () => void quit());
// Closing the console window on Windows
process.on('SIGHUP', () => void quit());
process.on('SIGBREAK', () => void quit());
