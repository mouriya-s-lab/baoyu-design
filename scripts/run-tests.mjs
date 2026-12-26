#!/usr/bin/env node
/**
 * Workspace test runner (`npm test`): splits discovered test files into two pools so pure unit tests avoid spawning
 * ~1,400 separate Node.js processes while stateful / env-mutating / server / subprocess tests keep full process
 * isolation.
 *
 *   npm test                         run both pools (slowest isolated suites start first)
 *   npm run test:unit                pure shared-process pool only (~1,350 files, finishes in seconds)
 *   npm run test:integration         process-isolated pool only
 *   node scripts/run-tests.mjs --only <substring>   filter test files by path substring
 */
import './test-env.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.dirname(here);
const testEnvUrl = pathToFileURL(path.join(here, 'test-env.mjs')).href;

/**
 * Any file matching this pattern runs in its own Node.js process (`--test-isolation=process`) so module hooks,
 * process.env / globalThis / Zustand store singletons, local servers, fixtures and child processes stay isolated.
 */
export const ISOLATION_HAZARD =
  /registerHooks|module\.register|mock\.module|process\.chdir|process\.env\[|process\.env\.\w+\s*=|delete\s+process\.env|globalThis\b|from\s+['"]\.\/helpers\.ts['"]|from\s+['"]\.\/harness\.ts['"]|from\s+['"]\.\/[a-z-]+-fixture\.ts['"]|\b(?:spawn|spawnSync|execFile|execFileSync|fork)\b|createServer|startDaemon|startHost|TypeServer|\.listen\s*\(|syncBuiltinESMExports|mock\.method\s*\(|mock\.timers|setKitLanguage|setUiLanguage|from\s+['"]\.\.\/src\/state\/|\buse(?:Document|View|DesignSystems|Board|Selection|Tool)\b/;

/** Longest isolated test files start first so no slow file begins at the end and leaves other cores idle. */
const SLOW_ISOLATED = [
  'packages/host-cloudflare/test/catalog-d1.test.ts',
  'packages/server-sdk/test/frame-snapshot.test.ts',
  'packages/host/test/postgres-catalog.test.ts',
  'packages/host/test/stored-host.test.ts',
  'packages/host/test/postgres-host.test.ts',
  'packages/server-sdk/test/capture.test.ts',
  'packages/daemon/test/orca-wake-daemon.test.ts',
  'packages/daemon/test/rewake-hook.test.ts',
  'packages/daemon/test/daemon.test.ts',
  'packages/type-server/test/server.test.ts',
  'packages/motion-stage/test/stills-launch.test.ts',
  'packages/daemon/test/remote-cli.test.ts',
  'packages/daemon/test/folders-share.test.ts',
];

const SLOW_PURE = [
  'packages/motion-audio/test/band-sound.test.ts',
];

/** Discovers every workspace test file in deterministic POSIX-sorted order (matches package.json globs). */
export function discoverTestFiles(root = repoRoot) {
  const dirs = [];
  const packagesDir = path.join(root, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) dirs.push([path.join(packagesDir, entry.name, 'test'), '.test.ts']);
    }
  }
  dirs.push(
    [path.join(root, 'plugins', 'dsh', 'test'), '.test.ts'],
    [path.join(root, 'plugins', 'zcode', 'test'), '.test.mjs'],
    [path.join(root, 'plugins', 'orca', 'test'), '.test.mjs'],
    [path.join(root, 'examples', 'host-plugins'), '.test.mjs'],
    [path.join(root, 'examples', 'harness-node'), '.test.mjs'],
    [path.join(root, 'examples', 'harness-stdio'), '.test.mjs'],
    [path.join(root, 'examples', 'host-app'), '.test.mjs'],
    [path.join(root, 'plugins', 'pi', 'test'), '.test.ts'],
    [path.join(root, 'plugins', 'opencode', 'test'), '.test.ts'],
    [path.join(root, 'plugins', 'omp', 'test'), '.test.ts'],
    [path.join(root, 'plugins', 'doubao', 'test'), '.test.ts'],
    [path.join(root, 'plugins', 'hermes', 'test'), '.test.mjs'],
    [path.join(root, 'scripts'), '.test.mjs'],
  );
  const files = [];
  for (const [dir, suffix] of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && entry.name.endsWith(suffix)) files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

const toPosix = (file, root = repoRoot) => path.relative(root, file).split(path.sep).join('/');

/** Splits files into pure shared-process candidates and process-isolated files. */
export function partitionTestFiles(files, root = repoRoot) {
  const pure = [];
  const isolated = [];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    if (ISOLATION_HAZARD.test(src)) isolated.push(file);
    else pure.push(file);
  }
  const rank = (list, file) => {
    const idx = list.indexOf(toPosix(file, root));
    return idx === -1 ? list.length : idx;
  };
  isolated.sort((a, b) => rank(SLOW_ISOLATED, a) - rank(SLOW_ISOLATED, b) || toPosix(a, root).localeCompare(toPosix(b, root)));
  pure.sort((a, b) => rank(SLOW_PURE, a) - rank(SLOW_PURE, b) || toPosix(a, root).localeCompare(toPosix(b, root)));
  return { pure, isolated };
}

/**
 * Groups pure files by directory so each package's modules are parsed/stripped once per chunk, splitting large test
 * directories into chunks of at most `maxPerChunk` files so multi-core machines fan out cleanly.
 */
export function chunkPureFiles(files, maxPerChunk = 65, root = repoRoot) {
  const byDir = new Map();
  for (const file of files) {
    const relDir = toPosix(path.dirname(file), root);
    let list = byDir.get(relDir);
    if (!list) byDir.set(relDir, (list = []));
    list.push(file);
  }
  const chunks = [];
  // Keep slow pure files in their own small chunk started first.
  const slowSet = new Set(SLOW_PURE);
  for (const [dir, list] of byDir) {
    const slow = list.filter((f) => slowSet.has(toPosix(f, root)));
    const rest = list.filter((f) => !slowSet.has(toPosix(f, root)));
    if (slow.length) chunks.push({ label: `${dir} (slow)`, files: slow, priority: 0 });
    for (let i = 0; i < rest.length; i += maxPerChunk) {
      const slice = rest.slice(i, i + maxPerChunk);
      const part = rest.length > maxPerChunk ? ` [${Math.floor(i / maxPerChunk) + 1}/${Math.ceil(rest.length / maxPerChunk)}]` : '';
      chunks.push({ label: `${dir}${part}`, files: slice, priority: 1 });
    }
  }
  // Start slow chunks and largest chunks first.
  chunks.sort((a, b) => a.priority - b.priority || b.files.length - a.files.length || a.label.localeCompare(b.label));
  return chunks;
}

/** Runs one pure chunk in a single Node process with `--test-isolation=none`. */
function runPureChunk(chunk, extraArgs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = ['--import', testEnvUrl, '--test', '--test-isolation=none', '--test-reporter=spec', ...extraArgs, ...chunk.files];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => {
      const count = (key) => {
        const m = new RegExp(`ℹ ${key} (\\d+)`).exec(stdout);
        return m ? Number(m[1]) : 0;
      };
      resolve({
        label: chunk.label,
        files: chunk.files.length,
        code: code ?? 1,
        ms: Date.now() - started,
        tests: count('tests'),
        pass: count('pass'),
        fail: count('fail'),
        skipped: count('skipped'),
        stdout,
        stderr,
      });
    });
  });
}

