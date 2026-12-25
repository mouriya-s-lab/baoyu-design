/**
 * The controls of a template's start form, and what they add up to: {@link useStartForm} holds what is filled in and
 * the one prompt it makes (start-prompt.ts), {@link StartFields} draws the controls. The start dialog of an installed
 * type (StartDialog.tsx) and an official template's install-and-start (gallery/TemplateUse.tsx) both put them in the
 * same frame (StartFrame.tsx).
 *
 * As little as it takes to start is on screen ({@link startFormLayout}): the material, what to make, the language (the
 * type's own field for it when it has one) and a line for anything else. The type's other inputs, which have their
 * defaults, wait under More options, which says what they are set to; the prompt waits closed below it.
 *
 * Every word the type's publisher wrote (names, labels, placeholders, help, choices) is shown as text, cut to its limit
 * (start-form.ts): React puts it in as text, never as HTML. A `source` input is one box: type or paste text or an
 * address, or drop files on it (or pick them); a `files` input takes files only. The files become part of the artifact.
 */
import { useEffect, useId, useRef, useState, type Dispatch, type DragEvent, type ReactNode, type SetStateAction } from 'react';
import { isAutoOption, isAutoPrompt, START_FILE_LIMITS, TEMPLATE_LIMITS, type TypesResponse } from '@openartifactsai/protocol';
import { usePageEnv } from '../env.tsx';
import { isKey, type Translate } from '../i18n.ts';
import { isAutoLanguage, PROMPT_LANGUAGES, readPromptLanguage, rememberedLanguageOption, saveLanguageOption, savePromptLanguage, type PromptLanguage } from '../languages.ts';
import { Icon, ICON } from '../look.tsx';
import { baseLeftToAgent, fileSizeText, initialStartForm, selectStartPrompt, startFilesOf, startFormLayout, startFormProblems, type StartField, type StartFormState, type StartFormView, type StartProblem } from '../start-form.ts';
import { baseName, startPromptText } from '../start-prompt.ts';
import { readTemplateAttribution, saveTemplateAttribution } from '../template-attribution.ts';

/** A start form's state: what is filled in, the prompt it makes, what keeps it from being sent, and whether the person has tried to send it. */
export interface StartFormHandle {
  view: StartFormView;
  state: StartFormState;
  setState: Dispatch<SetStateAction<StartFormState>>;
  /** The template's address, which the prompt names it by. */
  url: string;
  /** What Copy copies and Start sends. */
  prompt: string;
  problems: Record<string, StartProblem>;
  tried: boolean;
  /** Whether More options is open. */
  more: boolean;
  setMore(open: boolean): void;
  /** Turns Open Artifacts template attribution on or off, remembering the choice in this browser and daemon settings. */
  setAttribution(enabled: boolean): void;
  /**
   * The person sends it: the problems show from now on, and when there are some the keyboard goes to the first field
   * that keeps it back (in `root`). Answers whether it may be sent.
   */
  send(root: HTMLElement | null): boolean;
}

/** `view`'s form as it opens: its defaults, in the language and template attribution choice this browser remembers. */
function openedForm(view: StartFormView, url: string, initial?: StartFormState | null): StartFormState {
  const attribution = view.bases.length > 0 ? (initial?.attribution ?? readTemplateAttribution()) : undefined;
  if (initial) return attribution === false ? { ...initial, attribution: false } : initial;
  const state = initialStartForm(view);
  const base = attribution === false ? { ...state, attribution: false } : state;
  const own = startFormLayout(view).language;
  if (!own) return { ...base, language: readPromptLanguage() };
  const option = rememberedLanguageOption(url, own.options ?? []);
  return option === null ? base : { ...base, values: { ...base.values, [own.id]: option } };
}

