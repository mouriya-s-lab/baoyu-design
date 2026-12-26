/**
 * An app that carries Open Artifacts as its own (`host` of `createHarness`): what its product offers, written once to
 * `<home>/host.json` (`embedding-host.ts` of the protocol), which everything that runs on that home goes by.
 *
 * The file is what counts, not who wrote it: an app in another language writes the same file itself. A daemon says which
 * file it started with (`DaemonState.host`, the sha256 of its bytes), so a kit that finds a daemon of another file, or
 * one too old to know the file at all, replaces it ({@link ensureDaemon}) and never works without the app's limits.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EMBEDDING_HOST_FILE, OpenArtifactsError, readEmbeddingHost, type DaemonState, type EmbeddingHost } from '@openartifactsai/protocol';
import { isSharedHome, resolveHome } from './legacy.ts';

/** What an app says of itself: an {@link EmbeddingHost} without what the kit fills in. */
export type HostDeclaration = Omit<EmbeddingHost, 'schema' | 'harness'>;

const pathOf = (home: string): string => join(home, EMBEDDING_HOST_FILE);
const digestOf = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

/** The bytes of the home's `host.json`, or null when there is none. One that cannot be read is an error, not "none". */
function hostBytes(home: string): Buffer | null {
  try {
    return readFileSync(pathOf(home));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new OpenArtifactsError('invalid_host', `${pathOf(home)} cannot be read: ${(error as Error).message}`);
  }
}

/** sha256 (hex) of the home's `host.json`; null when there is none, and in the shared home, where no daemon reads one. */
export function hostDigest(home: string): string | null {
  const bytes = isSharedHome(home) ? null : hostBytes(home);
  return bytes ? digestOf(bytes) : null;
}

/** Whether a running daemon goes by the home's `host.json` as it is now (or there is none, and it has none). */
export const servesHost = (state: Pick<DaemonState, 'host'>, home: string): boolean => (state.host ?? null) === hostDigest(home);

/** What is wrong with the home's `host.json`, in one text; null when it reads or there is none. */
export function hostProblem(home: string): string | null {
  try {
    const bytes = isSharedHome(home) ? null : hostBytes(home);
    if (!bytes) return null;
    const { problems } = readEmbeddingHost(JSON.parse(bytes.toString('utf8')));
    return problems.length ? `${pathOf(home)}: ${problems.join(' ')}` : null;
  } catch (error) {
    return error instanceof OpenArtifactsError ? error.message : `${pathOf(home)} is not JSON: ${(error as Error).message}`;
  }
}

/**
 * Writes what the app `harness` offers to its home's `host.json`, when it says something new; answers the file's
 * digest. Refused (`invalid_host`) without a home of the app's own, in the shared home, in a home that belongs to
 * another app, and for a declaration with any problem: a limit that does not read must not be taken for none.
 */
export function declareHost(home: string | undefined, harness: string, declaration: HostDeclaration): string {
  if (!home) {
    throw new OpenArtifactsError('invalid_host', 'host needs an Open Artifacts home of the app\'s own.', { fix: 'Pass home: a folder in your app\'s data, e.g. <userData>/open-artifacts.' });
  }
  const at = resolveHome({ home });
  if (isSharedHome(at)) {
    throw new OpenArtifactsError('invalid_host', `${at} is the home the person's agent apps share: host is for a home of the app's own.`, {
      fix: 'Pass another home: a folder in your app\'s data, e.g. <userData>/open-artifacts.',
    });
  }
  const { title, types, marketplaces, preinstall, places, ...unknown } = declaration;
  // Every key goes in, known or not: `readEmbeddingHost` names a misspelt one.
  const said = { schema: 1, harness, title, types, marketplaces, preinstall, places, ...unknown };
  const text = `${JSON.stringify(said, null, 2)}\n`;
  const { problems } = readEmbeddingHost(JSON.parse(text));
  if (problems.length) throw new OpenArtifactsError('invalid_host', `host: ${problems.join(' ')}`);
  const kept = hostBytes(at);
  if (kept) {
    let owner: unknown;
    try {
      owner = (JSON.parse(kept.toString('utf8')) as { harness?: unknown }).harness;
    } catch {
      // Not readable as a host: this app's word replaces it.
    }
    if (typeof owner === 'string' && owner !== harness) {
      throw new OpenArtifactsError('invalid_host', `${at} belongs to ${owner}: ${pathOf(at)} says so.`, { fix: `Give ${harness} a home of its own.` });
    }
    if (kept.toString('utf8') === text) return digestOf(kept);
  }
  mkdirSync(at, { recursive: true });
  const temp = `${pathOf(at)}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, text);
    renameSync(temp, pathOf(at));
  } finally {
    rmSync(temp, { force: true });
  }
  return digestOf(text);
}
