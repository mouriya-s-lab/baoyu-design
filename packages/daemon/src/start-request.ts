/**
 * An artifact started from its type's start form on the home page (`artifacts.create`'s `start`): its first request
 * to the agent, and the files the person added on the form.
 *
 * The request takes the way a request sent from the artifact's page takes while no session owns it: it waits in the
 * unowned inbox (`wake.ts`), its id in the request ledger, until a session takes the artifact. So each way an agent
 * comes to the artifact gets it, with nothing new to learn:
 *
 * - the person starts a new session in a connected app from the artifact's page (`artifacts.start`): the request is
 *   taken out of the inbox and becomes the session's first words, before how to take the artifact over;
 * - the person hands the artifact to a session online (`artifacts.assign`), or an agent adopts it (the prompt copied
 *   from its page, a host's new session): the inbox hands the request over with the artifact (`WakeRouter.handOff`).
 *
 * Its text is the prompt the form showed (`start.request`), the same one the person could copy to an agent from there.
 * What only holds for an artifact made already is the daemon's own note beside it ({@link StartedRequest.note}).
 *
 * While it waits, the artifact's page shows it (`ShellBoot.startRequest`) with those ways. The files go into the
 * artifact's `sources/` (`start-files.ts` of the protocol), whatever its base type: every base keeps files beside its
 * own, and the agent reads them there.
 */

import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import {
  artifactUrl,
  OpenArtifactsError,
  START_FILE_LIMITS,
  START_FILES_DIR,
  START_REQUEST_PREFIX,
  TAKE_OVER_OTHER_HOME,
  startFileName,
  startFileNames,
  startFilePath,
  wakeMessage,
  type ArtifactRecord,
  type InboxMessage,
  type StartFileResult,
  type WakeRequestItem,
} from '@openartifactsai/protocol';
import type { Inbox } from './inbox.ts';
import { oursOnly, productName } from './person-step.ts';
import { UNOWNED_KEY } from './wake.ts';

/** A start form's first request: `text`, the person's prompt, and `note`, what the daemon adds for the agent. */
export interface StartedRequest {
  text: string;
  note: string | null;
}

/** The id a start request has (`start_<hex>`): how the inbox and the ledger tell it from a request sent from a page. */
export { START_REQUEST_PREFIX };

/** Its label, as a request's: what an app that shows requests calls it. */
export const START_REQUEST_LABEL = 'Start form';

/**
 * The names of the files a start adds (`start.files`), as they are kept in `sources/` (`startFileNames`): refused
 * (`invalid_argument`) when it is not a list of names, or lists more than {@link START_FILE_LIMITS.files}.
 */
export function startFilesOf(start: unknown): string[] {
  const raw = start && typeof start === 'object' && !Array.isArray(start) ? (start as { files?: unknown }).files : undefined;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((name) => typeof name === 'string')) throw new OpenArtifactsError('invalid_argument', 'start.files is the list of the names of the files added on the start form.', { fix: 'Send each file\'s name as a string, then its bytes to artifacts.source.' });
  if (raw.length > START_FILE_LIMITS.files) {
    throw new OpenArtifactsError('invalid_argument', `A start form takes at most ${START_FILE_LIMITS.files} files.`, { fix: 'Add fewer files, or put the rest in the artifact\'s sources/ folder later.' });
  }
  return startFileNames(raw);
}

/**
 * The inbox message of a start request: the request's own text, with its addresses kept (a page's requests have theirs
 * replaced, as a page's words are not the person's; the start form is the person's own, on this daemon's page, and an
 * article's address is the task), then where the artifact is. Its `source` is a request's (`wakeMessage`), so the
 * ledger follows it by its id and an app shows it as one.
 */
export function startRequestMessage(record: Pick<ArtifactRecord, 'id' | 'title' | 'root'>, { text, note }: StartedRequest, viewUrl: string, at = new Date()): InboxMessage {
  const request: WakeRequestItem = { id: `${START_REQUEST_PREFIX}${randomBytes(6).toString('hex')}`, label: START_REQUEST_LABEL, text, sentAt: at.toISOString() };
  const { source } = wakeMessage(record, [], [request], { viewUrl });
  if (note) source.requests[0]!.note = note;
  const url = artifactUrl(record.id);
  const message = [
    `The first request for the artifact ${url} ("${record.title}"), which the person made on its type's start form${oursOnly(' on the Open Artifacts home page') ?? ` in ${productName()}`}:`,
    '',
    text,
    '',
    '---',
    ...(note ? [note] : []),
    `Artifact root: ${record.root}. View it: ${viewUrl}.`,
  ].join('\n');
  return { kind: 'wake', artifact: url, artifactId: record.id, text: message, source, at: at.toISOString() };
}

