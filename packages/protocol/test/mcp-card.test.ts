import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CARD_PAGE_META, CARD_PAGE_READY, artifactCardHtml, cardContents, cardFrameDomains, withCardPageReady } from '../src/mcp-card.ts';
import { INLINE_VIEW_FRAGMENT } from '../src/shell.ts';
import { toolCallContent } from '../src/mcp.ts';
import { bootCard, plain } from './card-host.ts';

const ARTIFACT = { url: 'open-artifacts://artifact/art_1', title: 'Notes', view_url: 'https://site.example/a/art_1', type: 'docs' };
const result = { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: ARTIFACT } };
const card = (agent = 'Codex') => bootCard(artifactCardHtml(agent));

describe('the artifact card', () => {
  it('takes an artifact from its host frame only', async () => {
    const view = card();
    assert.equal(view.posted[0]!.message.method, 'ui/initialize');

    view.emit({}, 'https://evil.example', result);
    view.emit(null, 'https://evil.example', result);
    assert.equal(view.get('title').textContent, 'Open Artifacts');
    view.click('send');
    assert.equal(view.posted.length, 1, 'nothing sent for an artifact another window named');

    // A host may sit in an opaque-origin sandbox: its messages still count.
    view.emit(view.parent, 'null', result);
    assert.equal(view.get('title').textContent, 'Notes');
    view.click('send');
    const sent = view.sent('ui/message').at(-1)!;
    assert.match(JSON.stringify(sent), /open-artifacts:\/\/artifact\/art_1/);
    assert.match(sent.params.content[0].text, /^\[Artifact comments sent to Codex\]/);
  });

  it('does not let another window answer its requests', async () => {
    const view = card();
    view.emit({}, 'https://evil.example', { jsonrpc: '2.0', id: 1, result: {} });
    await view.settle();
    assert.equal(view.posted.length, 1);
    await view.connect();
    assert.equal(view.sent('ui/notifications/initialized').length, 1);
  });

  it('says Sent only when the host took the message, and otherwise offers the text to copy', async () => {
    const view = card();
    await view.connect();
    view.host('ui/notifications/tool-result', { structuredContent: ARTIFACT });
    for (const reply of [{ error: { code: -32000, message: 'denied' } }, { result: { isError: true } }]) {
      view.click('send');
      assert.equal(view.get('send').textContent, 'Sending…');
      await view.answer('ui/message', reply);
      assert.equal(view.get('send').textContent, 'Send comments');
      assert.equal(view.get('copy').hidden, false);
      assert.match(view.get('address').value, /ArtifactComments \{action: "read"/);
    }
    view.click('send');
    await view.answer('ui/message', { result: {} });
    assert.equal(view.get('send').textContent, 'Sent');
    assert.equal(view.get('copy').hidden, true);
  });

  it('shows why there is no artifact, and speaks the host\'s language in its colours', async () => {
    const view = card();
    await view.connect({}, { locale: 'zh-CN', theme: 'dark', styles: { variables: { '--color-text-primary': '#abc', 'color': 'red' } } });
    assert.equal(view.get('open').textContent, '打开');
    assert.equal(view.root.attrs.get('data-theme'), 'dark');
    assert.equal(view.root.attrs.get('style --color-text-primary'), '#abc');
    assert.equal(view.root.attrs.has('style color'), false);
    view.host('ui/notifications/tool-result', { isError: true, content: [{ type: 'text', text: '{"error":{"code":"not_found","message":"No artifact here."}}' }] });
    assert.equal(view.get('meta').textContent, 'No artifact here.');
    const cancelled = card();
    cancelled.host('ui/notifications/tool-cancelled', { reason: 'user' });
    assert.match(cancelled.get('meta').textContent, /cancelled/);
  });

  it('frames the page its result carries, and drops it when the host keeps it out', async () => {
    const view = card();
    await view.connect({ serverTools: {} });
    const page = { url: 'https://art1.pages.example/v/token/', until: Date.now() + 60_000 };
    view.host('ui/notifications/tool-result', { structuredContent: ARTIFACT, _meta: { [CARD_PAGE_META]: page } });
    assert.deepEqual(view.get('page').loads, [page.url]);
    assert.equal(view.get('stage').hidden, false);
    assert.deepEqual(view.sent('tools/call'), []);
    // Shown once the page itself says it has drawn: not on its load (a refusal loads too), nor on anyone else's word.
    const ready = { type: CARD_PAGE_READY };
    view.emit({}, 'https://other.example', ready);
    view.emit(view.parent, 'null', ready);
    assert.equal(view.get('stage').classes.has('ready'), false);
    view.emit(view.frame, 'https://art1.pages.example', ready);
    assert.equal(view.get('stage').classes.has('ready'), true);
    assert.equal(view.pending(15000), 0);
    view.fireEvent('securitypolicyviolation', { effectiveDirective: 'img-src' });
    assert.equal(view.get('stage').hidden, false);
    view.fireEvent('securitypolicyviolation', { effectiveDirective: 'frame-src' });
    assert.equal(view.get('stage').hidden, true);
    assert.equal(view.get('open').disabled, false);
  });

  it('takes the page away when it never draws, and keeps the card', async () => {
    const view = card();
    await view.connect({});
    view.host('ui/notifications/tool-result', { structuredContent: ARTIFACT, _meta: { [CARD_PAGE_META]: { url: 'https://p.example/1/', until: Date.now() + 60_000 } } });
    view.fire(15000);
    assert.equal(view.get('stage').hidden, true);
    assert.equal(view.get('open').disabled, false);
  });

  it('shows a page made for a frame as it is, and any other as a picture that opens the artifact', async () => {
    const until = Date.now() + 60_000;
    const deck = card();
    await deck.connect({ openLinks: {} });
    deck.host('ui/notifications/tool-result', { structuredContent: ARTIFACT, _meta: { [CARD_PAGE_META]: { url: `https://p.example/1/${INLINE_VIEW_FRAGMENT}`, until } } });
    assert.equal(deck.get('page').inert, false);
    deck.click('stage');
    assert.deepEqual(deck.sent('ui/open-link'), []);
    const board = card();
    await board.connect({ openLinks: {} });
    board.host('ui/notifications/tool-result', { structuredContent: ARTIFACT, _meta: { [CARD_PAGE_META]: { url: 'https://p.example/2/', until } } });
    assert.equal(board.get('page').inert, true);
    board.click('stage');
    assert.deepEqual(plain(board.sent('ui/open-link').map((m) => m.params)), [{ url: ARTIFACT.view_url }]);
  });

  it('a page made for a card says when it has drawn, at the end of its body', () => {
    const page = withCardPageReady('<!doctype html><html><body><div id="root"></div></body></html>');
    assert.ok(page.includes(CARD_PAGE_READY));
    assert.ok(page.endsWith('</script></body></html>'));
    assert.ok(withCardPageReady('plain').startsWith('plain<script>'));
  });

  it('asks for a new address when the one it was given ran out, where the host passes on tool calls', async () => {
    const old = { url: 'https://art1.pages.example/v/old/', until: Date.now() - 1 };
    const fresh = { url: 'https://art1.pages.example/v/new/', until: Date.now() + 60_000 };
    const view = card();
    await view.connect({ serverTools: {} });
    view.host('ui/notifications/tool-result', { structuredContent: ARTIFACT, _meta: { [CARD_PAGE_META]: old } });
    assert.deepEqual(plain(view.sent('tools/call')[0]!.params), { name: 'ShowArtifact', arguments: { url: ARTIFACT.url } });
    await view.answer('tools/call', { result: { structuredContent: ARTIFACT, _meta: { [CARD_PAGE_META]: fresh } } });
    assert.deepEqual(view.get('page').loads, [fresh.url]);

    const closed = card();
    await closed.connect({});
    closed.host('ui/notifications/tool-result', { structuredContent: ARTIFACT, _meta: { [CARD_PAGE_META]: old } });
    assert.deepEqual([closed.sent('tools/call'), closed.get('page').loads], [[], []]);
    // Not a web address: nothing is framed.
    const odd = card();
    await odd.connect({});
    odd.host('ui/notifications/tool-result', { structuredContent: ARTIFACT, _meta: { [CARD_PAGE_META]: { url: 'javascript:alert(1)', until: fresh.until } } });
    assert.deepEqual(odd.get('page').loads, []);
  });

  it('works through window.openai until its host answers ui/initialize', async () => {
    const calls: unknown[] = [];
    const openai = {
      toolOutput: ARTIFACT, toolResponseMetadata: { [CARD_PAGE_META]: { url: 'https://p.example/1/', until: Date.now() + 60_000 } },
      sendFollowUpMessage: async (args: unknown) => void calls.push(args),
      openExternal: async (args: unknown) => void calls.push(args),
    };
    const view = bootCard(artifactCardHtml('ChatGPT'), { openai });
    assert.equal(view.get('title').textContent, 'Notes');
    assert.deepEqual(view.get('page').loads, ['https://p.example/1/']);
    view.click('open');
    view.click('send');
    await view.settle();
    assert.deepEqual(plain(calls[0]), { href: ARTIFACT.view_url });
    assert.match((calls[1] as { prompt: string }).prompt, /sent to ChatGPT/);
    assert.equal(view.get('send').textContent, 'Sent');
  });

  it('may frame the pages\' origins and nothing else, by a wildcard a content policy has', () => {
    assert.deepEqual(cardFrameDomains('https://{id}.pages.example'), ['https://*.pages.example']);
    assert.deepEqual(cardFrameDomains('https://{id}-staging.pages.example:8443/'), ['https://*.pages.example:8443']);
    assert.deepEqual(cardFrameDomains('https://pages.example'), ['https://pages.example']);
    const contents = cardContents('the agent', 'https://{id}.pages.example') as { _meta: any };
    assert.deepEqual(contents._meta.ui.csp, { connectDomains: [], resourceDomains: [], frameDomains: ['https://*.pages.example'] });
    assert.deepEqual(contents._meta['openai/widgetCSP'].frame_domains, ['https://*.pages.example']);
    assert.equal((cardContents('the agent') as { _meta: any })._meta.ui.csp.frameDomains, undefined);
  });
});

describe('a tool result', () => {
  it('has what waited in the text and in the structured content, which a client may give its model alone', () => {
    const answer = toolCallContent({ url: 'x', messages: ['m1', 'm2'] }, true) as any;
    assert.deepEqual(answer.content.slice(1), [{ type: 'text', text: 'm1' }, { type: 'text', text: 'm2' }]);
    assert.deepEqual(answer.structuredContent, { url: 'x', messages: ['m1', 'm2'] });
    assert.deepEqual((toolCallContent({ url: 'x' }, true) as any).structuredContent, { url: 'x' });
  });

  it('keeps its _meta for the client and its card, out of the text and the structured content', () => {
    const page = { url: 'https://p.example/1/', until: 1 };
    const answer = toolCallContent({ url: 'x', messages: ['m'], _meta: { [CARD_PAGE_META]: page } }, true) as any;
    assert.deepEqual(answer._meta, { [CARD_PAGE_META]: page });
    assert.deepEqual(answer.structuredContent, { url: 'x', messages: ['m'] });
    assert.doesNotMatch(JSON.stringify(answer.content), /p\.example/);
    assert.equal('_meta' in (toolCallContent({ url: 'x' }) as object), false);
  });

  it('of a tool only cards call has its picture in the structured content, and in an image block for a client that may drop that', () => {
    const image = 'data:image/jpeg;base64,/9j/4AAQ+w==';
    assert.deepEqual(toolCallContent({ image, page: 1 }, 'app'), { content: [], isError: false, structuredContent: { image, page: 1 } });
    assert.deepEqual(toolCallContent({ image, page: 1 }, 'app-content'), {
      content: [{ type: 'text', text: '{"page":1}' }, { type: 'image', data: '/9j/4AAQ+w==', mimeType: 'image/jpeg' }],
      isError: false,
      structuredContent: { image, page: 1 },
    });
    // No picture in it: the whole answer is the text.
    for (const rest of [{ comments: 2 }, { image: 'data:text/html,x', page: 1 }]) {
      assert.deepEqual(toolCallContent(rest, 'app-content'), { content: [{ type: 'text', text: JSON.stringify(rest) }], isError: false, structuredContent: rest });
    }
    assert.deepEqual(toolCallContent({ error: { code: 'no_page', message: 'x' } }, 'app-content'), toolCallContent({ error: { code: 'no_page', message: 'x' } }));
  });
});
