/**
 * `open-artifacts media …`: the sources that make speech, transcripts, pictures, music, sound effects and video for artifacts (`models.json`'s
 * `media`), from the command line, the same as Settings → Models on the home page.
 *
 *   media [list] [--json]                                   who answers each kind, the sources, the providers package
 *   media add <name> --provider <p> [--kinds speech,image] [--key-env NAME | --key-stdin] [--base-url URL]
 *             [--model M] [--voice V] [--label L] [--default]
 *   media add <name> --kinds speech[,…] [--key-env NAME | --key-stdin] [--label L] [--default] -- <program> [args…]
 *                                                           a source that runs your own program (docs/integrating/media.md)
 *   media add <name> --server <connector> --tool <tool> [--kinds speech[,…]] [--preset P | --map-file F] [--label L] [--default]
 *                                                           a source that calls one tool of a connector (or host:<name>)
 *   media tools [<connector>] [--json]                      the connectors' tools a source can bind, and the shipped mappings
 *   media use <kind> <name>|harness:<app>|none              the source of a kind (an agent app's adapter included)
 *   media prefer <kind> app|source                          who makes a kind first: the agent app's own tool (the
 *                                                           default), or always the person's source
 *   media remove <name>
 *   media test <name> [--kind <kind>] [--text <words>] [--out <file>]   one short real call (it may cost a little)
 *   media limit <kind> <n>                                  calls per artifact per hour (0: no cap)
 *   media install                                           download the providers package now
 *
 * Everything but `list` is the person's to do: inside an agent's session it is refused (`agent-session.ts`), and the
 * daemon refuses it too. A key is never an argument: `--key-env` names the variable that holds it (kept as `${NAME}`),
 * `--key-stdin` reads it from standard input.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isMediaKind,
  isMediaPrefer,
  MEDIA_KINDS,
  MEDIA_LIBRARY_ROUTES,
  mediaToolPreset,
  mediaToolPresetsFor,
  type MediaKind,
  type MediaToolsResponse,
  type MediaListResponse,
  type MediaSourceConfig,
  type MediaTestResult,
} from '@openartifactsai/protocol';
import type { PersonAct } from './agent-session.ts';
import { placeName } from './person-step.ts';
import { toolSourceLentLimit } from './media/tool-source.ts';

/** What the command is given by the CLI. */
export interface MediaCommandIo {
  /** The arguments after `media <sub>`; flags are taken out as they are read. */
  args: string[];
  out(value: unknown): void;
  say(line: string): void;
  personOnly(act: PersonAct, command: string): void;
  /** A Library API call whose failure ends the command; `body` undefined is a read. */
  call<T>(name: string, body?: unknown): Promise<T>;
  /** Reads all of standard input. */
  stdin(): Promise<string>;
  fail(message: string): never;
}

const M = MEDIA_LIBRARY_ROUTES;

export const MEDIA_USAGE = `open-artifacts media [list] [--json]                  who makes speech, transcripts, pictures, music, sound effects and video
open-artifacts media add <name> --provider <p> [--kinds speech,transcript,image] [--key-env NAME | --key-stdin]
                     [--base-url URL] [--model M] [--voice V] [--label L] [--default]   a source of the providers package
open-artifacts media add <name> --kinds <kinds> [--key-env NAME | --key-stdin] [--label L] [--default] -- <program> [args…]
                                                      a source that runs your own program
open-artifacts media add <name> --server <connector> --tool <tool> [--kinds <kinds>] [--preset P | --map-file F] [--label L] [--default]
                                                      a source that calls one tool of a connector (or host:<name>)
open-artifacts media tools [<connector>] [--json]     the connectors' tools a source can bind, and the shipped mappings
open-artifacts media use <kind> <name>|harness:<app>|none   the source of a kind (speech, transcript, image, music, sfx, video)
open-artifacts media prefer <kind> app|source         the agent app's own tool first (the default), or always your source
open-artifacts media remove <name> | limit <kind> <n> | install
open-artifacts media test <name> [--kind <kind>] [--text <words>] [--out <file>]   one short real call`;

function take(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
}

function has(args: string[], name: string): boolean {
  const i = args.indexOf(`--${name}`);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
}

function kindsOf(text: string | undefined, io: MediaCommandIo): MediaKind[] | undefined {
  if (text === undefined) return undefined;
  const kinds = text.split(',').map((k) => k.trim()).filter(Boolean);
  const bad = kinds.find((k) => !isMediaKind(k));
  if (bad || !kinds.length) io.fail(`--kinds: a comma-separated list of ${MEDIA_KINDS.join(', ')}.`);
  return kinds as MediaKind[];
}

