/**
 * Templates agents need and the person decides about, in the home of an app that carries Open Artifacts
 * (`embedding-host.ts`).
 *
 * Elsewhere an agent that may not install a template gives the person a link to our home page. An app that embeds us has
 * its own pages, so its adapter is called (`install.request`), asks the person in its own way and answers
 * (`install.answer`). The agent ends its turn meanwhile; the answer comes to its session as the end of any long action
 * does (`WakeRouter.send`), so the session is started again where its app can do that.
 *
 * A request is one per entry, however many sessions wait for it. It is kept on disk until it is answered: the person
 * may answer the next day, after the app and the daemon were restarted. One whose template came here another way (the
 * person installed it in the app's templates page) counts as answered with yes.
 */

import { randomBytes } from 'node:crypto';
import {
  errorBody,
  OpenArtifactsError,
  TASK_HEADER,
  WAKE_SOURCE_KIND,
  typeUrl,
  type InstallAnswer,
  type InstallAnswered,
  type InstallRequest,
  type SessionRef,
  type WakePayload,
} from '@openartifactsai/protocol';
import type { AvailableEntry } from './marketplaces.ts';
import { files, readJson, writeJson } from './paths.ts';
import { sessionKeyOf } from './store.ts';

/** How long a "no" stands for the session that asked: an agent that tries again at once is not put to the person twice. */
export const DECLINED_MS = 2 * 60_000;
/** Requests kept waiting, at most: an agent does not fill the person's screen. */
const WAITING_MAX = 20;

/** What an agent's call that needs a template came to: the person is being asked, or has just said no. */
export interface InstallAsk {
  request: InstallRequest;
  declined?: boolean;
}

/** What {@link InstallRequests} is made with. */
export interface InstallRequestsOptions {
  /** Hands a request to the app's adapter; false when none is connected that takes them. */
  send: (request: InstallRequest) => boolean;
  /** Whether the app that takes requests is this session's to ask, connected now or not. */
  takes: () => boolean;
  /** Installs an entry for the person; answers the type's id here. */
  install: (entry: string) => Promise<string>;
  /** The id of the type installed here from an entry, or null. */
  installed: (entry: string) => string | null;
  /** Whether the entry's marketplace is still there: a newer version of the app may have left it out. */
  known: (entry: string) => boolean;
  /** Tells a session (`WakeRouter.send`). */
  tell: (session: SessionRef, message: WakePayload) => unknown;
  log: (line: string) => void;
}

type Waiting = InstallRequest & { harness: SessionRef[] };

/** The requests of this home that wait for the person. */
export class InstallRequests {
  private readonly o: InstallRequestsOptions;
  /** When each session was told no, by session key and entry. */
  private readonly declined = new Map<string, number>();
  private readonly answering = new Map<string, Promise<InstallAnswered>>();

  constructor(o: InstallRequestsOptions) {
    this.o = o;
  }

  private read(): Waiting[] {
    const kept = readJson<{ requests?: Waiting[] } | null>(files.installRequests(), null);
    return Array.isArray(kept?.requests) ? kept.requests.filter((r) => r && typeof r.id === 'string' && typeof r.entry === 'string' && Array.isArray(r.harness) && this.o.known(r.entry)) : [];
  }

  private write(requests: Waiting[]): void {
    writeJson(files.installRequests(), { requests }, 0o600);
  }

  /** What waits, as the app sees it. */
  list(): InstallRequest[] {
    return this.read().map(shown);
  }

  /** Whether a session's need would be put to the person. */
  asks(caller: SessionRef): boolean {
    return !!sessionKeyOf(caller) && this.o.takes();
  }

  /** `caller` needs `item`: the person is asked, once for all sessions that need it. Null: nobody here to ask. */
  ask(item: AvailableEntry, caller: SessionRef): InstallAsk | null {
    const key = sessionKeyOf(caller);
    if (!key || !this.o.takes()) return null;
    const all = this.read();
    const known = all.find((r) => r.entry === item.entry);
    const said = this.declined.get(`${key}\n${item.entry}`);
    if (!known && said !== undefined && Date.now() - said < DECLINED_MS) return { request: shown(requestOf(item, caller)), declined: true };
    const request = known ?? requestOf(item, caller);
    if (!known && all.length >= WAITING_MAX) return null;
    if (known && !known.harness.some((s) => sessionKeyOf(s) === key)) {
      known.harness.push(caller);
      known.sessions.push(sessionOf(caller));
    }
    if (!known) all.push(request);
    this.write(all);
    this.o.log(`install request ${request.id}: ${key} needs ${item.entry}`);
    this.o.send(shown(request));
    return { request: shown(request) };
  }

