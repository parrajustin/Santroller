// Copies the firmware build (cmake -B build-fw, see README) into public/firmware/, where the configurator
// fetches it for "Erase and Configure" and updates. Run: npm run firmware [build dir]
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const build = resolve(process.argv[2] ?? resolve(repo, 'build-fw'));
const out = fileURLToPath(new URL('../public/firmware/', import.meta.url));
const need = ['santroller_fota.uf2', 'santroller_fota_image.bin', 'santroller_layout.json', 'commit.hash'];
for (const f of need) if (!existsSync(resolve(build, f))) throw new Error(`${resolve(build, f)} is missing: build the firmware first`);
mkdirSync(out, { recursive: true });
const layout = JSON.parse(readFileSync(resolve(build, 'santroller_layout.json'), 'utf8'));
const version = readFileSync(resolve(build, 'commit.hash'), 'utf8').trim();
let buildNumber = 0;
try {
  buildNumber = Number(execFileSync('git', ['-C', repo, 'rev-list', '--count', version], { encoding: 'utf8' }).trim()) || 0;
} catch {
  console.warn('could not count commits for the build number; using 0');
}
const board = layout.board;
copyFileSync(resolve(build, 'santroller_fota.uf2'), resolve(out, `santroller_${board}.uf2`));
copyFileSync(resolve(build, 'santroller_fota_image.bin'), resolve(out, `santroller_${board}.bin`));
const manifestPath = resolve(out, 'manifest.json');
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : { boards: {} };
manifest.boards[board] = { ...layout, version, build: buildNumber, uf2: `santroller_${board}.uf2`, ota: `santroller_${board}.bin` };
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(`copied ${board} firmware ${version} (build ${buildNumber}) to ${out}`);
