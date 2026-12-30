// Packages the configurator as one executable: Node, a small local web server (desktop/launcher.cjs) and the built
// app with its firmware, using Node's single executable applications. Running it serves the app on 127.0.0.1 and
// opens it in Edge / Chrome.
//
//   npm run package:windows          release/<Tool Name>.exe for Windows x64 (works from Windows, Linux or macOS)
//   npm run package:desktop -- host  an executable for this computer (for testing the packaging)
//
// Build the firmware first (tools/docker/build.sh firmware) so the app can flash controllers.
// When it isn't running on Windows, it downloads the official node.exe of this Node version from nodejs.org
// (checked against its SHASUMS256.txt) into .cache/, as the embedded app has to match the Node that made it.
//
// Log upload: with O2_URL (and O2_HEADERS or O2_USER/O2_TOKEN) in the environment or in .env.local, the executable
// sends its log to that OpenObserve ingest endpoint (desktop/remote-log.cjs). The destination and its credentials
// are written into the executable only, never into the repo. Anyone with the executable can read them, so use a
// credential that can only ingest, and revoke it when done.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const web = fileURLToPath(new URL('..', import.meta.url));
const target = process.argv[2] === 'host' ? process.platform : 'win32';
const dist = join(web, 'dist');
const work = join(web, '.cache', 'sea');
const release = join(web, 'release');
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const started = Date.now();

/**
 * Removes a Windows executable's Authenticode signature (the security data directory and the certificate table at
 * the end of the file). Injecting the app breaks node.exe's signature, and Windows trusts a broken signature less
 * than none at all.
 */
function stripAuthenticode(file) {
  const buf = readFileSync(file);
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error(`${file} is not a PE file`);
  const optional = pe + 24;
  const magic = buf.readUInt16LE(optional);
  // Data directory 4 (security): offset 128 (PE32) or 144 (PE32+) into the optional header
  const dir = optional + (magic === 0x20b ? 144 : 128);
  const at = buf.readUInt32LE(dir);
  const size = buf.readUInt32LE(dir + 4);
  if (!at || !size) return false;
  buf.writeUInt32LE(0, dir);
  buf.writeUInt32LE(0, dir + 4);
  // The certificate table is the last thing in a signed file; drop it if it is
  writeFileSync(file, at + size >= buf.length - 8 ? buf.subarray(0, at) : buf);
  return true;
}

const step = (n, total, text) => console.log(`\n==> [${n}/${total}] ${text}`);
const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

