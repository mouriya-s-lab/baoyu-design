/**
 * `send-tokens.json`: the sign-ins of the send targets that have one, by the target's name. Mode 0600, apart from
 * `send.json` since the daemon rewrites it. A refresh token may work only once (Feishu's does): a target is refreshed by
 * one call at a time, whatever asks, and the new tokens are on disk before anything uses them.
 */

import { files, readJson, writeJson } from '../paths.ts';
import { personStep } from '../person-step.ts';
import { SendFailure, type SendTokens } from './provider.ts';

/** A token this close to its end is renewed first, ms. */
const EARLY_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const optionalNumber = (value: unknown): boolean => value === undefined || typeof value === 'number';
const optionalText = (value: unknown): boolean => value === undefined || typeof value === 'string';
const isTokens = (value: unknown): value is SendTokens =>
  isRecord(value) && typeof value.accessToken === 'string' && typeof value.expiresAt === 'number' && optionalText(value.refreshToken) && optionalNumber(value.refreshExpiresAt) && optionalText(value.account);

export const signInNeeded = (label: string, again = false): SendFailure =>
  new SendFailure('needs_sign_in', again ? `The sign-in of ${label} has ended.` : `${label} is not signed in.`, {
    fix: personStep('settings', `sign in${again ? ' again' : ''} on this computer`, `The person signs in${again ? ' again' : ''} on this computer: Settings → Send targets on the home page, or open-artifacts send targets signin <name>.`),
  });

export interface SendTokenStoreOptions {
  file?: string;
  now?: () => number;
  /** Told every token as soon as it is known, so that none is ever said. */
  secret?: (token: string) => void;
}

/** What a caller asks {@link SendTokenStore.token} with. */
export interface TokenRequest {
  label: string;
  /** The token the service just refused: another one is wanted. */
  refused?: string;
  /** Asks the service for new tokens. It has a time limit of its own, and no cancel: its answer must not be lost. */
  refresh(tokens: SendTokens): Promise<SendTokens>;
}

export class SendTokenStore {
  readonly #file: () => string;
  readonly #now: () => number;
  readonly #secret: (token: string) => void;
  /** The refresh under way, by target. */
  readonly #refreshing = new Map<string, Promise<SendTokens>>();
  /** Tokens a full or read-only disk did not take: written before they are used, with the next call. */
  readonly #unsaved = new Map<string, SendTokens>();

  constructor(options: SendTokenStoreOptions = {}) {
    this.#file = () => options.file ?? files.sendTokens();
    this.#now = options.now ?? Date.now;
    this.#secret = options.secret ?? (() => undefined);
    for (const tokens of Object.values(this.#read())) this.#learn(tokens);
  }

  #learn(tokens: SendTokens): void {
    this.#secret(tokens.accessToken);
    if (tokens.refreshToken) this.#secret(tokens.refreshToken);
  }

  #read(): Record<string, SendTokens> {
    const read = readJson<unknown>(this.#file(), null);
    const targets = isRecord(read) && isRecord(read.targets) ? read.targets : {};
    return Object.fromEntries(Object.entries(targets).filter((entry): entry is [string, SendTokens] => isTokens(entry[1])));
  }

  #write(name: string, tokens: SendTokens | null): void {
    const rest = Object.entries(this.#read()).filter(([other]) => other !== name);
    writeJson(this.#file(), { targets: Object.fromEntries(tokens ? [...rest, [name, tokens]] : rest) }, 0o600);
  }

  get(name: string): SendTokens | undefined {
    return this.#unsaved.get(name) ?? new Map(Object.entries(this.#read())).get(name);
  }

  /** The tokens of a new sign-in. */
  set(name: string, tokens: SendTokens): void {
    this.#learn(tokens);
    this.#unsaved.delete(name);
    this.#write(name, tokens);
  }

  /** Forgets a target's sign-in; the tokens it had, for telling the service. */
  drop(name: string): SendTokens | undefined {
    const had = this.get(name);
    this.#unsaved.delete(name);
    if (had) this.#write(name, null);
    return had;
  }

  state(name: string): { state: 'out' | 'in' | 'expired'; account?: string } {
    const tokens = this.get(name);
    if (!tokens) return { state: 'out' };
    return { state: this.#fresh(tokens) || this.#renewable(tokens) ? 'in' : 'expired', ...(tokens.account ? { account: tokens.account } : {}) };
  }

  #fresh(tokens: SendTokens): boolean {
    return tokens.expiresAt - EARLY_MS > this.#now();
  }

  #renewable(tokens: SendTokens): boolean {
    return !!tokens.refreshToken && (tokens.refreshExpiresAt === undefined || tokens.refreshExpiresAt > this.#now());
  }

  /** A token of the target that is good now, and not the one the service just refused. */
  async token(name: string, request: TokenRequest): Promise<string> {
    // Twice at most: the sign-in may be another one by the time a refresh answers.
    for (let round = 0; round < 3; round++) {
      const tokens = this.get(name);
      if (!tokens) throw signInNeeded(request.label);
      if (this.#fresh(tokens) && tokens.accessToken !== request.refused && !this.#unsaved.has(name)) return tokens.accessToken;
      const running = this.#refreshing.get(name) ?? this.#start(name, tokens, request);
      const renewed = await running;
      // Dropped, or signed in anew, while it was asked for: what it answered is of no use.
      if (this.get(name)?.accessToken === renewed.accessToken) return renewed.accessToken;
    }
    throw signInNeeded(request.label, true);
  }

  #start(name: string, tokens: SendTokens, request: TokenRequest): Promise<SendTokens> {
    const running = this.#refresh(name, tokens, request).finally(() => this.#refreshing.delete(name));
    this.#refreshing.set(name, running);
    return running;
  }

  async #refresh(name: string, tokens: SendTokens, request: TokenRequest): Promise<SendTokens> {
    let renewed = this.#unsaved.get(name);
    if (!renewed || renewed.accessToken === request.refused || !this.#fresh(renewed)) {
      if (!this.#renewable(tokens)) throw signInNeeded(request.label, true);
      try {
        const answer = await request.refresh(tokens);
        // A service that keeps the refresh token (Google) answers none, and rarely says whose it is again.
        renewed = {
          ...answer,
          ...(answer.refreshToken ? {} : { refreshToken: tokens.refreshToken!, ...(tokens.refreshExpiresAt !== undefined ? { refreshExpiresAt: tokens.refreshExpiresAt } : {}) }),
          ...(answer.account ?? tokens.account ? { account: answer.account ?? tokens.account! } : {}),
        };
      } catch (error) {
        // Refused for good: the sign-in shows as ended, with whose it was. Anything else may pass.
        if (error instanceof SendFailure && error.code === 'needs_sign_in' && this.get(name)?.accessToken === tokens.accessToken) {
          this.#write(name, { accessToken: tokens.accessToken, expiresAt: 0, ...(tokens.account ? { account: tokens.account } : {}) });
        }
        throw error;
      }
      this.#learn(renewed);
    }
    if (this.get(name)?.accessToken !== tokens.accessToken) return renewed;
    // On disk first: a refresh token that works once is lost with the process otherwise.
    this.#unsaved.set(name, renewed);
    this.#write(name, renewed);
    this.#unsaved.delete(name);
    return renewed;
  }
}
