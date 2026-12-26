/**
 * `types check` for a template (a type with `base`): the rules of its manifest and, to share it, of its files and its
 * starter. A template has no page, so the page rules (`index.html`, its declaration, an entry) do not apply to it; its
 * starter must be content its base type accepts, checked by that type's own `check` on a copy.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  builtinIntentWarnings,
  isTemplateManifest,
  manifestMediaProblem,
  starterFolderOf,
  templateBases,
  templateFileProblems,
  templateManifestProblems,
  type ArtifactTypeManifest,
  type TypeCheckProblem,
} from '@openartifactsai/protocol';
import { FILE_STARTER_BASES, STARTER_BASES, starterFiles } from './template-files.ts';
import type { TypeRegistry } from './types.ts';

/** How long a base type's own check may take on a starter before it counts as failed. */
const BASE_CHECK_MS = 60_000;

/**
 * The rules on a type's template and start fields: {@link templateManifestProblems} always (every type may declare
 * `inputs` and a `gallery`); for a template its starter's shape; with `forShare` its files
 * ({@link templateFileProblems}), and its starter through its base type's check. `paths` are the folder's entries
 * (`packageFolderEntries`), `warnings` take the built-in intent warnings.
 */
export function templateCheckProblems(
  dir: string,
  manifest: ArtifactTypeManifest & Record<string, unknown>,
  paths: readonly string[],
  o: { registry: Pick<TypeRegistry, 'roots'>; forShare: boolean; builtin: boolean },
): TypeCheckProblem[] {
  const out: TypeCheckProblem[] = [...templateManifestProblems(manifest, paths)];
  // `"media"` only orders the section on what can be generated and shows in Settings: a wrong one is left out, so a
  // warning.
  const media = manifestMediaProblem(manifest.media);
  if (media) out.push({ level: 'warning', code: 'media_invalid', file: 'artifact-type.json', message: media });
  if (!o.builtin) for (const message of builtinIntentWarnings(manifest)) out.push({ level: 'warning', code: 'intent_builtin', file: 'artifact-type.json', message });
  if (!isTemplateManifest(manifest)) return out;
  const bases = templateBases(manifest);
  const known = { dir, base: bases, starter: typeof manifest.starter === 'string' ? manifest.starter : null };
  if (existsSync(join(dir, 'index.html'))) {
    out.push({ level: 'warning', code: 'template_index', file: 'index.html', message: `A template has no page of its own: index.html is not read (its artifacts open in the ${bases[0] ?? 'base'} editor). Leave it out, or put a page's starter in ${starterFolderOf(manifest, 'page')}/.` });
  }
  for (const base of bases) {
    const { files } = starterFiles({ ...known, declaredBase: known.base }, base);
    const folder = starterFolderOf(manifest, base);
    if (!files.length) continue;
    if (!STARTER_BASES.includes(base)) {
      out.push({ level: 'error', code: 'template_starter_unsupported', file: `${folder}/`, message: `A ${base} artifact takes no starter: a template on ${base} works through its SKILL.md alone. Remove ${folder}/.` });
      continue;
    }
    if (base === 'docs') {
      const md = files.filter((f) => f.toLowerCase().endsWith('.md'));
      if (!md.length || (md.length > 1 && !md.includes('doc.md')) || files.length !== md.length) {
        out.push({ level: 'error', code: 'template_starter_docs', file: `${folder}/`, message: `A docs starter is one Markdown file (${folder}/doc.md), which becomes the new doc: ${files.length} file${files.length === 1 ? '' : 's'} found (${files.slice(0, 5).join(', ')}).` });
      }
      continue;
    }
    if (o.forShare && FILE_STARTER_BASES.includes(base) && base !== 'page') out.push(...baseCheckProblems(o.registry, base, join(dir, ...folder.split('/')), folder));
  }
  if (o.forShare) out.push(...templateFileProblems(manifest, paths));
  return out;
}

/**
 * The base type's own check (`scripts/cli.mjs check <folder> --type <base> --json`, the built-in type's script) run on
 * a copy of the starter, so nothing it writes lands in the template. Its errors are the template's; a check that cannot
 * run is a warning, since the starter was not judged.
 */
export function baseCheckProblems(registry: Pick<TypeRegistry, 'roots'>, base: string, starter: string, folder: string): TypeCheckProblem[] {
  const builtin = registry.roots().find((r) => r.scope === 'builtin')?.root ?? null;
  const cli = builtin ? join(builtin, base, 'scripts', 'cli.mjs') : null;
  if (!cli || !existsSync(cli)) {
    return [{ level: 'warning', code: 'template_starter_unchecked', file: `${folder}/`, message: `The ${base} type's check is not on this computer: the starter was not checked against it.` }];
  }
  const work = mkdtempSync(join(tmpdir(), 'oa-starter-'));
  try {
    const copy = join(work, 'artifact');
    mkdirSync(copy);
    cpSync(starter, copy, { recursive: true, filter: (src) => !src.slice(starter.length).split(/[\\/]/).some((part) => part.startsWith('.')) });
    const run = spawnSync(process.execPath, [cli, 'check', copy, '--type', base, '--json'], {
      encoding: 'utf8',
      timeout: BASE_CHECK_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    });
    let report: { findings?: Array<{ file?: unknown; level?: unknown; message?: unknown; line?: unknown }> } | null = null;
    try {
      report = JSON.parse(run.stdout || 'null');
    } catch {
      report = null;
    }
    if (!report || !Array.isArray(report.findings)) {
      const why = run.error ? run.error.message : (run.stderr || run.stdout || `exit ${run.status}`).trim().split('\n')[0];
      return [{ level: 'warning', code: 'template_starter_unchecked', file: `${folder}/`, message: `The ${base} type's check did not run on the starter: ${why}` }];
    }
    return report.findings
      .filter((f) => f && typeof f.message === 'string')
      .map((f) => ({
        level: f.level === 'error' ? ('error' as const) : ('warning' as const),
        code: 'template_starter_check',
        file: `${folder}/${typeof f.file === 'string' ? f.file.replace(/^\/+/, '') : ''}`.replace(/\/$/, ''),
        message: `${base} check: ${String(f.message)}`,
        ...(typeof f.line === 'number' ? { line: f.line } : {}),
      }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
