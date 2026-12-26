/**
 * Anonymous statistics (`docs/statistics.md`; the bodies and the names they may carry are the protocol's
 * `statistics.ts`): what this computer counts, what it sends, and the record of what it sent.
 *
 * Everything asks one gate, {@link Statistics.sending}: nothing is counted, sent or asked for before the person was
 * told, after they turned it off, or where the environment says no. What is counted is kept in files of its own under
 * `<home>/statistics/`, by names from fixed lists only, so the name of a person's own type, template or agent app is
 * not written there either:
 *
 *   state.json   when and where the person was told, the last day a report was accepted for, and who is sending now
 *   days.json    the counts of the days not sent yet; deleted the moment statistics are turned off
 *   sent.json    the last requests sent, word for word, with their answers
 *
 * A finished day is sent once, in the background, some minutes after the daemon starts or after midnight UTC. The day
 * leaves `days.json` and enters `sent.json` before its request goes, so a daemon that ends meanwhile, or another one
 * of the same home, never sends it twice; only when no answer came at all is it put back and tried again later. No
 * failure is shown anywhere but in the daemon's log and in that record, and nothing waits for a request.
 */

import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  clampCount,
  countedAgent,
  countedPlatform,
  countedType,
  countedVersion,
  dayOf,
  daysBefore,
  dayStart,
  emptyDay,
  installsOf,
  installStatistic,
  OFFICIAL_MARKETPLACE,
  STATISTICS_DAYS_MAX,
  STATISTICS_ENDPOINT,
  STATISTICS_HOLD_MS,
  STATISTICS_INSTALLS_PATH,
  STATISTICS_LOG_MAX,
  STATISTICS_OTHER,
  STATISTICS_TEMPLATES_PATH,
  STATISTICS_USAGE_PATH,
  statisticsEnvironment,
  usageStatistic,
  usageStatistics,
  type DayCounts,
  type OpenArtifactsSettings,
  type SentStatistic,
  type StatisticsGate,
  type StatisticsNoticePlace,
  type StatisticsView,
} from '@openartifactsai/protocol';
import { sameSourceOnly } from './embedding-host.ts';
import { withFileLock } from './file-lock.ts';
import { files, readJson, writeJson } from './paths.ts';

/** How long a request may take. */
const REQUEST_MS = 5_000;
/** How long the marketplace's entries wait for the install counts before they go without the newest ones. */
export const COUNTS_WAIT_MS = 1_500;
/** The install counts are asked for at most this often. */
export const COUNTS_EVERY_MS = 60 * 60_000;
/** The largest answer read. */
const ANSWER_MAX = 2_000_000;
/** How much of a write's answer the record keeps. */
const ANSWER_KEPT = 500;
/** A sender that said nothing for this long is gone. */
const SENDER_GONE_MS = 60_000;
/** How long a change of the files waits for another process's (they take milliseconds). */
const FILES_WAIT_MS = 2_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** `state.json`. */
interface State {
  /** When and where the person was first told; null: not yet. */
  notice: { at: string; where: StatisticsNoticePlace } | null;
  /** The last day the service counted a report of this computer for: what the next one's `first` comes from. */
  last: string | null;
  /** The process that sends reports now, and when it last said so. */
  sending: { by: string; at: number } | null;
}

/** `<home>/marketplaces/open-artifacts/installs.json`: the templates' install counts, as last read. */
interface KeptCounts {
  /** When they were last asked for, whether an answer came or not. */
  askedAt: number;
  /** The service they were read from. */
  endpoint: string;
  /** By template; null: no answer yet. */
  installs: Record<string, number> | null;
}

/** An artifact just made, as the count needs it. */
export interface CreatedArtifact {
  /** Its type's id, and whether that type is the built-in one. */
  type: string;
  builtin: boolean;
  /** The agent app that made it; null: the person, from the home page. */
  agent: string | null;
  /** Its template's slug in the official marketplace; null: a template from anywhere else; undefined: none. */
  template?: string | null;
}

