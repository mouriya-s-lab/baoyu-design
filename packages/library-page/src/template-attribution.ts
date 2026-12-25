/**
 * Whether templates add Open Artifacts attribution (the template name and repository links) to artifact metadata:
 * remembered in this browser across templates (`open-artifacts.template-prompt.attribution`), and synced with the
 * daemon's `templateAttribution` setting when the host exposes Settings routes.
 */

export const ATTRIBUTION_KEY = 'open-artifacts.template-prompt.attribution';

type StorageRead = Pick<Storage, 'getItem'> | null | undefined;
type StorageWrite = Pick<Storage, 'setItem' | 'removeItem'> | null | undefined;

function browserStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** What this browser remembers: `false` when turned off, `true` by default. */
export function readTemplateAttribution(storage: StorageRead = browserStorage()): boolean {
  try {
    return storage?.getItem(ATTRIBUTION_KEY) !== 'false';
  } catch {
    return true;
  }
}

/** Remembers the choice in `storage` (`true` clears back to the default). */
export function saveTemplateAttribution(enabled: boolean, storage: StorageWrite = browserStorage()): void {
  try {
    if (enabled) storage?.removeItem(ATTRIBUTION_KEY);
    else storage?.setItem(ATTRIBUTION_KEY, 'false');
  } catch {
    // Storage may be unavailable; the choice still applies to the open form.
  }
}
