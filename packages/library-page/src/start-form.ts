/**
 * A template's start form, the logic apart from its dialog (`components/StartDialog.tsx`): the shared one
 * (`start-form.ts` of the protocol) over a browser's files.
 */
import { initialStartForm as initial, startFormFiles, type StartFormState as SharedState, type StartFormView } from '@openartifactsai/protocol';

export {
  baseLeftToAgent,
  carryStartForm,
  fileSizeText,
  languageFieldOf,
  needsStartForm,
  sameStartForm,
  selectStartPrompt,
  startFilePaths,
  startFormLayout,
  startFormProblems,
  startFormView,
  startRequestOf,
  startTakes,
  type StartField,
  type StartFormLayout,
  type StartFormView,
  type StartProblem,
} from '@openartifactsai/protocol';

/** What the person has filled in so far. */
export type StartFormState = SharedState<File>;

/** The form as it opens. */
export const initialStartForm = (view: StartFormView): StartFormState => initial<File>(view);

/** The files of the whole form, in the order of its fields, as they are sent. */
export const startFilesOf = (view: StartFormView, state: StartFormState): File[] => startFormFiles(view, state);