/** The state of the form of `view`, a template at `url`, opened with `initial` when given (else as {@link openedForm}). */
export function useStartForm(view: StartFormView, url: string, t: Translate, initial?: StartFormState | null): StartFormHandle {
  const { settings } = usePageEnv();
  const [state, setState] = useState<StartFormState>(() => openedForm(view, url, initial));
  // Problems show once the person has tried to start: not while they are still filling the form in.
  const [tried, setTried] = useState(false);
  const [more, setMore] = useState(false);
  const touchedAttribution = useRef(false);
  const isTemplate = view.bases.length > 0;
  useEffect(() => {
    if (!isTemplate || !settings || initial?.attribution !== undefined) return;
    let cancelled = false;
    void settings
      .call<TypesResponse>('types')
      .then((data) => {
        if (cancelled || touchedAttribution.current || typeof data?.templateAttribution !== 'boolean') return;
        const enabled = data.templateAttribution;
        saveTemplateAttribution(enabled);
        setState((current) => {
          if (enabled) {
            if (current.attribution === undefined) return current;
            const { attribution: _, ...rest } = current;
            return rest;
          }
          return current.attribution === false ? current : { ...current, attribution: false };
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isTemplate, settings, initial?.attribution]);
  const setAttribution = (enabled: boolean) => {
    touchedAttribution.current = true;
    saveTemplateAttribution(enabled);
    setState((current) => {
      if (enabled) {
        if (current.attribution === undefined) return current;
        const { attribution: _, ...rest } = current;
        return rest;
      }
      return { ...current, attribution: false };
    });
    if (settings) void settings.call('types.attribution', { body: { enabled } }).catch(() => undefined);
  };
  const problems = startFormProblems(view, state);
  return {
    view,
    state,
    setState,
    url,
    prompt: startPromptText(t, view, state, url),
    problems,
    tried,
    more,
    setMore,
    setAttribution,
    send(root) {
      setTried(true);
      const { main, language, more: rest } = startFormLayout(view);
      const first = [...main, ...(language ? [language] : []), ...rest].find((field) => problems[field.id]);
      if (!first) return true;
      const control = root?.querySelector<HTMLElement>(`[data-input="${first.id}"]`);
      // One under More options shows itself first: a closed one takes no keyboard.
      const closed = control?.closest('details');
      if (closed) closed.open = true;
      control?.focus();
      return false;
    },
  };
}

/** What More options is set to, in one line, while it is closed. */
function moreText(t: Translate, view: StartFormView, state: StartFormState): string {
  const layout = startFormLayout(view);
  const said = layout.more.map((field) => {
    const value = state.values[field.id];
    if (field.type === 'boolean') return value === true ? field.label : '';
    if (field.type === 'select') {
      const text = typeof value === 'string' ? value.trim() : '';
      return text && !isAutoOption(text) ? `${field.label}${t('start.colon')}${field.optionNames?.[text] ?? text}` : field.label;
    }
    if (typeof value === 'string' && value.trim()) return `${field.label}${t('start.colon')}${field.optionNames?.[value] ?? value.trim()}`;
    return state.files[field.id]?.length ? `${field.label}${t('start.colon')}${state.files[field.id]!.map((file) => file.name).join(', ')}` : field.label;
  });
  const base = state.base ? baseName(t, state.base) : baseLeftToAgent(view, state.prompt) ? t('start.baseAuto') : '';
  const attribution = view.bases.length > 0 && state.attribution === false ? t('start.attributionOff') : '';
  return [layout.base === 'more' && base ? `${t('start.base')}${t('start.colon')}${base}` : '', ...said, attribution].filter(Boolean).join(' · ');
}

/** The form's controls, and at their end, closed, the prompt they make. `hint`: what Copy and Start do with it; `copy`: its own Copy button, when the frame has none. */
export function StartFields({ form, t, hint, copy }: { form: StartFormHandle; t: Translate; hint: string; copy?: ReactNode }) {
  const { view, state, setState, problems, tried } = form;
  const id = useId();
  const layout = startFormLayout(view);
  const setValue = (field: string, value: string | boolean) => setState((s) => ({ ...s, values: { ...s.values, [field]: value } }));
  const addFiles = (field: string, list: FileList | readonly File[] | null) => {
    const added = [...(list ?? [])];
    if (added.length) setState((s) => ({ ...s, files: { ...s.files, [field]: [...(s.files[field] ?? []), ...added] } }));
  };
  const dropFile = (field: string, index: number) => setState((s) => ({ ...s, files: { ...s.files, [field]: (s.files[field] ?? []).filter((_, i) => i !== index) } }));
  const show = (field: StartField, onValue = (value: string | boolean) => setValue(field.id, value), isLanguage = false) => (
    <Field
      key={field.id}
      field={field}
      t={t}
      value={state.values[field.id]}
      files={state.files[field.id] ?? []}
      problem={tried ? problems[field.id] : undefined}
      isLanguage={isLanguage}
      onValue={onValue}
      onFiles={(list) => addFiles(field.id, list)}
      onDropFile={(index) => dropFile(field.id, index)}
    />
  );
  const base = (
    <div className="oa-start-field">
      <label className="oa-field-label" htmlFor={`${id}-base`}>
        {t('start.base')}
      </label>
      <select id={`${id}-base`} className="oa-start-select" data-testid="start-base" value={state.base ?? ''} onChange={(event) => setState((s) => ({ ...s, base: event.target.value || null }))}>
        {baseLeftToAgent(view, state.prompt) && <option value="">{t('start.baseAuto')}</option>}
        {view.bases.map((b) => (
          <option key={b} value={b}>
            {baseName(t, b)}
          </option>
        ))}
      </select>
    </div>
  );
  const showAttribution = view.bases.length > 0;
  const more = layout.more.length > 0 || layout.base === 'more' || showAttribution;
  const note = (
    <div className="oa-start-field">
      <label className="oa-field-label" htmlFor={`${id}-note`}>
        {t(layout.bare ? 'start.what' : 'start.extra')}
      </label>
      <textarea
        id={`${id}-note`}
        className="oa-start-text"
        data-testid="start-note"
        rows={layout.bare ? 2 : 1}
        value={state.note}
        placeholder={layout.bare ? undefined : t('start.extraPlaceholder')}
        maxLength={TEMPLATE_LIMITS.value}
        onChange={(event) => setState((s) => ({ ...s, note: event.target.value }))}
      />
    </div>
  );
  return (
    <>
      {layout.bare && note}
      {layout.main.map((field) => show(field))}
      <div className="oa-start-row">
        {view.prompts.length > 1 && (
          <div className="oa-start-field">
            <label className="oa-field-label" htmlFor={`${id}-prompt`}>
              {t('start.prompt')}
            </label>
            <select id={`${id}-prompt`} className="oa-start-select" data-testid="start-prompts" value={state.prompt ?? ''} onChange={(event) => setState((s) => selectStartPrompt(view, s, event.target.value))}>
              {!view.prompts.some(isAutoPrompt) && <option value="">{t('start.auto')}</option>}
              {view.prompts.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {layout.base === 'main' && base}
        {layout.language ? (
          // Its choice says enough beside the others; the publisher's help is for a field on its own.
          show(
            { ...layout.language, help: undefined },
            (value) => {
              setValue(layout.language!.id, value);
              saveLanguageOption(form.url, String(value));
            },
            true,
          )
        ) : (
          <div className="oa-start-field">
            <label className="oa-field-label" htmlFor={`${id}-language`}>
              {t('start.language')}
            </label>
            <select
              id={`${id}-language`}
              className="oa-start-select"
              data-testid="start-language"
              value={state.language}
              onChange={(event) => {
                const language = event.target.value as PromptLanguage;
                setState((s) => ({ ...s, language }));
                savePromptLanguage(language);
              }}
            >
              <option value="">{t('start.languageAuto')}</option>
              {Object.entries(PROMPT_LANGUAGES).map(([code, name]) => (
                <option key={code} value={code} lang={code}>
                  {name}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      {!layout.bare && note}
      {more && (
        <details className="oa-start-more" data-testid="start-more" open={form.more} onToggle={(event) => form.setMore(event.currentTarget.open)}>
          <summary>
            <span className="oa-start-more-title">{t('start.more')}</span>
            <span className="oa-start-more-now" data-testid="start-more-now" dir="auto">
              {moreText(t, view, state)}
            </span>
          </summary>
          {layout.base === 'more' && base}
          {layout.more.map((field) => show(field))}
          {showAttribution && (
            <div className="oa-start-field" data-field="template-attribution">
              <label className="oa-start-check">
                <input
                  type="checkbox"
                  id={`${id}-attribution`}
                  data-testid="start-attribution"
                  checked={state.attribution !== false}
                  onChange={(event) => form.setAttribution(event.target.checked)}
                />
                <span>{t('start.attributionLabel')}</span>
              </label>
              <p className="oa-start-help">{t('start.attributionHelp')}</p>
            </div>
          )}
        </details>
      )}
      <details className="oa-start-more oa-start-preview" data-testid="start-prompt" data-no-autofocus="true">
        <summary>
          <span className="oa-start-more-title" id={`${id}-preview`}>
            {t('start.promptTitle')}
          </span>
        </summary>
        <div className="oa-start-preview-box">
          <pre className="oa-start-prompt" data-testid="start-prompt-text" dir="auto" tabIndex={0} aria-labelledby={`${id}-preview`}>
            {form.prompt}
          </pre>
          <div className="oa-start-preview-foot">
            <p className="oa-prompt-hint" data-testid="start-prompt-hint">
              {startFilesOf(view, state).length ? t('start.filesNotCopied') : hint}
            </p>
            {copy}
          </div>
        </div>
      </details>
    </>
  );
}

/** One input: its label (and whether it is required), the control its kind takes, its help, and what keeps it back. */
function Field({ field, t, value, files, problem, isLanguage, onValue, onFiles, onDropFile }: {
  field: StartField;
  t: Translate;
  value: string | boolean | undefined;
  files: readonly File[];
  problem: string | undefined;
  isLanguage?: boolean;
  onValue(value: string | boolean): void;
  onFiles(list: FileList | readonly File[] | null): void;
  onDropFile(index: number): void;
}) {
  const id = `oa-start-${field.id}`;
  const described = [field.help ? `${id}-help` : '', problem ? `${id}-problem` : ''].filter(Boolean).join(' ') || undefined;
  const common = {
    id,
    'data-input': field.id,
    'aria-describedby': described,
    ...(problem ? { 'aria-invalid': true as const } : {}),
    ...(field.required ? { 'aria-required': true as const } : {}),
  };
  const text = typeof value === 'string' ? value : '';
  const label = (
    <>
      {field.label}
      {field.required && <span className="oa-start-required"> {t('start.requiredMark')}</span>}
    </>
  );
  let control: ReactNode;
  switch (field.type) {
    case 'boolean':
      return (
        <div className="oa-start-field" data-field={field.id}>
          <label className="oa-start-check">
            <input type="checkbox" {...common} checked={value === true} onChange={(event) => onValue(event.target.checked)} />
            <span>{label}</span>
          </label>
          <FieldNotes id={id} help={field.help} problem={problem} t={t} />
        </div>
      );
    case 'select': {
      const options = field.options ?? [];
      const hasAuto = options.some((option) => isAutoOption(option) || (isLanguage && isAutoLanguage(option)));
      control = (
        <select {...common} className="oa-start-select" value={text} onChange={(event) => onValue(event.target.value)}>
          {!field.required && !hasAuto && <option value="">{t('start.auto')}</option>}
          {options.map((option) => (
            <option key={option} value={option}>
              {field.optionNames?.[option] ?? option}
            </option>
          ))}
        </select>
      );
      break;
    }
    case 'longtext':
      control = <textarea {...common} className="oa-start-text" rows={3} value={text} placeholder={field.placeholder} maxLength={TEMPLATE_LIMITS.value} onChange={(event) => onValue(event.target.value)} />;
      break;
    case 'files':
      control = <Files field={field} files={files} t={t} onFiles={onFiles} onDropFile={onDropFile} common={common} />;
      break;
    case 'source':
      control = (
        <Files field={field} files={files} t={t} onFiles={onFiles} onDropFile={onDropFile}>
          <textarea {...common} className="oa-start-text" rows={2} value={text} placeholder={field.placeholder ?? t('start.sourcePlaceholder')} maxLength={TEMPLATE_LIMITS.value} onChange={(event) => onValue(event.target.value)} />
        </Files>
      );
      break;
    default:
      control = (
        <input
          {...common}
          type={field.type === 'url' ? 'url' : 'text'}
          value={text}
          placeholder={field.placeholder}
          maxLength={TEMPLATE_LIMITS.value}
          autoComplete="off"
          spellCheck={field.type !== 'url'}
          onChange={(event) => onValue(event.target.value)}
        />
      );
  }
  return (
    <div className="oa-start-field" data-field={field.id}>
      {field.type === 'files' ? <span className="oa-field-label" id={`${id}-label`}>{label}</span> : <label className="oa-field-label" htmlFor={id}>{label}</label>}
      {control}
      <FieldNotes id={id} help={field.help} problem={problem} t={t} />
    </div>
  );
}

function FieldNotes({ id, help, problem, t }: { id: string; help?: string; problem?: string; t: Translate }) {
  return (
    <>
      {help && (
        <p id={`${id}-help`} className="oa-start-help">
          {help}
        </p>
      )}
      {problem && isKey(problem) && (
        <p id={`${id}-problem`} className="oa-field-error" role="alert">
          {t(problem, { files: String(START_FILE_LIMITS.files), size: `${START_FILE_LIMITS.bytes / 1024 / 1024} MB` })}
        </p>
      )}
    </>
  );
}

/**
 * Where files go: a drop zone with an Add files button and the files added, each with Remove. For a `source` input the
 * text box inside it takes the drop too.
 */
function Files({ field, files, t, onFiles, onDropFile, children, common }: {
  field: StartField;
  files: readonly File[];
  t: Translate;
  onFiles(list: FileList | readonly File[] | null): void;
  onDropFile(index: number): void;
  children?: ReactNode;
  /** The `files` input's own attributes (its id, what describes it), on its Add files button. */
  common?: Record<string, unknown>;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const carriesFiles = (event: DragEvent) => [...event.dataTransfer.types].includes('Files');
  return (
    <div
      className="oa-start-drop"
      data-over={over ? 'true' : undefined}
      data-testid={`start-drop-${field.id}`}
      onDragOver={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        setOver(false);
        onFiles(event.dataTransfer.files);
      }}
    >
      {children}
      <div className="oa-start-drop-row">
        <button
          type="button"
          className="oa-btn"
          {...(common ?? {})}
          aria-labelledby={common ? `oa-start-${field.id}-label oa-start-${field.id}-add` : undefined}
          onClick={() => picker.current?.click()}
        >
          <Icon d={ICON.plus} />
          <span id={`oa-start-${field.id}-add`}>{t('start.addFiles')}</span>
        </button>
        <span className="oa-start-drop-hint">{t(field.type === 'source' ? 'start.dropSource' : 'start.dropFiles')}</span>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          data-testid={`start-files-${field.id}`}
          onChange={(event) => {
            onFiles(event.target.files);
            event.target.value = '';
          }}
        />
      </div>
      {files.length > 0 && (
        <ul className="oa-start-files">
          {files.map((file, index) => (
            <li key={`${file.name}-${index}`}>
              <span className="oa-start-file-name">{file.name}</span>
              <span className="oa-start-file-size">{fileSizeText(file.size)}</span>
              <button type="button" className="oa-start-remove" aria-label={t('start.removeFile', { name: file.name })} onClick={() => onDropFile(index)}>
                <Icon d={ICON.clear} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