async function runPurePool(pureFiles, concurrency, extraArgs) {
  if (!pureFiles.length) return { ok: true, tests: 0, pass: 0, fail: 0, skipped: 0 };
  const chunks = chunkPureFiles(pureFiles);
  let cursor = 0;
  const totals = { ok: true, tests: 0, pass: 0, fail: 0, skipped: 0 };
  const worker = async () => {
    while (cursor < chunks.length) {
      const chunk = chunks[cursor++];
      const res = await runPureChunk(chunk, extraArgs);
      totals.tests += res.tests;
      totals.pass += res.pass;
      totals.fail += res.fail;
      totals.skipped += res.skipped;
      if (res.code !== 0) {
        totals.ok = false;
        process.stdout.write(`✖ pure [${res.label}] (${res.files} files, ${(res.ms / 1000).toFixed(1)}s)\n${res.stdout}${res.stderr}\n`);
      } else {
        process.stdout.write(`✔ pure [${res.label}] ${res.pass} tests / ${res.files} files (${(res.ms / 1000).toFixed(1)}s)\n`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
  return totals;
}

function runIsolatedPool(isolatedFiles, concurrency, { namePattern, skipPattern }) {
  if (!isolatedFiles.length) return Promise.resolve({ ok: true, tests: 0, pass: 0, fail: 0, skipped: 0 });
  return new Promise((resolve) => {
    const totals = { ok: true, tests: 0, pass: 0, fail: 0, skipped: 0 };
    const stream = run({
      files: isolatedFiles,
      concurrency,
      isolation: 'process',
      execArgv: ['--import', testEnvUrl],
      ...(namePattern ? { testNamePatterns: [new RegExp(namePattern)] } : {}),
      ...(skipPattern ? { testSkipPatterns: [new RegExp(skipPattern)] } : {}),
    });
    stream.on('test:pass', ({ skip, details }) => {
      if (details?.type === 'suite') return;
      totals.tests++;
      if (skip) totals.skipped++;
      else totals.pass++;
    });
    stream.on('test:fail', ({ todo, details }) => {
      if (details?.type === 'suite') return;
      totals.tests++;
      if (!todo) {
        totals.fail++;
        totals.ok = false;
      }
    });
    const out = stream.compose(spec);
    out.pipe(process.stdout, { end: false });
    out.on('end', () => resolve(totals));
  });
}

async function main() {
  const args = process.argv.slice(2);
  let mode = 'all'; // 'all' | 'unit' | 'isolated'
  let only = null;
  let concurrency = null;
  let namePattern = null;
  let skipPattern = null;
  const extraPureArgs = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--unit') mode = 'unit';
    else if (arg === '--isolated') mode = 'isolated';
    else if (arg === '--only') only = args[++i];
    else if (arg === '--concurrency') concurrency = Number(args[++i]);
    else if (arg === '--test-name-pattern') {
      namePattern = args[++i];
      extraPureArgs.push('--test-name-pattern', namePattern);
    } else if (arg.startsWith('--test-name-pattern=')) {
      namePattern = arg.slice('--test-name-pattern='.length);
      extraPureArgs.push(arg);
    } else if (arg === '--test-skip-pattern') {
      skipPattern = args[++i];
      extraPureArgs.push('--test-skip-pattern', skipPattern);
    } else if (arg.startsWith('--test-skip-pattern=')) {
      skipPattern = arg.slice('--test-skip-pattern='.length);
      extraPureArgs.push(arg);
    }
  }

  const started = Date.now();
  const cpus = os.availableParallelism();
  const maxConcurrency = concurrency && Number.isInteger(concurrency) && concurrency > 0 ? concurrency : Math.max(2, cpus);
  let files = discoverTestFiles();
  if (only) {
    const terms = only.split(',').map((s) => s.trim()).filter(Boolean);
    files = files.filter((f) => terms.some((t) => toPosix(f).includes(t)));
  }
  const { pure, isolated } = partitionTestFiles(files);
  const runPure = mode !== 'isolated' ? pure : [];
  const runIsolated = mode !== 'unit' ? isolated : [];

  process.stdout.write(`ℹ test runner: ${runPure.length} pure (shared-process) + ${runIsolated.length} isolated (process), concurrency ${maxConcurrency}\n`);

  // Run the fast pure unit pool first across all cores (~10s for ~1,345 files), then run the isolated process pool
  // without CPU oversubscription so timing-sensitive integration and Chrome tests never starve under load.
  const pureTotals = runPure.length ? await runPurePool(runPure, maxConcurrency, extraPureArgs) : { ok: true, tests: 0, pass: 0, fail: 0, skipped: 0 };
  const isoTotals = runIsolated.length ? await runIsolatedPool(runIsolated, maxConcurrency, { namePattern, skipPattern }) : { ok: true, tests: 0, pass: 0, fail: 0, skipped: 0 };

  const totalTests = pureTotals.tests + isoTotals.tests;
  const totalPass = pureTotals.pass + isoTotals.pass;
  const totalFail = pureTotals.fail + isoTotals.fail;
  const totalSkipped = pureTotals.skipped + isoTotals.skipped;
  const durationMs = Date.now() - started;

  process.stdout.write(
    `\nℹ total tests ${totalTests} (pass ${totalPass}, fail ${totalFail}, skipped ${totalSkipped}) in ${(durationMs / 1000).toFixed(1)}s\n`,
  );
  if (!pureTotals.ok || !isoTotals.ok || totalFail > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
