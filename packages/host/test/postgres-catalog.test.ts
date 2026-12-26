/**
 * The host's tests of the catalog, unchanged, on Postgres (`postgres-hooks.ts`): the ones that reach the most SQL on
 * PGlite, Postgres in this process; and with `OA_TEST_DATABASE_URL` (a server where databases may be made and dropped)
 * every test that opens a catalog, through the host's own driver. CI has such a server.
 *
 * Three tests are SQLite's own and skipped: they read its journal mode, its files and its table list.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
// `--import` takes a URL: a Windows path is not one.
const hooks = new URL('./postgres-hooks.ts', import.meta.url).href;
const testEnv = new URL('../../../scripts/test-env.mjs', import.meta.url).href;
const SQLITE_ONLY = ['migrations are idempotent and recorded', 'no secret is stored in clear', 'a folder read as JSON .*'];
const ON_PGLITE = ['catalog', 'catalog-folders', 'app-folders-share', 'admin-audit', 'link-routes', 'link-sync', 'mcp-events', 'mcp-oauth', 'mcp-webhooks', 'plugins-kv'].map((name) => `${name}.test.ts`);

/** Every test file that opens a catalog, itself or through a fixture. */
const all = (): string[] => readdirSync(here).filter((name) => name.endsWith('.test.ts') && /from '(\.\.\/src\/node\/sqlite|\.\/(app|auth|link|mcp)-fixture)\.ts'/.test(readFileSync(join(here, name), 'utf8')));

/** Runs test files on Postgres in a process of their own; every one of their tests must have run and passed. */
async function passes(files: string[], atLeast: number, env: Record<string, string> = {}): Promise<void> {
  // Each worker process holds at most 1 Postgres connection (schema-isolated in postgres-shim.ts).
  const concurrency = Math.max(4, Math.min(8, availableParallelism()));
  const args = ['--import', testEnv, '--import', hooks, '--test', `--test-concurrency=${concurrency}`, '--test-reporter=tap', ...SQLITE_ONLY.map((name) => `--test-skip-pattern=^${name}$`), ...files.map((name) => join(here, name))];
  // Without the runner's marker the child runs its tests, rather than reporting to this run.
  const { NODE_TEST_CONTEXT: _, OA_TEST_DATABASE_URL: __, ...inherited } = process.env;
  const child = spawn(process.execPath, args, { env: { ...inherited, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 240_000 });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text: string) => (output += text));
  await new Promise((done) => child.on('close', done));
  const count = (name: string): number => Number(new RegExp(`^# ${name} (\\d+)`, 'm').exec(output)?.[1] ?? -1);
  const failures = output.split('\n').filter((line) => /^\s*(not ok|error:)/.test(line));
  assert.equal(count('fail'), 0, `${failures.join('\n')}\n${output.slice(-3000)}`);
  assert.ok(count('tests') >= atLeast, `only ${count('tests')} tests ran:\n${output.slice(-2000)}`);
  assert.equal(count('pass'), count('tests'));
}

test('the catalog, its folders, tokens, events and audit log work on Postgres (PGlite)', () => passes(ON_PGLITE, 129));

const server = process.env.OA_TEST_DATABASE_URL;
test('every test with a catalog passes on a real Postgres', { skip: !server && 'OA_TEST_DATABASE_URL names no server' }, () => passes(all(), 600, { OA_TEST_DATABASE_URL: server! }));
