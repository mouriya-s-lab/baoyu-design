/**
 * A stand-in for the service that syncs local copies (`replica/types.ts`): it syncs nothing, keeps what it was told in
 * {@link FakeReplicas.calls}, and answers with the statuses and results a test gives it. {@link publishedCopy} makes an
 * artifact that counts as published, without a site.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OpenArtifactsError, type ArtifactRecord, type ConflictAnswer, type LocalRefusal, type ReplicaConflict, type ReplicaMode, type ReplicaSide, type ReplicaStatus, type ReplicaSyncResult, type ReplicaVersionText } from '@openartifactsai/protocol';
import { readVersion } from '../src/replica/conflicts.ts';
import type { Replicas, SyncReason } from '../src/replica/types.ts';
import type { ArtifactStore } from '../src/store.ts';
import { tempDir } from './helpers.ts';

export const SITE = 'work';
export const SITE_HOST = 'https://artifacts.example.com';
export const siteUrl = (id: string): string => `${SITE_HOST}/a/${id}`;

export const CONFLICT: ReplicaConflict = {
  path: 'slides/title.html',
  kind: 'changed',
  label: 'Title',
  offers: ['mine', 'site'],
  files: { base: '_agent/conflicts/slides/title.html/base', local: '_agent/conflicts/slides/title.html/local', site: '_agent/conflicts/slides/title.html/site' },
};

export const GONE: ReplicaConflict = {
  path: 'my notes.txt',
  kind: 'deleted-here',
  offers: ['site', 'mine'],
  files: { base: '_agent/conflicts/my notes.txt/base', local: null, site: '_agent/conflicts/my notes.txt/site' },
};

export class FakeReplicas implements Replicas {
  store!: ArtifactStore;
  /** What it was told, in order: `opened art_…`, `turnEnded art_…`, `pages art_… open`. */
  calls: string[] = [];
  syncs: { id: string; reason?: SyncReason; answers?: ConflictAnswer[] }[] = [];
  modes: { id: string; mode: ReplicaMode; options?: { returnsToLocal?: boolean } }[] = [];
  /** What differs from a synced copy, by artifact. */
  given = new Map<string, Partial<ReplicaStatus>>();
  /** What the next sync of an artifact did; its status is {@link given} after `then`. */
  next = new Map<string, Partial<Omit<ReplicaSyncResult, 'status'>> & { then?: Partial<ReplicaStatus> }>();
  refuses: LocalRefusal | null = null;
  /** What a side has of a part of a doc or a workbook: `<path> <side>` → its words. */
  words = new Map<string, string | null>();
  pulled: string[] = [];
  private listeners = new Set<(status: ReplicaStatus) => void>();

  isLocal(record: Pick<ArtifactRecord, 'remote'> | null | undefined): boolean {
    return record?.remote?.mode === 'local';
  }

  status(id: string): ReplicaStatus | null {
    const remote = this.store.get(id)?.remote;
    if (!remote) return null;
    return {
      id,
      site: remote.name,
      siteName: 'Work',
      url: remote.url,
      mode: remote.mode ?? 'live',
      localRefusal: null,
      state: 'synced',
      changes: 0,
      incoming: false,
      syncedAt: '2026-12-20T10:00:00.000Z',
      conflicts: [],
      error: null,
      policy: 'auto',
      ...this.given.get(id),
    };
  }

  refusal(): LocalRefusal | null {
    return this.refuses;
  }

  async sync(id: string, options: { reason?: SyncReason; answers?: ConflictAnswer[] } = {}): Promise<ReplicaSyncResult> {
    if (!this.status(id)) throw new OpenArtifactsError('not_found', `${id} is not published.`);
    this.syncs.push({ id, ...options });
    const { then, ...did } = this.next.get(id) ?? {};
    this.next.delete(id);
    if (then) this.set(id, then);
    return { sent: [], received: [], merged: [], delivered: 0, ...did, status: this.status(id)! };
  }

  version(id: string, path: string, side: ReplicaSide): ReplicaVersionText | null {
    const file = this.status(id)?.conflicts.find((conflict) => conflict.path === path)?.files[side];
    if (!file) return null;
    const words = this.words.get(`${path} ${side}`);
    return words === undefined ? readVersion(this.store.authorizedRoot(this.store.require(id)), file) : { text: words, bytes: Buffer.byteLength(words ?? '') };
  }

  async setMode(id: string, mode: ReplicaMode, options?: { returnsToLocal?: boolean }): Promise<ReplicaStatus> {
    this.modes.push({ id, mode, ...(options ? { options } : {}) });
    if (this.given.get(id)?.state === 'conflict') throw new OpenArtifactsError('conflict', 'Its sync waits for a choice.', { status: 409 });
    if (mode === 'local' && this.refuses) throw new OpenArtifactsError('unsupported', 'The site is too old for a copy here.');
    const record = this.store.require(id);
    const { returnsToLocal: _, ...remote } = record.remote!;
    this.store.update(id, { remote: { ...remote, mode, ...(options?.returnsToLocal ? { returnsToLocal: true as const } : {}) } });
    return { ...this.status(id)!, ...(options?.returnsToLocal ? { returnsToLocal: true as const } : {}) };
  }

  async pull(link: string): Promise<{ id: string; created: boolean }> {
    this.pulled.push(link);
    const id = /art_[0-9a-z]+/.exec(link)?.[0];
    if (!id || !this.store.get(id)) throw new OpenArtifactsError('not_found', 'No connected site has an artifact of yours at this address.', { fix: 'Sign in to its site first: open-artifacts site add <url>.' });
    return { id, created: false };
  }

  opened(id: string): void {
    this.calls.push(`opened ${id}`);
  }
  edited(id: string, paths: readonly string[]): void {
    this.calls.push(`edited ${id} ${paths.join(' ')}`);
  }

  turnEnded(id: string): void {
    this.calls.push(`turnEnded ${id}`);
  }
  pages(id: string, open: boolean): void {
    this.calls.push(`pages ${id} ${open ? 'open' : 'closed'}`);
  }

  onStatus(listener: (status: ReplicaStatus) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Changes a status and says so, as the service does. */
  set(id: string, status: Partial<ReplicaStatus>): void {
    this.given.set(id, status);
    for (const listener of this.listeners) listener(this.status(id)!);
  }

  busy(): boolean {
    return false;
  }
  close(): void {}

  /** Forgets what one test left for the next. */
  reset(): void {
    this.calls = [];
    this.syncs = [];
    this.modes = [];
    this.pulled = [];
    this.given.clear();
    this.next.clear();
    this.words.clear();
    this.refuses = null;
  }
}

/** An artifact with files that is published to {@link SITE}; `mode` as the record keeps it. */
export function publishedCopy(store: ArtifactStore, title: string, options: { mode?: ReplicaMode; type?: string; files?: Record<string, string>; owner?: ArtifactRecord['owner'] } = {}): string {
  const root = tempDir('open-artifacts-copy-');
  const files = options.files ?? { 'index.html': `<!doctype html><title>${title}</title>` };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const record = store.create({ type: options.type ?? 'page', title, root, owner: options.owner ?? null });
  publishHere(store, record.id, options.mode ?? 'local');
  return record.id;
}

/** Marks an artifact as published to {@link SITE}. */
export function publishHere(store: ArtifactStore, id: string, mode: ReplicaMode | null = 'local'): void {
  store.update(id, { remote: { name: SITE, host: SITE_HOST, url: siteUrl(id), base: {}, syncedAt: '2026-12-20T10:00:00.000Z', ...(mode ? { mode } : {}) } });
}
