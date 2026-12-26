// What a person's two computers do with their copies of published artifacts, against a site (the Node host, or the
// product Worker): the cases `host-local-copies` and `cloudflare-local-copies` both run. The site is behind the relay of
// `linked-site.mjs`, so a case can count what is asked of it, take it away and lose an answer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { linkSynced } from '../../packages/protocol/src/link.ts';
import { inFrame, writeNote } from './host-page.mjs';
import { until } from './http.mjs';
import { startComputer } from './linked-site.mjs';
import { repoRoot } from './target.mjs';

const T = { timeout: 240000 };
const IGNORE = [/favicon\.ico/, /fonts\.g/, /Failed to load resource/, /ERR_/];
const sample = (...at) => path.join(repoRoot, 'test-artifacts', ...at);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const slide = id => `project/slides/${id}.html`;

/** The files of an artifact's folder that travel, with their contents' hashes. */
function filesOf(folder) {
  const files = {};
  const walk = rel => {
    for (const entry of fs.readdirSync(path.join(folder, rel), { withFileTypes: true })) {
      const at = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(at);
      else if (linkSynced(at)) files[at] = createHash('sha256').update(fs.readFileSync(path.join(folder, at))).digest('hex');
    }
  };
  walk('');
  return files;
}

function edit(folder, file, from, to) {
  const at = path.join(folder, file);
  const was = fs.readFileSync(at, 'utf8');
  assert.ok(was.includes(from), `${file} has no "${from}"`);
  fs.writeFileSync(at, was.replace(from, to));
}

/** Two computers of one person that sync when asked, linked to `site` in the browser that is signed in there. */
export async function startTwoComputers({ root, site, owner }) {
  const computers = [];
  for (const name of ['desk', 'laptop']) {
    const at = path.join(root, name);
    fs.mkdirSync(at, { recursive: true });
    const env = { OPEN_ARTIFACTS_LINK_RESCAN_MS: '250', OPEN_ARTIFACTS_SYNC_QUIET_MS: '600', OPEN_ARTIFACTS_LINK_RETRY_MS: '200' };
    const computer = await startComputer({ root: at, session: `e2e-${name}`, env });
    computers.push(computer);
    await computer.ok(['config', 'set', 'sharing.sync', 'manual']);
    await computer.link(site, owner);
  }
  return computers;
}