  /** The app connected: what still waits goes to it again. */
  resend(): void {
    for (const request of this.list()) this.o.send(request);
  }

  /** What the person said. A failed install leaves the request waiting, so they may try again. */
  answer(id: string, answer: InstallAnswer): Promise<InstallAnswered> {
    if (answer !== 'install' && answer !== 'decline') throw new OpenArtifactsError('invalid_argument', 'answer is install or decline.');
    const running = this.answering.get(id);
    if (running) return running;
    const work = this.settle(id, answer).finally(() => this.answering.delete(id));
    this.answering.set(id, work);
    return work;
  }

  private async settle(id: string, answer: InstallAnswer): Promise<InstallAnswered> {
    const request = this.read().find((r) => r.id === id);
    if (!request) throw new OpenArtifactsError('not_found', `No install request ${id} waits: it was answered already.`, { status: 404 });
    if (answer === 'decline') {
      this.finish(request, 'declined');
      return { state: 'declined' };
    }
    try {
      const type = this.o.installed(request.entry) ?? (await this.o.install(request.entry));
      this.finish(request, { type });
      return { state: 'installed', type };
    } catch (error) {
      const { code, message } = errorBody(error);
      this.o.log(`install request ${id}: ${request.entry} was not installed (${code}): ${message}`);
      // Its marketplace has it no more: nobody can say yes to it.
      if (code === 'not_found') this.finish(request, 'gone');
      return { state: 'failed', code, message };
    }
  }

  /** Types changed: a request whose template is here now is done. */
  refresh(): void {
    for (const request of this.read()) {
      const type = this.answering.has(request.id) ? null : this.o.installed(request.entry);
      if (type) this.finish(request, { type });
    }
  }

  /** Takes a request off the list and tells the sessions that waited what came of it. */
  private finish(given: Waiting, outcome: { type: string } | 'declined' | 'gone'): void {
    const all = this.read();
    // Read again: another session may have joined while it was being installed.
    const request = all.find((r) => r.id === given.id);
    if (!request) return;
    this.write(all.filter((r) => r.id !== given.id));
    const type = typeof outcome === 'object' ? outcome.type : null;
    const text = [
      TASK_HEADER,
      `Template: ${request.entry}`,
      `Task: ${request.id} (install)`,
      '',
      type
        ? `The person said yes, and the template is installed as the type ${type}. Go on with what they asked for: Artifact {action: "publish", type_url: "${typeUrl(type)}", title}.`
        : outcome === 'gone'
          ? 'The person said yes, but its marketplace does not have this template any more, so it is not installed. Do not ask for it again; tell them what you can do with what is installed instead.'
          : 'The person said no: the template is not installed. Do not ask for it again unless they bring it up; tell them what you can do with what is installed instead.',
    ].join('\n');
    for (const session of request.harness) {
      if (outcome === 'declined') this.declined.set(`${sessionKeyOf(session)}\n${request.entry}`, Date.now());
      this.o.tell(session, {
        artifact: '',
        artifactId: '',
        text,
        source: {
          kind: WAKE_SOURCE_KIND,
          artifactId: '',
          url: '',
          title: '',
          root: '',
          viewUrl: '',
          threads: [],
          requests: [],
          task: { id: request.id, action: 'install', ok: !!type },
          summary: `${request.entry} ${type ? 'is installed' : outcome === 'gone' ? 'is not offered any more' : 'was not wanted'}`.slice(0, 120),
          reason: 'task',
          from: { kind: 'system' },
        },
      });
    }
    this.o.log(`install request ${request.id}: ${request.entry} ${type ? `installed as ${type}` : outcome}; told ${request.harness.length} session(s)`);
  }
}

const sessionOf = (ref: SessionRef): InstallRequest['sessions'][number] => ({ session: ref.session ?? null, workspace: ref.workspace ?? null });

const requestOf = (item: AvailableEntry, caller: SessionRef): Waiting => ({
  id: `ins_${randomBytes(6).toString('hex')}`,
  entry: item.entry,
  name: item.name,
  summary: item.summary,
  base: item.base,
  marketplace: item.marketplace,
  official: item.official,
  at: new Date().toISOString(),
  sessions: [sessionOf(caller)],
  harness: [{ ...caller }],
});

const shown = ({ harness: _own, ...request }: Waiting): InstallRequest => request;