/** Puts the start request of an artifact no session owns in the unowned inbox (the ledger hears it waits). Its id. */
export function stageStartRequest(inbox: Pick<Inbox, 'append'>, record: Pick<ArtifactRecord, 'id' | 'title' | 'root'>, request: StartedRequest, viewUrl: string): string {
  const message = startRequestMessage(record, request, viewUrl);
  inbox.append(UNOWNED_KEY, message);
  return message.source!.requests[0]!.id;
}

const isStart = (id: string) => (message: InboxMessage): boolean =>
  message.artifactId === id && !!message.source?.requests?.some((r) => typeof r.id === 'string' && r.id.startsWith(START_REQUEST_PREFIX));

/** The start request of artifact `id` that waits for a session (in the unowned inbox), with its text and note; null when none. */
export function waitingStartRequest(inbox: Pick<Inbox, 'peek'>, id: string): (StartedRequest & { message: InboxMessage }) | null {
  const message = inbox.peek(UNOWNED_KEY).find(isStart(id));
  const request = message?.source?.requests?.find((r) => r.id.startsWith(START_REQUEST_PREFIX));
  return message && typeof request?.text === 'string' && request.text ? { message, text: request.text, note: typeof request.note === 'string' && request.note ? request.note : null } : null;
}

/** Takes `message` (a start request) out of the unowned inbox, telling nobody: the caller says where it went. */
export function takeStartRequest(inbox: Pick<Inbox, 'takeWhere'>, message: InboxMessage): boolean {
  const id = message.source?.requests?.[0]?.id;
  return inbox.takeWhere(UNOWNED_KEY, (m) => m.artifactId === message.artifactId && m.source?.requests?.[0]?.id === id).length > 0;
}

/**
 * The prompt that hands an artifact with a start request waiting to an agent (copied from its page, a host's new
 * session, `artifacts.create`'s answer): adopting it hands the agent the request, so the request is not in it twice.
 * Without the title, which the starter's page may change as it opens (a page's `<title>`): the page's copy of the
 * prompt stays the one `artifacts.ask` knows as the page's own.
 */
export function startedTakeOverPrompt(record: Pick<ArtifactRecord, 'id' | 'root'>, typeTitle: string): string {
  const url = artifactUrl(record.id);
  return `Take over artifact ${url} (${typeTitle}, folder ${record.root}): call Artifact {action: "adopt", url: "${url}"}. It gives you the type's instructions and the person's first request, which they made on its start form; build the artifact as that request says (if no request comes with it, ask the person in one short question what it should be). ${TAKE_OVER_OTHER_HOME}`;
}

/** `path` once links are followed is `root` or under it. */
function within(root: string, path: string): boolean {
  const real = realpathSync(root);
  const at = realpathSync(path);
  return at === real || at.startsWith(real + sep);
}

/**
 * Writes a file the person added on the start form into the artifact folder `root`, as `sources/<name>` (`name`
 * cleaned by `startFileName`). A file already there is replaced; anything else of that name (a folder, a link) is
 * refused, and so is a `sources` that leads out of the folder. At most {@link START_FILE_LIMITS.bytes}.
 */
export function saveStartFile(root: string, name: unknown, bytes: Uint8Array): StartFileResult {
  if (bytes.byteLength > START_FILE_LIMITS.bytes) throw new OpenArtifactsError('too_large', `A file is at most ${START_FILE_LIMITS.bytes / 1024 / 1024} MB.`, { status: 413, fix: 'Add a smaller file, or copy it into the artifact\'s sources/ folder yourself.' });
  const kept = startFileName(name);
  const folder = join(root, START_FILES_DIR);
  mkdirSync(folder, { recursive: true });
  if (!within(root, folder)) throw new OpenArtifactsError('bad_path', `${START_FILES_DIR}/ leaves the artifact folder.`, { fix: `Make ${START_FILES_DIR}/ a folder inside the artifact's folder, not a link out of it.` });
  const target = join(folder, kept);
  let existing: ReturnType<typeof lstatSync> | null = null;
  try {
    existing = lstatSync(target);
  } catch {
    existing = null;
  }
  if (existing && !existing.isFile()) throw new OpenArtifactsError('conflict', `${startFilePath(kept)} is there already and is not a file.`, { status: 409, fix: 'Rename or remove it, or add the file under another name.' });
  if (existing) rmSync(target, { force: true });
  writeFileSync(target, bytes, { flag: 'wx' });
  return { path: startFilePath(kept), size: bytes.byteLength };
}
