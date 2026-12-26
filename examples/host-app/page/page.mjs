/**
 * My App's page. It draws everything itself; the only page of Open Artifacts in it is the artifact, in a frame
 * (`embedArtifact`). Names and descriptions of templates are their publishers' words: text, never HTML.
 */
import { embedArtifact } from '@openartifactsai/harness-kit/embed';

const token = document.querySelector('meta[name=my-app]').content;
const at = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

async function call(name, body = {}) {
  const answer = await (await fetch(`/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-My-App': token }, body: JSON.stringify(body) })).json();
  at('error').textContent = answer.error ?? '';
  if (answer.error) throw new Error(answer.error);
  return answer;
}
/** A button's work: once at a time, then the page as it is now. */
const work = (run) => async (event) => {
  event?.preventDefault();
  const button = event?.submitter ?? event?.currentTarget;
  if (button) button.disabled = true;
  try {
    await run(event);
  } catch {
    // said in #error
  } finally {
    if (button) button.disabled = false;
    await refresh();
  }
};

let drawn = '';
let view = null;

function drawTemplates(templates) {
  at('templates').replaceChildren(
    ...templates.map((t) =>
      el(
        'li',
        { className: t.blocked ? 'blocked' : '' },
        el('strong', { textContent: t.name }),
        el('p', { textContent: t.blocked ?? t.summary }),
        ...(t.blocked
          ? []
          : [
              t.installed
                ? el('button', { textContent: 'Use', onclick: work(() => openForm(t.installed)) })
                : el('button', { textContent: 'Install', onclick: work(() => call('install', { entry: t.entry })) }),
            ]),
      ),
    ),
  );
}

const base64 = async (file) => {
  const url = await new Promise((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(reader.result);
    reader.onerror = () => fail(reader.error);
    reader.readAsDataURL(file);
  });
  return url.slice(url.indexOf(',') + 1);
};

async function openForm(template) {
  const { view: form, state } = await call('form', { template });
  const inputs = form.fields.map((f) => {
    const input =
      f.type === 'select'
        ? el('select', {}, ...f.options.map((o) => el('option', { value: o, textContent: f.optionNames?.[o] ?? o, selected: state.values[f.id] === o })))
        : el('input', { type: f.type === 'files' || f.type === 'source' ? 'file' : f.type === 'boolean' ? 'checkbox' : 'text', multiple: f.type === 'files', placeholder: f.placeholder ?? '', required: !!f.required });
    input.name = f.id;
    return { field: f, input };
  });
  const node = el(
    'form',
    {
      className: 'start',
      onsubmit: work(async () => {
        const values = {};
        const files = {};
        for (const { field, input } of inputs) {
          if (input.type === 'file') files[field.id] = await Promise.all([...input.files].map(async (file) => ({ name: file.name, size: file.size, base64: await base64(file) })));
          else values[field.id] = input.type === 'checkbox' ? input.checked : input.value;
        }
        await call('create', { template, title: form.name, values, files });
        at('form').replaceChildren();
      }),
    },
    el('strong', { textContent: form.name }),
    ...inputs.map(({ field, input }) => el('label', {}, field.label, input)),
    el('button', { textContent: 'Start' }),
  );
  at('form').replaceChildren(node);
}

function drawRequest([request]) {
  const dialog = at('ask');
  if (!request) return dialog.open && dialog.close();
  at('ask-name').textContent = `Install “${request.name}”?`;
  at('ask-about').textContent = `Your agent needs it. ${request.summary}`;
  at('ask-yes').onclick = work(() => call('answer', { id: request.id, answer: 'install' }));
  at('ask-no').onclick = work(() => call('answer', { id: request.id, answer: 'decline' }));
  if (!dialog.open) dialog.showModal();
}

function drawArtifact(shown) {
  if (!shown || shown.viewUrl === view?.address) return;
  view?.embed.destroy();
  const frame = el('iframe', { title: shown.title });
  at('stage').replaceChildren(frame);
  view = { address: shown.viewUrl, embed: embedArtifact(frame, { url: shown.viewUrl, harness: 'my-app', agentName: 'My App', switcher: true }) };
}

async function refresh() {
  const state = await call('state').catch(() => null);
  const now = JSON.stringify(state);
  if (!state || now === drawn) return;
  drawn = now;
  drawTemplates(state.templates);
  at('types').textContent = `Makes: ${state.types.join(', ')}`;
  at('chat').replaceChildren(...state.transcript.map((line) => el('div', {}, el('b', { textContent: line.role }), line.text)));
  drawRequest(state.requests);
  drawArtifact(state.shown);
}

at('say').onsubmit = work(async (event) => {
  const { text } = event.target.elements;
  await call('say', { text: text.value });
  text.value = '';
});
// An app has events for this; a page that asks once a second keeps the example short.
await refresh();
setInterval(refresh, 1000);