/** The cases. `ctx` has `site`, `owner` (its browser), `desk` and `laptop`. */
export function localCopyCases(it, ctx) {
  const url = id => `${ctx.site.app}/a/${id}`;
  /** `sync --json` of one artifact: its exit code and its one answer. */
  const sync = async (computer, id, ...args) => {
    const { code, stdout, stderr } = await computer.cli(['sync', id, ...args, '--json']);
    assert.ok(stdout.trim().startsWith('{'), `sync printed no answer: ${stdout}${stderr}\n${computer.log().slice(-1500)}`);
    return { code, ...JSON.parse(stdout).artifacts[0] };
  };
  const synced = async (computer, id, ...args) => {
    const done = await sync(computer, id, ...args);
    assert.equal(done.status?.state, 'synced', JSON.stringify(done));
    assert.equal(done.code, 0);
    return done;
  };
  /** Brings an artifact to a computer by its address on the site; its folder there. */
  const pulled = async (computer, id) => {
    assert.equal(JSON.parse(await computer.ok(['pull', url(id), '--json'])).id, id);
    return (await computer.view(id)).root;
  };
  /** The deck of `sample`, published by the desk and pulled by the laptop. */
  const deckOnBoth = async name => {
    const { id, folder } = await ctx.desk.adopt(sample('slides', 'ferry'), 'slides', name);
    await ctx.desk.ok(['publish', folder]);
    await synced(ctx.desk, id);
    const there = await pulled(ctx.laptop, id);
    assert.ok(there && fs.existsSync(path.join(there, slide('route'))), `the laptop has no copy: ${there}\n${ctx.laptop.log().slice(-1500)}`);
    await synced(ctx.laptop, id);
    assert.deepEqual(filesOf(there), filesOf(folder), 'the copy differs from the original');
    return { id, folder, there };
  };
  /** Whether every one of `words` is in what the framed page of a tab holds, within half a minute. */
  const shows = (page, ...words) =>
    until(async () => {
      const text = (await page.evaluateAll('window !== top ? document.documentElement.textContent : undefined').catch(() => [])).filter(Boolean).join('\n');
      return words.every(word => text.includes(word));
    }, 30000, 300);
  /** Nothing is asked of the site for `ms`, once what is under way has ended; and no event stream is open. */
  const quiet = async (ms, what) => {
    const { relay } = ctx.site;
    let had = -1;
    assert.ok(await until(async () => ((had = relay.requests.length), await sleep(1500), relay.requests.length === had && relay.streams() === 0), 30000), `${what}: not quiet: ${relay.requests.slice(-10)}, ${relay.streams()} streams`);
    had = relay.requests.length;
    await sleep(ms);
    assert.deepEqual(relay.requests.slice(had), [], `${what}: requests while nothing happened`);
    assert.equal(relay.streams(), 0, `${what}: an event stream is open`);
  };

  it('a published deck stays on its computer: an idle copy asks the site nothing, edits stay here until a sync, and one request says that nothing is new', T, async () => {
    const { desk, laptop, site } = ctx;
    const { id, folder, there } = await deckOnBoth('idle-deck');
    // It opens here, at this computer's address.
    const page = await fetch(`${desk.url}/a/${id}`, { redirect: 'manual' });
    assert.equal(page.status, 200, `the local page answers ${page.status} ${page.headers.get('location')}`);
    await quiet(5000, 'idle copies on two computers');

    edit(folder, slide('boarding'), 'Meet at the blue gate', 'Meet at the green gate');
    await quiet(3000, 'an edit with sharing.sync manual');
    const had = site.relay.requests.length;
    const nothing = await synced(laptop, id);
    assert.deepEqual([nothing.sent, nothing.received, nothing.merged], [[], [], []]);
    assert.deepEqual(site.relay.requests.slice(had), ['changes'], 'a sync with nothing new costs more than one request');

    assert.deepEqual((await synced(desk, id)).sent, [slide('boarding')]);
    assert.deepEqual((await synced(laptop, id)).received, [slide('boarding')]);
    assert.deepEqual(filesOf(there), filesOf(folder));
  });

  it('two computers edit a deck while the site is away: all of it is there on both after they sync', T, async () => {
    const { desk, laptop, site } = ctx;
    const { id, folder, there } = await deckOnBoth('away-deck');
    site.relay.cut();
    edit(folder, slide('boarding'), 'Meet at the blue gate', 'Meet at the red gate');
    edit(folder, 'project/deck.json', 'Crossing the bay', 'Across the bay');
    edit(there, slide('timetable'), '</section>', '<p class="foot">Written on the laptop</p></section>');
    edit(there, 'project/deck.json', 'The evening ferry', 'The late ferry');
    const away = await sync(desk, id);
    assert.deepEqual([away.code, away.status.state], [1, 'offline'], JSON.stringify(away));
    assert.equal(away.status.changes, 2);
    site.relay.mend();

    const first = await synced(laptop, id);
    assert.deepEqual([...first.sent].sort(), ['project/deck.json', slide('timetable')]);
    const second = await synced(desk, id);
    assert.deepEqual([second.received, second.merged], [[slide('timetable')], ['project/deck.json']], JSON.stringify(second));
    await synced(laptop, id);
    assert.deepEqual(filesOf(there), filesOf(folder));
    const deck = JSON.parse(fs.readFileSync(path.join(there, 'project', 'deck.json'), 'utf8'));
    assert.deepEqual([deck.title, deck.sections.crossing.description], ['The late ferry', 'Across the bay']);
    assert.match(fs.readFileSync(path.join(there, slide('boarding')), 'utf8'), /Meet at the red gate/);
  });

  it('the same words changed on both computers wait for an answer; with both kept, the deck opens here and on the site with both slides', T, async () => {
    const { desk, laptop } = ctx;
    const { id, folder, there } = await deckOnBoth('both-deck');
    edit(folder, slide('boarding'), 'Meet at the blue gate', 'Meet at the desk gate');
    edit(folder, slide('route'), '</section>', '<p class="foot">Also from the desk</p></section>');
    edit(there, slide('boarding'), 'Meet at the blue gate', 'Meet at the laptop gate');
    await synced(laptop, id);
    const before = filesOf(folder);

    const waits = await sync(desk, id);
    assert.deepEqual([waits.code, waits.status.state], [1, 'conflict'], JSON.stringify(waits));
    assert.deepEqual(waits.status.conflicts.map(({ path: at, kind, offers }) => ({ at, kind, offers })), [{ at: slide('boarding'), kind: 'changed', offers: ['both', 'mine', 'site'] }]);
    assert.deepEqual(filesOf(folder), before, 'a file changed while the conflict waits');
    for (const [side, words] of [['base', 'blue gate'], ['local', 'desk gate'], ['site', 'laptop gate']]) {
      assert.match(fs.readFileSync(path.join(folder, waits.status.conflicts[0].files[side]), 'utf8'), new RegExp(words), side);
    }
    assert.deepEqual((await synced(laptop, id)).received, [], 'the desk sent something although a conflict waits');

    await synced(desk, id, '--both', slide('boarding'));
    await synced(laptop, id);
    assert.deepEqual(filesOf(there), filesOf(folder));
    const deck = JSON.parse(fs.readFileSync(path.join(folder, 'project', 'deck.json'), 'utf8'));
    assert.deepEqual(deck.order, ['route', 'boarding', 'boarding-2', 'timetable']);
    assert.ok(!fs.existsSync(path.join(folder, waits.status.conflicts[0].files.local)), 'the versions of a settled conflict are still there');

    // In the real editor, on this computer and on the site.
    for (const at of [`${desk.url}/a/${id}`, url(id)]) {
      const page = await ctx.owner.load(at, { ready: "document.querySelector('iframe')", timeout: 45000, ignore: IGNORE });
      assert.ok(await shows(page, 'desk gate', 'laptop gate'), `${at} does not show both slides`);
      await page.close();
    }
  });

  it('what a page of the site changed, and a comment for the agent, come with the next sync; the comment is handed over once', T, async () => {
    const { desk, laptop } = ctx;
    const { id, folder } = await desk.adopt(sample('whiteboard', 'elements'), 'whiteboard', 'commented-board');
    await desk.ok(['publish', folder]);
    await synced(desk, id);
    const there = await pulled(laptop, id);
    await desk.cli(['wait', '--timeout', '1']);

    const page = await ctx.owner.load(url(id), { ready: "location.hostname.endsWith('.content.localhost') && document.querySelector('#wb-e1')", timeout: 45000, ignore: IGNORE });
    assert.equal(await writeNote(page, 'from-site', 'Written on the site'), 200);
    const sent = await inFrame(
      page,
      `async (base) => {
        const post = (path, body) => fetch(base + '_api/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
        const created = await post('comments/create', { input: { anchor: '{"element":"e1"}', label: 'Note', text: 'Please make it blue' } });
        return created.status === 200 ? { ...(await post('comments/send', { threadId: created.body.thread.id })), thread: created.body.thread.id } : created;
      }`,
    );
    assert.equal(sent.status, 200, JSON.stringify(sent));
    // The site numbers a comment a moment after it is written.
    let done;
    const note = path.join(folder, 'db', 'elements', 'from-site.json');
    let delivered = 0;
    assert.ok(await until(async () => ((done = await synced(desk, id)), (delivered += done.delivered), delivered > 0 && fs.existsSync(note) && fs.existsSync(path.join(folder, 'comments.json'))), 30000, 1000), `not here after a sync: ${JSON.stringify(done)}`);
    assert.equal(delivered, 1);
    const waited = await desk.cli(['wait', '--timeout', '15000']);
    assert.match(waited.stdout, /Please make it blue/, waited.stdout + waited.stderr);

    // The agent answers here: its reply is on the site's page after a sync, and on the other computer, which is asked nothing.
    await desk.tool('comments', { action: 'reply', url: `open-artifacts://artifact/${id}`, thread_id: sent.thread, text: 'Done, it is blue now' });
    await synced(desk, id);
    const thread = () => inFrame(page, `async (base) => JSON.stringify(await (await fetch(base + '_api/comments')).json())`);
    assert.ok(await until(async () => /Done, it is blue now/.test((await thread()) ?? ''), 15000), `the reply is not on the site: ${await thread()}`);
    await page.close();
    let other;
    assert.ok(await until(async () => ((other = await synced(laptop, id)), /Done, it is blue now/.test(fs.readFileSync(path.join(there, 'comments.json'), 'utf8'))), 30000, 1000), `the laptop has no reply: ${JSON.stringify(other)}`);
    assert.deepEqual(filesOf(there), filesOf(folder));
  });

  it('an answer lost on the way, a killed daemon and a further edit of the same slide leave no conflict and lose nothing', T, async () => {
    const { desk, laptop, site } = ctx;
    const { id, folder, there } = await deckOnBoth('lost-deck');
    edit(folder, slide('boarding'), 'Meet at the blue gate', 'Meet at the first gate');
    const lost = site.relay.loseAnswer('files');
    const asked = desk.cli(['sync', id, '--json']);
    await lost;
    await desk.restart({ killed: true });
    await asked;
    // The site has the first edit; this computer never heard so, and goes on.
    edit(folder, slide('boarding'), 'Meet at the first gate', 'Meet at the second gate');
    const again = await synced(desk, id);
    assert.deepEqual(again.sent, [slide('boarding')], JSON.stringify(again));
    assert.deepEqual((await synced(laptop, id)).received, [slide('boarding')]);
    assert.match(fs.readFileSync(path.join(there, slide('boarding')), 'utf8'), /Meet at the second gate/);
    assert.deepEqual(filesOf(there), filesOf(folder));
  });

  it('edited on the site for a while, a deck follows at once over one stream; back on this computer, the site is asked nothing again', T, async () => {
    const { desk, site } = ctx;
    const { id, folder } = await deckOnBoth('live-deck');
    const live = await sync(desk, id, '--live');
    assert.deepEqual([live.code, live.status.mode], [0, 'live'], JSON.stringify(live));
    assert.ok(await until(() => site.relay.streams() === 1, 15000), `${site.relay.streams()} event streams`);
    const page = await ctx.owner.load(url(id), { ready: "document.querySelector('iframe')", timeout: 45000, ignore: IGNORE });
    edit(folder, slide('route'), '</section>', '<p class="foot">Written while live</p></section>');
    assert.ok(await shows(page, 'Written while live'), `the edit did not reach the site by itself\n${desk.log().slice(-1500)}`);
    await page.close();
    const local = await sync(desk, id, '--local');
    assert.deepEqual([local.code, local.status.mode, local.status.state], [0, 'local', 'synced'], JSON.stringify(local));
    await quiet(4000, 'back on this computer');
  });

  it('with sharing.sync auto an edit goes to the site by itself once the folder is quiet, and comes to the other computer when its page is opened', T, async () => {
    const { desk, laptop } = ctx;
    const { id, folder, there } = await deckOnBoth('auto-deck');
    for (const computer of [desk, laptop]) await computer.ok(['config', 'set', 'sharing.sync', 'auto']);
    try {
      edit(folder, slide('boarding'), 'Meet at the blue gate', 'Meet at the quiet gate');
      const onSite = await ctx.owner.load(url(id), { ready: "document.querySelector('iframe')", timeout: 45000, ignore: IGNORE });
      assert.ok(await shows(onSite, 'quiet gate'), `the edit did not go to the site by itself\n${desk.log().slice(-1500)}`);
      await onSite.close();
      const page = await ctx.owner.load(`${laptop.url}/a/${id}`, { ready: "document.querySelector('iframe')", timeout: 45000, ignore: IGNORE });
      assert.ok(await until(() => /quiet gate/.test(fs.readFileSync(path.join(there, slide('boarding')), 'utf8')), 30000), `opening the page did not bring the site's changes\n${laptop.log().slice(-1500)}`);
      await page.close();
      await quiet(4000, 'after syncs that started by themselves');
    } finally {
      for (const computer of [desk, laptop]) await computer.ok(['config', 'set', 'sharing.sync', 'manual']);
    }
  });
}
