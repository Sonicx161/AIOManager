// Seed ./.tsbuildinfo from a donor worktree by rebasing fileNames paths.
// Usage: node scripts/seed-tsbuildinfo.mjs [donor-worktree] [--help]
// Donor resolution: CLI arg, else AIOMANAGER_DONOR_WORKTREE, else the most
// recently modified sibling worktree (same parent dir) containing .tsbuildinfo.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, '.tsbuildinfo');

function fail(msg) {
  console.error(`seed-tsbuildinfo: ${msg}`);
  process.exit(1);
}

function toSlashes(p) {
  return p.split(path.sep).join('/');
}

function relInside(parent, child) {
  const rel = path.relative(parent, child);
  if (rel === '') return '';
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel;
}

function expressFromRoot(abs) {
  const rel = path.relative(root, abs);
  if (rel === '') return '.';
  const inside = rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  return toSlashes(inside ? `./${rel}` : rel);
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log([
    'Usage: node scripts/seed-tsbuildinfo.mjs [donor-worktree]',
    '',
    'Seeds ./.tsbuildinfo from a donor worktree, rebasing every fileName',
    'path so it matches how tsc records paths in this worktree (including',
    'when node_modules is a symlink to a donor or shared location).',
    '',
    'Donor resolution order:',
    '  1. Positional CLI argument (donor worktree path)',
    '  2. AIOMANAGER_DONOR_WORKTREE environment variable',
    '  3. Most recently modified sibling worktree (same parent directory',
    '     as this worktree) that contains a .tsbuildinfo file.',
    '',
    'Refuses (nonzero exit) if the donor .tsbuildinfo is missing, if the',
    'donor compiler version differs from the installed tsc version, if',
    'rewriting would drop any entries, if two entries rebase to the same',
    'normalized target path, or if fileInfos is missing or malformed.',
  ].join('\n'));
  process.exit(0);
}
const positional = args.find((a) => !a.startsWith('-'));
if (args.some((a) => a.startsWith('-') && a !== '--help' && a !== '-h')) {
  fail(`unknown option: ${args.find((a) => a.startsWith('-'))} (see --help)`);
}

function defaultDonor() {
  const parent = path.dirname(root);
  let entries;
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(parent, e.name);
    if (path.resolve(dir) === root) continue;
    const info = path.join(dir, '.tsbuildinfo');
    if (!fs.existsSync(info)) continue;
    candidates.push({ dir, mtime: fs.statSync(info).mtimeMs });
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates.length ? candidates[0].dir : null;
}

const donorArg = positional || process.env.AIOMANAGER_DONOR_WORKTREE || defaultDonor();
if (!donorArg) {
  fail('no donor worktree: pass a path argument, set AIOMANAGER_DONOR_WORKTREE, or seed a sibling worktree .tsbuildinfo first (see --help)');
}
const donorRoot = path.resolve(donorArg);
const donorInfo = path.join(donorRoot, '.tsbuildinfo');
if (!fs.existsSync(donorInfo)) {
  fail(`donor .tsbuildinfo not found: ${donorInfo}`);
}

// Installed tsc version from this worktree's node_modules.
let installedVersion = null;
const pkgPath = path.join(root, 'node_modules', 'typescript', 'package.json');
try {
  installedVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
} catch {
  installedVersion = null;
}
if (!installedVersion) {
  fail(`installed tsc not found at ${pkgPath}; install dependencies first`);
}