export interface StatisticsOptions {
  /** The settings in effect, read from the file each time: a change written there by hand counts at once. */
  settings: () => Pick<OpenArtifactsSettings, 'statistics'>;
  /** The runtime's version. */
  version: string;
  log: (line: string) => void;
  /** The install counts shown on the templates' cards changed. */
  changed?: () => void;
  env?: () => Readonly<Record<string, string | undefined>>;
  now?: () => number;
  random?: () => number;
  fetcher?: typeof fetch;
}

/** Where the statistics go: the official service, or the one a test names. */
export const statisticsEndpoint = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  (env.OPEN_ARTIFACTS_STATISTICS_ENDPOINT || STATISTICS_ENDPOINT).trim().replace(/\/+$/, '');

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const messageOf = (error: unknown): string => {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const text = String((error as Error | null)?.message ?? error);
  return cause ? `${text} (${String(cause.code ?? cause.message ?? '')})` : text;
};

/** The file the install counts are kept in, beside what was read of the official marketplace (it goes with that). */
export const installCountsFile = (): string => join(files.marketplaces(), OFFICIAL_MARKETPLACE.name, 'installs.json');

export class Statistics {
  private readonly o: StatisticsOptions;
  /** This process among those that may send for one home. */
  private readonly me = `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
  /** The day already marked as used, so that it is written once. */
  private usedOn: string | null = null;
  private counts: KeptCounts | null = null;
  private asking: Promise<void> | null = null;
  /** Entries went out without the counts being asked for: say so once they are here. */
  private late = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextAt = 0;
  private closed = false;

  constructor(o: StatisticsOptions) {
    this.o = o;
  }

  private env(): Readonly<Record<string, string | undefined>> {
    return this.o.env?.() ?? process.env;
  }
  private now(): number {
    return this.o.now?.() ?? Date.now();
  }
  private today(): string {
    return dayOf(this.now());
  }
  private get endpoint(): string {
    return statisticsEndpoint(this.env());
  }

  // ---- the gate ---------------------------------------------------------------------------------------------------

  /** Whether anything may be counted, sent or asked for now, and why not. The environment wins over the setting. */
  sending(): StatisticsGate {
    const environment = statisticsEnvironment(this.env());
    if (environment) return { on: false, reason: environment };
    if (this.turnedOff()) return { on: false, reason: 'setting' };
    return this.state().notice ? { on: true, reason: 'on' } : { on: false, reason: 'notice' };
  }

  /** The person turned it off; or the settings file is there and cannot be read, and may say so. */
  private turnedOff(): boolean {
    if (this.o.settings().statistics === false) return true;
    return existsSync(files.settings()) && readJson<unknown>(files.settings(), null) === null;
  }

  // ---- the files --------------------------------------------------------------------------------------------------

  private locked<T>(run: () => T): T {
    return withFileLock(files.statisticsState(), run, FILES_WAIT_MS);
  }

  private state(): State {
    const raw = readJson<Partial<State> | null>(files.statisticsState(), null);
    const notice = isObject(raw?.notice) && typeof raw.notice.at === 'string' && Number.isFinite(Date.parse(raw.notice.at)) ? raw.notice : null;
    const sending = isObject(raw?.sending) && typeof raw.sending.by === 'string' && typeof raw.sending.at === 'number' ? raw.sending : null;
    return { notice, last: typeof raw?.last === 'string' && Number.isFinite(dayStart(raw.last)) ? raw.last : null, sending };
  }

  private setState(patch: Partial<State>): void {
    writeJson(files.statisticsState(), { ...this.state(), ...patch }, 0o600);
  }

  /** The counts not sent yet: only days, and only counts, whatever the file says. */
  private days(): Record<string, DayCounts> {
    const raw = readJson<unknown>(files.statisticsDays(), null);
    const out: Record<string, DayCounts> = {};
    if (!isObject(raw)) return out;
    const counts = (value: unknown): Record<string, number> => Object.fromEntries(Object.entries(isObject(value) ? value : {}).map(([name, n]) => [name, clampCount(n)] as const).filter(([, n]) => n > 0));
    for (const [day, value] of Object.entries(raw)) {
      if (!Number.isFinite(dayStart(day)) || !isObject(value)) continue;
      const created = isObject(value.created) ? value.created : {};
      out[day] = {
        version: typeof value.version === 'string' ? value.version : countedVersion(this.o.version),
        platform: typeof value.platform === 'string' ? value.platform : countedPlatform(process.platform, process.arch),
        created: { type: counts(created.type), agent: counts(created.agent), template: counts(created.template) },
        comments: clampCount(value.comments),
      };
    }
    return out;
  }

  private setDays(days: Record<string, DayCounts>): void {
    if (Object.keys(days).length) writeJson(files.statisticsDays(), days, 0o600);
    else rmSync(files.statisticsDays(), { force: true });
  }

  /** The requests sent, the oldest first. */
  private sent(): SentStatistic[] {
    const raw = readJson<unknown>(files.statisticsSent(), null);
    return (Array.isArray(raw) ? raw : []).filter((e): e is SentStatistic => isObject(e) && typeof e.at === 'string' && typeof e.url === 'string' && typeof e.body === 'string');
  }

  private setSent(sent: SentStatistic[]): void {
    writeJson(files.statisticsSent(), sent.slice(-STATISTICS_LOG_MAX), 0o600);
  }

  // ---- the person's choices -----------------------------------------------------------------------------------------

  /** What `GET statistics` answers. */
  view(): StatisticsView {
    const gate = this.sending();
    this.tidy(gate);
    const { notice, last } = this.state();
    return {
      ...gate,
      setting: this.turnedOff() ? false : (this.o.settings().statistics ?? null),
      installs: gate.on || gate.reason === 'notice',
      notice,
      startsAt: notice ? new Date(Date.parse(notice.at) + STATISTICS_HOLD_MS).toISOString() : null,
      endpoint: this.endpoint,
      pending: gate.on ? usageStatistics(this.days(), last) : [],
      sent: this.sent().reverse(),
    };
  }

  /**
   * The person is told now, at `where`: from here on this computer counts, and a day later it may send. Only the first
   * time is kept. Not while statistics are off: there is nothing to tell then.
   */
  told(where: StatisticsNoticePlace): void {
    if (this.sending().reason !== 'notice') return;
    this.locked(() => {
      if (!this.state().notice) this.setState({ notice: { at: new Date(this.now()).toISOString(), where } });
    });
    this.o.log(`statistics: the person was told (${where}); counting starts now, and the first report goes a day later at the earliest`);
    this.used();
    // The templates' counts were not asked for before this (a command line has no cards to show them on).
    if (this.o.changed) void this.installs().then((installs) => installs && this.o.changed?.(), () => undefined);
  }

  /**
   * The setting was written. Off: what was not sent is deleted, at once. On, by the person themselves at `where` (not an
   * agent they gave full access): choosing it is being told.
   */
  settingChanged(where: StatisticsNoticePlace | null): void {
    if (this.turnedOff()) this.forget();
    else if (where) this.told(where);
    this.o.changed?.();
  }

  /** Deletes what was counted and not sent, and the install counts kept for display. What was sent stays readable. */
  private forget(): void {
    this.usedOn = null;
    this.counts = null;
    this.late = false;
    rmSync(installCountsFile(), { force: true });
    if (existsSync(files.statisticsDays())) this.locked(() => rmSync(files.statisticsDays(), { force: true }));
  }

  /** Empties the record of what was sent. */
  clear(): void {
    this.locked(() => rmSync(files.statisticsSent(), { force: true }));
  }

  // ---- counting ---------------------------------------------------------------------------------------------------

  /** Open Artifacts was used today: a person or an agent did something with an artifact, or a person opened the home page. */
  used(): void {
    if (this.usedOn !== this.today()) this.count(() => undefined);
  }

  /** An artifact was made. A name that is not in the lists is `other` from here on: it is never written down. */
  created(made: CreatedArtifact): void {
    this.count(({ created }) => {
      const add = (group: Record<string, number>, name: string): void => void (group[name] = clampCount((group[name] ?? 0) + 1));
      add(created.type, made.builtin ? countedType(made.type) : STATISTICS_OTHER);
      add(created.agent, countedAgent(made.agent));
      if (made.template !== undefined) add(created.template, made.template ?? STATISTICS_OTHER);
    });
  }

  /** The person sent a comment to an agent. */
  commented(): void {
    this.count((day) => void (day.comments = clampCount(day.comments + 1)));
  }

  /** Changes today's counts, when they are kept at all. Never throws: a count is not worth an error. */
  private count(change: (day: DayCounts) => void): void {
    try {
      const gate = this.sending();
      if (!gate.on) return this.tidy(gate);
      const today = this.today();
      this.locked(() => {
        const days = this.days();
        const day = (days[today] ??= emptyDay('', ''));
        day.version = countedVersion(this.o.version);
        day.platform = countedPlatform(process.platform, process.arch);
        change(day);
        this.setDays(days);
      });
      this.usedOn = today;
    } catch (error) {
      this.o.log(`statistics: not counted (${messageOf(error)})`);
    }
  }

  /**
   * Deletes what was waiting once the person said no without the switch: in settings.json by hand, or in the environment
   * the daemon was started with (CI and redirected addresses are no answer of theirs).
   */
  private tidy(gate: StatisticsGate): void {
    if (gate.reason !== 'setting' && gate.reason !== 'do_not_track' && gate.reason !== 'environment') return;
    if (existsSync(files.statisticsDays()) || existsSync(installCountsFile())) this.forget();
  }

  // ---- installs of official templates --------------------------------------------------------------------------------

  /**
   * An official template was installed (not updated, not over an installed copy: the caller knows). `said`: the person
   * was shown, before they confirmed, that this adds one to its public count (true), or whoever asked does not want it
   * counted (false). Without either, it counts once the person was told of the statistics as a whole.
   */
  installed(template: string, version: string, said: boolean | undefined): void {
    const gate = this.sending();
    if (said === false || !(gate.on || (gate.reason === 'notice' && said === true))) return;
    void this.post(STATISTICS_INSTALLS_PATH, installStatistic(template, version)).then(
      (answer) => {
        const kept = answer.counted && this.sending().on ? this.keptCounts() : null;
        if (!kept?.installs) return;
        // The number on its card goes up now, not at the next reading.
        this.counts = { ...kept, installs: { ...kept.installs, [template]: (kept.installs[template] ?? 0) + 1 } };
        writeJson(installCountsFile(), this.counts);
        this.o.changed?.();
      },
      (error: unknown) => this.o.log(`statistics: the install of ${template} was not sent (${messageOf(error)})`),
    );
  }

  /** The templates' install counts as last read, without asking; null: none, or statistics are off. */
  kept(): Record<string, number> | null {
    if (!this.sending().on) return null;
    return this.keptCounts()?.installs ?? null;
  }

  private keptCounts(): KeptCounts | null {
    if (!this.counts) {
      const raw = readJson<Partial<KeptCounts> | null>(installCountsFile(), null);
      if (isObject(raw) && typeof raw.askedAt === 'number' && typeof raw.endpoint === 'string') {
        const installs = isObject(raw.installs) ? Object.fromEntries(Object.entries(raw.installs).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isSafeInteger(e[1]) && e[1] >= 0)) : null;
        this.counts = { askedAt: raw.askedAt, endpoint: raw.endpoint, installs };
      }
    }
    return this.counts?.endpoint === this.endpoint ? this.counts : null;
  }

  /**
   * The templates' install counts for their cards: asked for when the last asking is an hour old, and waited for
   * {@link COUNTS_WAIT_MS} at most. An answer that comes later is announced (`changed`). Null: none, or statistics are off,
   * or the app that carries Open Artifacts keeps marketplaces to their own source (the counts are the website's).
   */
  async installs(): Promise<Record<string, number> | null> {
    if (!this.sending().on || sameSourceOnly()) return null;
    const kept = this.keptCounts();
    const age = kept ? this.now() - kept.askedAt : Infinity;
    if (!this.asking && !(age >= 0 && age < COUNTS_EVERY_MS)) this.asking = this.ask(kept?.installs ?? null).finally(() => (this.asking = null));
    if (this.asking) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const slow = await Promise.race([this.asking.then(() => false), new Promise<boolean>((done) => (timer = setTimeout(done, COUNTS_WAIT_MS, true)))]);
      clearTimeout(timer);
      if (slow) this.late = true;
    }
    return this.kept();
  }

  /** `GET /api/v1/stats/templates`: nothing of this computer's goes with it. */
  private async ask(before: Record<string, number> | null): Promise<void> {
    const endpoint = this.endpoint;
    const askedAt = this.now();
    this.counts = { askedAt, endpoint, installs: before };
    let installs: Record<string, number> | null = null;
    try {
      const response = await this.fetch(`${endpoint}${STATISTICS_TEMPLATES_PATH}`, { method: 'GET' });
      const text = await response.text();
      if (!response.ok || text.length > ANSWER_MAX) throw new Error(`HTTP ${response.status}`);
      installs = installsOf(JSON.parse(text));
      if (!installs) throw new Error('not the counts');
    } catch (error) {
      this.o.log(`statistics: the install counts were not read (${messageOf(error)})`);
    }
    // Turned off meanwhile: nothing is kept.
    if (this.closed || !this.sending().on) return;
    this.counts = { askedAt, endpoint, installs: installs ?? before };
    try {
      writeJson(installCountsFile(), this.counts);
    } catch (error) {
      this.o.log(`statistics: the install counts were not kept (${messageOf(error)})`);
    }
    if (this.late && installs && JSON.stringify(installs) !== JSON.stringify(before)) this.o.changed?.();
    this.late = false;
  }

  // ---- sending ----------------------------------------------------------------------------------------------------

  /** One request: no cookie, no account, no redirect followed, {@link REQUEST_MS} at most. */
  private fetch(url: string, init: RequestInit): Promise<Response> {
    return (this.o.fetcher ?? fetch)(url, {
      ...init,
      headers: { accept: 'application/json', 'user-agent': 'open-artifacts', ...(init.headers ?? {}) },
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_MS),
    });
  }

  /**
   * Sends one body and writes both down: the request before it goes, its answer after. `answered` is false when none
   * came (only then may the same report go again); `counted`: the service added it.
   */
  private async post(path: string, value: unknown): Promise<{ answered: boolean; counted: boolean }> {
    const entry: SentStatistic = { at: new Date(this.now()).toISOString(), url: `${this.endpoint}${path}`, body: JSON.stringify(value), status: null, answer: '' };
    const same = (e: SentStatistic): boolean => e.url === entry.url && e.body === entry.body;
    this.locked(() => {
      const sent = this.sent();
      // Tried before without an answer: one line for both.
      const again = path === STATISTICS_USAGE_PATH ? sent.filter((e) => !(e.status === null && same(e))) : sent;
      this.setSent([...again, entry]);
    });
    let status: number | null = null;
    let answer: string;
    try {
      const response = await this.fetch(entry.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: entry.body });
      status = response.status;
      answer = (await response.text().catch(() => '')).slice(0, ANSWER_KEPT);
    } catch (error) {
      answer = messageOf(error).slice(0, ANSWER_KEPT);
    }
    this.locked(() => {
      const sent = this.sent();
      const at = sent.findLastIndex((e) => e.at === entry.at && e.status === null && same(e));
      // The person emptied the record meanwhile: it stays empty.
      if (at < 0) return;
      sent[at] = { ...entry, status, answer };
      this.setSent(sent);
    });
    let counted = false;
    if (status !== null && status >= 200 && status < 300) {
      try {
        counted = (JSON.parse(answer) as { counted?: unknown } | null)?.counted === true;
      } catch {
        /* not the service's answer: nothing was counted that we know of */
      }
    } else this.o.log(`statistics: ${path} ${status === null ? `had no answer (${answer})` : `was refused (HTTP ${status})`}`);
    return { answered: status !== null, counted };
  }

  /** Takes the next finished day to send out of the counts, and drops the ones that can no longer go. */
  private takeDay(): { day: string; counted: DayCounts; last: string | null } | null {
    return this.locked(() => {
      const days = this.days();
      const today = this.today();
      const { last } = this.state();
      let dropped = 0;
      for (const day of Object.keys(days)) {
        const age = daysBefore(day, today);
        // Too old for the service; or a day a report went for already, or far ahead of today (the clock was changed).
        if (age > STATISTICS_DAYS_MAX || age < -1 || (last !== null && day <= last)) {
          delete days[day];
          dropped += 1;
        }
      }
      const day = Object.keys(days).filter((d) => d < today).sort()[0];
      const counted = day === undefined ? undefined : days[day];
      if (day !== undefined) delete days[day];
      if (dropped || day !== undefined) this.setDays(days);
      return day !== undefined && counted ? { day, counted, last } : null;
    });
  }

  /** Whether this process may send for this home now: one does at a time, and says so before each request. */
  private claim(): boolean {
    return this.locked(() => {
      const { sending } = this.state();
      const now = this.now();
      if (sending && sending.by !== this.me && now - sending.at >= 0 && now - sending.at < SENDER_GONE_MS) return false;
      this.setState({ sending: { by: this.me, at: now } });
      return true;
    });
  }

  /**
   * Sends every finished day not sent yet, the oldest first. `wait`: when to look again (ms), for a report that had no
   * answer, a day still held back, or another process sending; null: nothing is left to do today.
   */
  async send(): Promise<{ wait: number | null }> {
    const gate = this.sending();
    if (!gate.on) {
      this.tidy(gate);
      return { wait: null };
    }
    const held = Date.parse(this.state().notice?.at ?? '') + STATISTICS_HOLD_MS - this.now();
    if (held > 0) return { wait: held };
    if (!this.claim()) return { wait: 5 * MINUTE };
    try {
      for (;;) {
        // Asked again before each one: the person may have turned it off meanwhile.
        if (this.closed || !this.sending().on || !this.claim()) return { wait: null };
        const next = this.takeDay();
        if (!next) return { wait: null };
        const { answered, counted } = await this.post(STATISTICS_USAGE_PATH, usageStatistic(next.day, next.counted, next.last));
        if (counted) this.locked(() => this.setState({ last: next.day }));
        // Refused: it is not sent again. No answer at all: kept for later, unless it was turned off meanwhile.
        if (answered) continue;
        if (this.sending().on) {
          this.locked(() => {
            const days = this.days();
            days[next.day] ??= next.counted;
            this.setDays(days);
          });
        }
        return { wait: HOUR };
      }
    } finally {
      this.locked(() => {
        if (this.state().sending?.by === this.me) this.setState({ sending: null });
      });
    }
  }

  // ---- when -------------------------------------------------------------------------------------------------------

  /** Some minutes, never the same: computers that start or pass midnight together do not all send together. */
  private some(from: number, to: number): number {
    // Tests against a server of their own do not wait.
    const env = this.env();
    const delay = env.OPEN_ARTIFACTS_STATISTICS_ENDPOINT ? Number(env.OPEN_ARTIFACTS_STATISTICS_DELAY_MS || NaN) : NaN;
    if (Number.isFinite(delay)) return delay;
    return Math.round((from + (this.o.random ?? Math.random)() * (to - from)) * MINUTE);
  }

  /** Looks for a finished day some minutes from now, then after every midnight UTC. */
  start(): void {
    this.plan(this.some(2, 12));
  }

  private plan(ms: number): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    this.nextAt = this.now() + ms;
    // In short steps: a computer that slept through midnight does not wait another day.
    this.timer = setTimeout(() => void this.look(), Math.max(0, Math.min(ms, 15 * MINUTE)));
    this.timer.unref?.();
  }

  private async look(): Promise<void> {
    const left = this.nextAt - this.now();
    // Not yet; or the clock was set back by more than a day, and "not yet" would take that long.
    if (left > 0 && left <= DAY + HOUR) {
      try {
        this.tidy(this.sending());
      } catch {
        /* the next look tries again */
      }
      return this.plan(left);
    }
    let wait: number | null = null;
    try {
      ({ wait } = await this.send());
    } catch (error) {
      this.o.log(`statistics: nothing was sent (${messageOf(error)})`);
      wait = HOUR;
    }
    const midnight = dayStart(this.today()) + DAY - this.now();
    this.plan(wait === null ? midnight + this.some(1, 31) : Math.min(wait, DAY) + this.some(1, 31));
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