/** The list as lines. */
export function mediaListText(list: MediaListResponse): string {
  const lines: string[] = [];
  for (const state of list.kinds) {
    const who = state.source ? `${state.source}${state.available ? '' : ' (not available)'}` : 'no source';
    // The default (the agent app's own tool first) goes unsaid; a daemon from before preferences says none.
    const first = list.prefer?.[state.kind] === 'source' ? ", always this source (not the agent app's own)" : '';
    lines.push(`${state.kind.padEnd(11)} ${who}${first}${state.limit ? `, ${state.limit} calls per artifact per hour` : ', no hourly cap'}${state.reason && state.source ? ` — ${state.reason}` : ''}`);
  }
  lines.push('');
  if (list.sources.length) {
    lines.push('Sources:');
    for (const s of list.sources) {
      if (s.harness) {
        lines.push(`  ${s.name}: ${s.label}, the agent app's adapter, ${s.kinds.join('/')}${s.available ? '' : ` (not available: ${s.reason ?? 'not connected'})`}${s.remote ? ', sends to a service' : ', on this computer'}`);
        continue;
      }
      if (s.tool) {
        const how = s.preset ? (s.map ? `mapping ${s.preset} and its own` : `mapping ${s.preset}`) : 'its own mapping';
        lines.push(`  ${s.name}: ${s.label}, tool ${s.tool.name} of ${s.tool.server} (${how}), ${s.kinds.join('/')}${s.available === false ? ` (not available: ${s.reason ?? 'its connector does not answer'})` : ''}${s.remote ? ', sends to a service' : ', on this computer'}`);
        continue;
      }
      const what = s.provider ? `provider ${s.provider}` : `command ${(s.command ?? []).join(' ')}`;
      const key = s.keyEnv ? `key from $${s.keyEnv.name}${s.keyEnv.set ? '' : ' (not set)'}` : s.hasKey ? `key …${s.keyHint ?? ''}` : 'no key';
      lines.push(`  ${s.name}: ${s.label}, ${what}, ${s.kinds.join('/')}, ${key}${s.remote ? ', sends to a service' : ', on this computer'}`);
    }
  } else {
    lines.push(`No media sources yet. Add one: open-artifacts media add <name> --provider <p> --key-env <VAR>, or in ${placeName('settings', 'Settings → Models on the home page')}.`);
  }
  for (const s of list.suggestions) lines.push(`Suggestion: $${s.env} is set; open-artifacts media add ${s.provider} --provider ${s.provider} --key-env ${s.env} would make ${s.label} answer ${s.kind}.`);
  lines.push('');
  lines.push(
    list.package.available
      ? `Providers package ${list.package.version ?? ''} (${list.package.from ?? ''}).`
      : `Providers package: ${list.package.reason ?? 'not here'}`,
  );
  if (list.providers.length) lines.push(`Providers: ${list.providers.map((p) => `${p.provider} (${p.kinds.join('/')})`).join(', ')}`);
  return lines.join('\n');
}

/** The connectors' tools as lines. */
export function mediaToolsText(answer: MediaToolsResponse): string {
  const lines: string[] = [];
  if (!answer.servers.length) lines.push('No connectors: set one up in connectors.json (docs/connecting-agents.md), or open an agent app that lends its MCP servers.');
  for (const server of answer.servers) {
    lines.push(`${server.server}${server.kind === 'host' ? ` (lent by ${server.lender ?? 'an agent app'})` : ''}${server.available ? '' : ` — not available: ${server.reason ?? ''}`}`);
    for (const tool of server.tools) lines.push(`  ${tool.name}${tool.presets?.length ? ` [mapping: ${tool.presets.join(', ')}]` : ''}${tool.description ? ` — ${tool.description.split('\n')[0]!.slice(0, 100)}` : ''}`);
  }
  lines.push('');
  lines.push(`Shipped mappings: ${answer.presets.map((p) => `${p.name} (tool ${p.tool}${p.waits?.length ? `, then asks ${p.waits.join(', ')} until done` : ''}, ${p.kinds.join('/')})`).join(', ')}`);
  lines.push('Bind one: open-artifacts media add <name> --server <connector> --tool <tool> [--preset <mapping> | --map-file <file.json>]');
  return lines.join('\n');
}