// ---------------------------------------------------------------- 1. the web app
step(1, 5, 'Building the web app');
await build({ root: web, logLevel: 'warn' });
const branding = JSON.parse(readFileSync(join(web, 'branding', process.env.VITE_BRANDING || 'three-pieces', 'branding.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(join(web, 'package.json'), 'utf8'));

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const files = walk(dist).filter((f) => !f.endsWith('.map'));
const firmware = existsSync(join(dist, 'firmware', 'manifest.json')) ? JSON.parse(readFileSync(join(dist, 'firmware', 'manifest.json'), 'utf8')) : undefined;
if (firmware) console.log(`firmware bundled: ${Object.values(firmware.boards).map((b) => `${b.board} ${b.version} (build ${b.build})`).join(', ')}`);
else console.warn('WARNING: no firmware in the app. Build it first (tools/docker/build.sh firmware), or the app cannot flash controllers.');
console.log(`${files.length} files, ${(files.reduce((n, f) => n + statSync(f).size, 0) / 1024 / 1024).toFixed(1)} MB`);

// ---------------------------------------------------------------- 2. the Node binary to build on
async function download(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const chunks = [];
  let got = 0;
  let shown = -1;
  for await (const chunk of res.body) {
    chunks.push(chunk);
    got += chunk.length;
    const pct = total ? Math.floor((got / total) * 10) : -1;
    if (pct !== shown) {
      shown = pct;
      console.log(`  ${(got / 1024 / 1024).toFixed(1)} MB${total ? ` of ${(total / 1024 / 1024).toFixed(1)} MB` : ''}`);
    }
  }
  const data = Buffer.concat(chunks);
  writeFileSync(dest, data);
  return data;
}

step(2, 5, `Node ${process.version} for ${target === 'win32' ? 'Windows x64' : `${process.platform} ${process.arch}`}`);
let nodeBinary;
if (target === process.platform) {
  nodeBinary = process.execPath;
  console.log(`using ${nodeBinary}`);
} else {
  const cache = join(web, '.cache', 'node', process.version);
  mkdirSync(cache, { recursive: true });
  nodeBinary = join(cache, 'node.exe');
  const base = `https://nodejs.org/dist/${process.version}`;
  const sums = await (await fetch(`${base}/SHASUMS256.txt`, { signal: AbortSignal.timeout(60000) })).text();
  const expected = sums.split('\n').find((l) => l.trim().endsWith(' win-x64/node.exe'))?.split(/\s+/)[0];
  if (!expected) throw new Error(`No win-x64/node.exe in ${base}/SHASUMS256.txt`);
  const have = existsSync(nodeBinary) ? createHash('sha256').update(readFileSync(nodeBinary)).digest('hex') : '';
  if (have === expected) console.log(`cached ${nodeBinary}`);
  else {
    console.log(`downloading ${base}/win-x64/node.exe`);
    const data = await download(`${base}/win-x64/node.exe`, nodeBinary);
    const got = createHash('sha256').update(data).digest('hex');
    if (got !== expected) {
      rmSync(nodeBinary);
      throw new Error(`node.exe checksum mismatch: ${got}, expected ${expected}`);
    }
  }
  console.log(`node.exe SHA-256 ${expected} verified`);
}

// ---------------------------------------------------------------- 3. the embedded app
step(3, 5, 'Preparing the embedded app');
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const assets = {};
const manifest = {
  name: branding.toolName,
  version: pkg.version,
  built: new Date().toISOString(),
  firmware: firmware?.boards ?? null,
  files: {},
};
// Where the exe sends its log (see the top of this file)
const { loadConfig } = createRequire(import.meta.url)('../desktop/remote-log.cjs');
const remoteLog = loadConfig(web);
if (remoteLog) {
  manifest.remoteLog = remoteLog;
  console.log(`log upload: on, to ${remoteLog.url} (org ${remoteLog.org}, stream ${remoteLog.stream}; headers: ${Object.keys(remoteLog.headers).join(', ') || 'none'})`);
} else console.log('log upload: off (no O2_URL in the environment or .env.local)');
// One file for the executable: the launcher with desktop/remote-log.cjs bundled in (SEA can't require local files)
const { build: esbuild } = await import('esbuild');
await esbuild({
  entryPoints: [join(web, 'desktop', 'launcher.cjs')],
  outfile: join(work, 'launcher.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  logLevel: 'warning',
});
files.forEach((file, i) => {
  const url = '/' + relative(dist, file).split(sep).join('/');
  const key = `f${i}`;
  assets[key] = file;
  manifest.files[url] = key;
});
writeFileSync(join(work, 'manifest.json'), JSON.stringify(manifest, null, 2));
assets['manifest.json'] = join(work, 'manifest.json');
const seaConfig = {
  main: join(work, 'launcher.cjs'),
  output: join(work, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
  // Both are tied to the platform that builds the blob, which isn't always the target
  useSnapshot: false,
  useCodeCache: false,
  assets,
};
writeFileSync(join(work, 'sea-config.json'), JSON.stringify(seaConfig, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', join(work, 'sea-config.json')], { stdio: 'inherit' });

// ---------------------------------------------------------------- 4. inject it into a copy of node
step(4, 5, 'Building the executable');
mkdirSync(release, { recursive: true });
const name = branding.toolName.replace(/[^A-Za-z0-9 _-]+/g, '').trim() || 'Configurator';
const out = join(release, target === 'win32' ? `${name}.exe` : name);
rmSync(out, { force: true });
copyFileSync(nodeBinary, out);
chmodSync(out, 0o755);
if (target === 'darwin') execFileSync('codesign', ['--remove-signature', out]);
if (target === 'win32' && stripAuthenticode(out)) console.log("removed node.exe's signature (the injection would break it)");
const postject = resolve(web, 'node_modules', 'postject', 'dist', 'cli.js');
const postjectArgs = [postject, out, 'NODE_SEA_BLOB', seaConfig.output, '--sentinel-fuse', SENTINEL];
if (target === 'darwin') postjectArgs.push('--macho-segment-name', 'NODE_SEA');
execFileSync(process.execPath, postjectArgs, { stdio: 'inherit' });
if (target === 'darwin') execFileSync('codesign', ['--sign', '-', out]);

// ---------------------------------------------------------------- 5. done
// The manifest holds the log upload credentials: keep them in the executable only
rmSync(join(work, 'manifest.json'), { force: true });
rmSync(join(work, 'sea-prep.blob'), { force: true });
step(5, 5, 'Done');
console.log(`${out}`);
console.log(`${(statSync(out).size / 1024 / 1024).toFixed(1)} MB, built in ${elapsed()}`);
if (target === 'win32') {
  console.log('Copy it to a Windows PC and double-click it: it opens the configurator in Edge (or Chrome).');
  console.log('Windows SmartScreen may warn that the app is unrecognised (it is not code signed): More info > Run anyway.');
}
