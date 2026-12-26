/**
 * The prompt a start form makes (`start-prompt.ts` of the protocol, shared with apps that draw the form themselves), and
 * the one line the page says of its closed More options.
 */
import { baseName, isAutoOption } from '@openartifactsai/protocol';
import type { Translate } from './i18n.ts';
import { baseLeftToAgent, startFormLayout, type StartFormState, type StartFormView } from './start-form.ts';

export { baseName, isLong, startPromptText } from '@openartifactsai/protocol';

/** What More options is set to, in one line, while it is closed. */
export function startMoreText(t: Translate, view: StartFormView, state: StartFormState): string {
  const layout = startFormLayout(view);
  const said = layout.more.map((field) => {
    const value = state.values[field.id];
    if (field.type === 'boolean') return value === true ? field.label : field.default === true ? `${field.label}${t('start.colon')}${t('start.no')}` : '';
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