/** `media add <name> --server <s> --tool <t> …`: a source that calls one tool of a connector. */
async function addTool(io: MediaCommandIo): Promise<void> {
  const args = io.args;
  const name = args.shift();
  if (!name || name.startsWith('--')) io.fail('media add <name> --server <connector> --tool <tool> [--preset P | --map-file F]');
  const server = take(args, 'server');
  const tool = take(args, 'tool');
  if (!server || !tool) io.fail('media add: --server <connector> and --tool <tool>, both (the connector: its name in connectors.json, or host:<name>).');
  if (args.includes('--provider') || args.includes('--') || args.includes('--command')) io.fail('media add: a tool, a provider or a program: one of the three.');
  if (args.includes('--key-env') || args.includes('--key-stdin')) io.fail("media add: a tool of a connector takes no key here (the connector keeps its own, in connectors.json).");
  let preset = take(args, 'preset');
  const mapFile = take(args, 'map-file');
  let kinds = kindsOf(take(args, 'kinds'), io);
  let map: unknown;
  if (mapFile) {
    try {
      map = JSON.parse(readFileSync(resolve(mapFile), 'utf8')) as unknown;
    } catch (error) {
      io.fail(`--map-file: ${(error as Error)?.message ?? error}`);
    }
  }
  if (!preset && !mapFile) {
    // The shipped mapping for a tool of that name, when there is exactly one (of the kinds asked for).
    const found = mediaToolPresetsFor(tool).filter((p) => !kinds || kinds.every((k) => p.kinds.includes(k)));
    if (found.length !== 1) {
      io.fail(
        found.length
          ? `media add: --preset ${found.map((p) => p.name).join(' or --preset ')}.`
          : `media add: no shipped mapping is for a tool named ${tool}; give your own with --map-file <file.json> (docs/integrating/media.md).`,
      );
    }
    preset = found[0]!.name;
  }
  if (!kinds) {
    const shipped = preset ? mediaToolPreset(preset) : undefined;
    const named = shipped ? shipped.kinds : map && typeof map === 'object' ? Object.keys(map) : [];
    kinds = named.filter(isMediaKind);
    if (!kinds.length) io.fail(`media add: --kinds <kinds> (what the tool makes, of ${MEDIA_KINDS.join(', ')}).`);
  }
  const label = take(args, 'label');
  const makeDefault = has(args, 'default');
  const source: MediaSourceConfig = {
    kinds,
    tool: { server, name: tool },
    ...(preset ? { preset } : {}),
    ...(map !== undefined ? { map: map as MediaSourceConfig['map'] } : {}),
    ...(label ? { label } : {}),
  };
  const list = await io.call<MediaListResponse>(M.mediaSet, { name, source, ...(makeDefault ? { makeDefault: kinds } : {}) });
  io.out(mediaListText(list));
  // A lent server's app waits 2 minutes for one call: say so when a kind may take longer.
  const limit = toolSourceLentLimit(source);
  if (limit) io.say(`Note: ${limit}.`);
}

