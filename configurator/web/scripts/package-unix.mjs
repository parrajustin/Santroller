// Packages the configurator for macOS and Linux as one .tar.gz for advanced users: the built app with its
// firmware, the launcher (desktop/launcher.cjs, with its modules bundled in) and run.sh, which starts it with the
// Node.js already installed on the computer. Nothing is compiled or signed, so the same archive works on Intel
// and Apple Silicon Macs and on any Linux; macOS doesn't check scripts run by node the way it checks apps.
//
//   npm run package:unix     release/<tool>-<version>-unix.tar.gz
//
// Build the firmware first (tools/docker/build.sh firmware) so the app can flash controllers. A log destination
// in .env.local (see desktop/remote-log.cjs) goes into the archive's manifest.json, readable by anyone with the
// archive, as in the Windows exe.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const web = fileURLToPath(new URL('..', import.meta.url));
const dist = join(web, 'dist');
const release = join(web, 'release');
const started = Date.now();
const step = (n, total, text) => console.log(`\n==> [${n}/${total}] ${text}`);
const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

step(1, 4, 'Building the web app');
await build({ root: web, logLevel: 'warn' });
const branding = JSON.parse(readFileSync(join(web, 'branding', process.env.VITE_BRANDING || 'three-pieces', 'branding.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(join(web, 'package.json'), 'utf8'));
const firmware = existsSync(join(dist, 'firmware', 'manifest.json')) ? JSON.parse(readFileSync(join(dist, 'firmware', 'manifest.json'), 'utf8')) : undefined;
if (firmware) console.log(`firmware bundled: ${Object.values(firmware.boards).map((b) => `${b.board} ${b.version} (build ${b.build})`).join(', ')}`);
else console.warn('WARNING: no firmware in the app. Build it first (tools/docker/build.sh firmware), or the app cannot flash controllers.');

step(2, 4, 'Assembling the archive folder');
const slug = branding.toolName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'configurator';
const folder = `${slug}-${pkg.version}`;
const stage = join(web, '.cache', 'unix');
const root = join(stage, folder);
rmSync(stage, { recursive: true, force: true });
mkdirSync(root, { recursive: true });

// The app, without source maps
cpSync(dist, join(root, 'app'), { recursive: true, filter: (src) => !src.endsWith('.map') });
const count = (dir) => readdirSync(dir).reduce((n, f) => n + (statSync(join(dir, f)).isDirectory() ? count(join(dir, f)) : 1), 0);
console.log(`app: ${count(join(root, 'app'))} files`);

// The launcher as one file
const { build: esbuild } = await import('esbuild');
await esbuild({ entryPoints: [join(web, 'desktop', 'launcher.cjs')], outfile: join(root, 'launcher.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node20', logLevel: 'warning' });

const { loadConfig } = createRequire(import.meta.url)('../desktop/remote-log.cjs');
const remoteLog = loadConfig(web);
console.log(remoteLog ? `log upload: on, to ${remoteLog.url} (org ${remoteLog.org}, stream ${remoteLog.stream})` : 'log upload: off (no O2_URL in the environment or .env.local)');
writeFileSync(join(root, 'manifest.json'), JSON.stringify({ bundle: true, name: branding.toolName, version: pkg.version, built: new Date().toISOString(), firmware: firmware?.boards ?? null, remoteLog }, null, 2));

writeFileSync(
  join(root, 'run.sh'),
  `#!/bin/sh
# Starts the ${branding.toolName}: a small web server on 127.0.0.1 that opens the configurator in Chrome or Edge.
# Needs Node.js 20 or newer (https://nodejs.org, or "brew install node" on a Mac). Options are passed on, eg
#   ./run.sh --log trace      log every USB report
#   ./run.sh --no-open        don't open a browser
#   ./run.sh --no-send-logs   don't send the log to support
here="$(cd "$(dirname "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is needed: install it from https://nodejs.org (or on a Mac: brew install node), then run this again." >&2
  exit 1
fi
major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$major" -lt 20 ]; then
  echo "Node.js 20 or newer is needed (this is $(node --version)). Update it from https://nodejs.org." >&2
  exit 1
fi
exec node "$here/launcher.cjs" "$@"
`,
);
chmodSync(join(root, 'run.sh'), 0o755);

writeFileSync(
  join(root, 'README.txt'),
  `${branding.toolName} ${pkg.version} for macOS and Linux
${'='.repeat(branding.toolName.length + pkg.version.length + 22)}

For people comfortable with a terminal. Needs Node.js 20 or newer and Chrome, Edge, Brave or Chromium
(Safari and Firefox can't talk to USB controllers).

1. Install Node.js from https://nodejs.org, or on a Mac with Homebrew: brew install node
2. In a terminal, in this folder:  ./run.sh
3. The configurator opens in Chrome or Edge. Keep the terminal open while you use it; Ctrl+C quits.

The terminal shows what the configurator does, and it is also written to "${branding.toolName}.log" in this
folder. ${remoteLog ? 'The log is also sent to support: the terminal and the start page show a support code to give them.\n./run.sh --no-send-logs turns that off. ' : ''}./run.sh --log trace logs every USB report.

Linux: the browser needs permission to open the controller. Install these udev rules once, then replug it:

  printf '%s\\n' 'SUBSYSTEM=="hidraw", ATTRS{idVendor}=="1209", TAG+="uaccess"' 'SUBSYSTEM=="usb", ATTRS{idVendor}=="1209", TAG+="uaccess"' 'SUBSYSTEM=="usb", ATTRS{idVendor}=="2e8a", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/69-santroller-web.rules
  sudo udevadm control --reload-rules && sudo udevadm trigger

macOS: nothing to install besides Node.js; there is no app to approve, since Node runs the script.
${firmware ? `\nFirmware inside: ${Object.values(firmware.boards).map((b) => `${b.board} ${b.version} (build ${b.build})`).join(', ')}\n` : ''}`,
);

step(3, 4, 'Compressing');
mkdirSync(release, { recursive: true });
const out = join(release, `${folder}-unix.tar.gz`);
rmSync(out, { force: true });
execFileSync('tar', ['-czf', out, '-C', stage, folder], { stdio: 'inherit', timeout: 5 * 60 * 1000 });
// The staged manifest holds the log upload credentials: keep them in the archive only
rmSync(stage, { recursive: true, force: true });

step(4, 4, 'Done');
console.log(out);
console.log(`${(statSync(out).size / 1024 / 1024).toFixed(1)} MB, built in ${elapsed()}`);
console.log(`Unpack it anywhere (tar -xzf ${folder}-unix.tar.gz) and run ./${folder}/run.sh on macOS or Linux.`);