let data;
try {
  data = JSON.parse(fs.readFileSync(donorInfo, 'utf8'));
} catch (err) {
  fail(`cannot parse donor .tsbuildinfo ${donorInfo}: ${err.message}`);
}
if (data.version !== installedVersion) {
  fail(`donor compiler version ${data.version} differs from installed tsc version ${installedVersion}; refusing to seed`);
}
if (!data || typeof data !== 'object' || Array.isArray(data)) {
  fail('donor .tsbuildinfo is not a JSON object; refusing to seed');
}
if (!Array.isArray(data.fileNames) || !data.fileNames.every((f) => typeof f === 'string' && f !== '')) {
  fail('donor .tsbuildinfo has no valid fileNames array; refusing to seed');
}
if (!Array.isArray(data.fileInfos)) {
  fail('donor .tsbuildinfo has no valid fileInfos array; refusing to seed');
}
if (data.fileInfos.length !== data.fileNames.length) {
  fail(`donor .tsbuildinfo fileNames/fileInfos length mismatch (${data.fileNames.length} vs ${data.fileInfos.length}); refusing to seed`);
}
for (let i = 0; i < data.fileInfos.length; i += 1) {
  const info = data.fileInfos[i];
  if (typeof info === 'string') {
    if (info === '') fail(`donor .tsbuildinfo fileInfos[${i}] is an empty string; refusing to seed`);
    continue;
  }
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    fail(`donor .tsbuildinfo fileInfos[${i}] is malformed; refusing to seed`);
  }
  if (typeof info.version !== 'string' || info.version === '') {
    fail(`donor .tsbuildinfo fileInfos[${i}] has no valid version; refusing to seed`);
  }
  if ('signature' in info && info.signature !== false && (typeof info.signature !== 'string' || info.signature === '')) {
    fail(`donor .tsbuildinfo fileInfos[${i}] has a malformed signature; refusing to seed`);
  }
  if ('affectsGlobalScope' in info && typeof info.affectsGlobalScope !== 'boolean') {
    fail(`donor .tsbuildinfo fileInfos[${i}] has a malformed affectsGlobalScope; refusing to seed`);
  }
  if ('impliedFormat' in info && (typeof info.impliedFormat !== 'number' || !Number.isFinite(info.impliedFormat))) {
    fail(`donor .tsbuildinfo fileInfos[${i}] has a malformed impliedFormat; refusing to seed`);
  }
}

const donorNmLexical = path.join(donorRoot, 'node_modules');
const donorNmReal = realpathOrNull(donorNmLexical);
const thisNmLexical = path.join(root, 'node_modules');
const thisNmReal = realpathOrNull(thisNmLexical);
const thisNmTarget = thisNmReal || thisNmLexical;

let changed = 0;
const rebased = data.fileNames.map((name) => {
  const absDonor = path.resolve(donorRoot, name);
  let targetAbs = null;
  if (donorNmReal) {
    const suffix = relInside(donorNmReal, absDonor);
    if (suffix !== null) targetAbs = path.join(thisNmTarget, suffix);
  }
  if (targetAbs === null) {
    const suffix = relInside(donorNmLexical, absDonor);
    if (suffix !== null) targetAbs = path.join(thisNmTarget, suffix);
  }
  if (targetAbs === null) {
    const suffix = relInside(donorRoot, absDonor);
    if (suffix !== null) targetAbs = path.join(root, suffix);
  }
  if (targetAbs === null) targetAbs = absDonor;
  const out = expressFromRoot(targetAbs);
  if (!out) fail(`cannot rebase fileName ${name}; refusing to seed`);
  if (out !== name) changed += 1;
  return out;
});

if (rebased.length !== data.fileNames.length || rebased.some((f) => !f)) {
  fail('rebasing would drop entries; refusing to seed');
}

const seenTargets = new Map();
for (let i = 0; i < rebased.length; i += 1) {
  const key = path.resolve(root, rebased[i]);
  if (seenTargets.has(key)) {
    fail(`donor .tsbuildinfo rebases to duplicate target ${rebased[i]} (entries ${seenTargets.get(key)} and ${i}); refusing to seed`);
  }
  seenTargets.set(key, i);
}

data.fileNames = rebased;
fs.writeFileSync(target, JSON.stringify(data));
console.log(`seed-tsbuildinfo: entries=${rebased.length} rebased=${changed}`);
console.log(`seed-tsbuildinfo: donor=${donorInfo}`);
console.log(`seed-tsbuildinfo: target=${target}`);