/** Runs `media <sub>`. */
export async function mediaCommand(sub: string | undefined, io: MediaCommandIo): Promise<void> {
  const args = io.args;
  if (!sub || sub === 'list' || sub === '--json') {
    const json = sub === '--json' || has(args, 'json');
    const list = await io.call<MediaListResponse>(M.mediaList);
    io.out(json ? list : mediaListText(list));
    return;
  }
  if (sub === 'help' || sub === '--help' || sub === '-h') return io.out(MEDIA_USAGE);
  io.personOnly('media-sources', `open-artifacts media ${sub} ${args.join(' ')}`.trim());
  switch (sub) {
    case 'tools': {
      const json = has(args, 'json');
      const server = args.shift();
      const answer = await io.call<MediaToolsResponse>(M.mediaTools, server ? { server } : {});
      io.out(json ? answer : mediaToolsText(answer));
      return;
    }
    case 'add': {
      if (args.includes('--tool') || args.includes('--server')) return addTool(io);
      const dash = args.indexOf('--');
      const program = dash >= 0 ? args.splice(dash).slice(1) : [];
      const name = args.shift();
      if (!name || name.startsWith('--')) io.fail('media add <name> --provider <p> | --kinds <kinds> -- <program> [args…]');
      const provider = take(args, 'provider');
      const command = take(args, 'command');
      if (command) program.unshift(command);
      if (!!provider === !!program.length) io.fail('media add: give --provider <p>, or a program after -- (not both).');
      let kinds = kindsOf(take(args, 'kinds'), io);
      if (!kinds && provider) {
        const list = await io.call<MediaListResponse>(M.mediaList);
        kinds = list.providers.find((p) => p.provider === provider)?.kinds;
        if (!kinds) io.fail(`media add: --kinds is needed (the providers package is not here to say what ${provider} makes).`);
      }
      if (!kinds) io.fail(`media add: --kinds ${MEDIA_KINDS.join(',')} (some of them: what your program makes).`);
      const keyEnv = take(args, 'key-env');
      const keyStdin = has(args, 'key-stdin');
      if (keyEnv && keyStdin) io.fail('media add: --key-env or --key-stdin, not both.');
      if (keyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) io.fail('--key-env: a variable name, such as ELEVENLABS_API_KEY.');
      const apiKey = keyEnv ? `\${${keyEnv}}` : keyStdin ? (await io.stdin()).trim() : undefined;
      if (keyStdin && !apiKey) io.fail('--key-stdin: nothing came on standard input.');
      const baseUrl = take(args, 'base-url');
      const model = take(args, 'model');
      const voice = take(args, 'voice');
      const label = take(args, 'label');
      const makeDefault = has(args, 'default');
      const source: MediaSourceConfig = {
        kinds,
        ...(provider ? { provider } : { command: program }),
        ...(apiKey ? { apiKey } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(label ? { label } : {}),
      };
      for (const kind of kinds) {
        const settings = { ...(model ? { model } : {}), ...(voice && kind === 'speech' ? { voice } : {}) };
        if (Object.keys(settings).length) source[kind] = settings;
      }
      const list = await io.call<MediaListResponse>(M.mediaSet, { name, source, ...(makeDefault ? { makeDefault: kinds } : {}) });
      io.out(mediaListText(list));
      return;
    }
    case 'use': {
      const kind = args.shift();
      const name = args.shift();
      if (!kind || !isMediaKind(kind) || !name) io.fail(`media use <${MEDIA_KINDS.join('|')}> <name>|none`);
      const list = await io.call<MediaListResponse>(M.mediaSet, name === 'none' ? { unsetDefault: [kind] } : { name, makeDefault: [kind] });
      io.out(mediaListText(list));
      return;
    }
    case 'prefer': {
      const kind = args.shift();
      const prefer = args.shift();
      if (!kind || !isMediaKind(kind) || !isMediaPrefer(prefer)) {
        io.fail(`media prefer <${MEDIA_KINDS.join('|')}> app|source (app: the agent app's own tool first, the default; source: always your source)`);
      }
      io.out(mediaListText(await io.call<MediaListResponse>(M.mediaSet, { prefer: { [kind]: prefer } })));
      return;
    }
    case 'remove': {
      const name = args.shift();
      if (!name) io.fail('media remove <name>');
      io.out(mediaListText(await io.call<MediaListResponse>(M.mediaRemove, { name })));
      return;
    }
    case 'limit': {
      const kind = args.shift();
      const n = Number(args.shift());
      if (!kind || !isMediaKind(kind) || !Number.isInteger(n) || n < 0) io.fail(`media limit <${MEDIA_KINDS.join('|')}> <calls per artifact per hour, 0 for none>`);
      io.out(mediaListText(await io.call<MediaListResponse>(M.mediaSet, { limits: { [kind]: n } })));
      return;
    }
    case 'install': {
      const answer = await io.call<{ package: MediaListResponse['package'] }>(M.mediaInstall, {});
      io.out(answer.package.available ? `Providers package ${answer.package.version ?? ''} is here (${answer.package.from ?? ''}).` : (answer.package.reason ?? 'Not downloaded.'));
      return;
    }
    case 'test': {
      const name = args.shift();
      if (!name) io.fail('media test <name> [--kind <kind>] [--text <words>] [--out <file>]');
      let kind = take(args, 'kind');
      const text = take(args, 'text');
      const file = take(args, 'out');
      if (kind !== undefined && !isMediaKind(kind)) io.fail(`--kind: one of ${MEDIA_KINDS.join(', ')}.`);
      if (!kind) {
        const list = await io.call<MediaListResponse>(M.mediaList);
        kind = list.sources.find((s) => s.name === name)?.kinds[0];
        if (!kind) io.fail(`No media source ${name}.`);
      }
      io.say(`Testing ${name} (${kind}): one short real call, which the service may charge for.`);
      const result = await io.call<MediaTestResult>(M.mediaTest, { name, kind, ...(text ? { text } : {}) });
      const data = result.audio ?? result.image;
      if (file && data) {
        const comma = data.indexOf(',');
        writeFileSync(resolve(file), Buffer.from(data.slice(comma + 1), 'base64'));
      }
      io.out(
        [
          `${result.ok ? 'OK' : 'Failed'}: ${result.message}`,
          result.model ? `Model: ${result.model}` : null,
          result.dur !== undefined ? `Seconds: ${result.dur}` : null,
          result.text !== undefined ? `Text: ${JSON.stringify(result.text)}` : null,
          file && data ? `Wrote ${resolve(file)}` : null,
        ]
          .filter(Boolean)
          .join('\n'),
      );
      if (!result.ok) process.exitCode = 1;
      return;
    }
    default:
      io.fail(`media ${sub}: not a command.\n${MEDIA_USAGE}`);
  }
}
