/**
 * What My App's own product offers of Open Artifacts, said once (`host` of `createHarness`). The kit writes it to
 * `host.json` in the app's own home; the daemon, its command line and its pages all go by it.
 */
import { fileURLToPath } from 'node:url';

/**
 * The folder with the app's own templates: a marketplace like any other, read from the app's files, so what it lists
 * installs offline. In a packaged Electron app it must be outside the asar (`extraResources`): the daemon is another
 * process and reads plain files.
 */
export const TEMPLATES = fileURLToPath(new URL('./templates', import.meta.url));

export const declaration = {
  title: 'My App',
  types: {
    // Of the built-in types, these two; an artifact, a template or an import of another one is refused, with the reason.
    builtins: ['docs', 'slides'],
    // Other people's work: templates (files and instructions), never a type with a program of its own.
    thirdParty: 'templates',
    // No types from the person's own folder or a project's.
    local: false,
  },
  marketplaces: {
    // Shown under the app's own name. `agentInstall: false`: an agent that needs one of them asks the person first.
    default: [{ name: 'my-app', source: TEMPLATES, agentInstall: false }],
    userAdded: false,
  },
  // There from the first start, offline too; one the person uninstalls stays away.
  preinstall: ['meeting-brief@my-app'],
  // Where the person does things in this app. Agents are told these, never a page or a terminal the person has not got.
  places: { templates: 'Templates in My App' },
};
