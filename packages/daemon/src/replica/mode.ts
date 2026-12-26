/** How this computer works with a published artifact, as its record says (`ArtifactRemote.mode`). */

import type { ArtifactRecord } from '@openartifactsai/protocol';

type Published = Pick<ArtifactRecord, 'remote'> | null | undefined;

/** Published, and worked on here as a whole copy that syncs from time to time. */
export const isLocalCopy = (record: Published): boolean => record?.remote?.mode === 'local';

/** Published, and edited on its site: its page, comments, title and tools are the site's. */
export const isEditedOnSite = (record: Published): boolean => !!record?.remote && record.remote.mode !== 'local';
