import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ShareView, ShellBoot } from '@openartifactsai/protocol';
import {
  accessRequest,
  addMembersRequest,
  applyCloudChange,
  cloudAgentBadge,
  cloudAskLine,
  cloudGoOn, cloudSentLine,
  syncsLater,
  homeBootOf,
  isCloud,
  latestDetailReader,
  isCloudShared,
  mayAsk,
  mayComment,
  mayEdit,
  mayExport,
  memberIdOf,
  memberRoleRequest,
  fieldKinds,
  memberOff,
  parseMember,
  parseMembers,
  peopleFieldWords,
  peopleKindsOf,
  roleOf,
  settingRequest,
  showsRoleLinks,
  signInHref,
  sortedMembers,
} from '../src/lib/cloud.ts';
import { translate } from '../src/lib/i18n.ts';
import { deliveryOf, isShared } from '../src/shell/model.ts';

const CLOUD = { user: { id: 'u1', name: 'Ada' }, role: 'viewer' as const, appOrigin: 'https://oa.example', signInUrl: '/auth/sign-in', signOutUrl: '/auth/sign-out' };

function view(cloud?: Partial<NonNullable<ShareView['cloud']>>): ShareView {
  return {
    lan: false,
    links: { editor: { on: false }, commenter: { on: true, url: 'https://oa.example/l/c' }, viewer: { on: false } },
    cloud: {
      url: 'https://oa.example/a/art_x',
      access: 'restricted',
      owner: { id: 'u0', name: 'Owner' },
      members: [{ id: 'user:u1', kind: 'user', label: 'Ada', role: 'viewer' }],
      canManage: true,
      settings: { viewersCanExport: false, editorsCanAskAgent: true },
      ...cloud,
    },
  };
}

describe('cloud mode', () => {
  it('is data: a boot with cloud', () => {
    assert.equal(isCloud(null), false);
    assert.equal(isCloud({}), false);
    assert.equal(isCloud({ cloud: CLOUD }), true);
  });

  it('reads the home boot defensively', () => {
    assert.deepEqual(homeBootOf(null), {});
    assert.deepEqual(homeBootOf({ cloud: 'x' }), {});
    assert.deepEqual(homeBootOf({ cloud: { user: null, signInUrl: '/in' } }), {});
    const { role: _role, ...home } = CLOUD;
    assert.deepEqual(homeBootOf({ cloud: home }), { cloud: home });
    assert.deepEqual(homeBootOf({ cloud: { ...home, user: { name: 1 } } }).cloud?.user, null);
  });

  it('builds the sign-in address with return_to', () => {
    assert.equal(signInHref('/auth/sign-in', '/a/art_x?tab=t', 'https://oa.example'), '/auth/sign-in?return_to=%2Fa%2Fart_x%3Ftab%3Dt');
    assert.equal(signInHref('/auth/sign-in?return_to=%2Fa%2Fy', '/a/art_x', 'https://oa.example'), '/auth/sign-in?return_to=%2Fa%2Fy');
    assert.equal(signInHref('https://idp.example/in', '/a/x', 'https://oa.example'), 'https://idp.example/in?return_to=%2Fa%2Fx');
    // Never a protocol-relative return address.
    assert.equal(signInHref('/in', '//evil.example', 'https://oa.example'), '/in');
  });

  it('signing in from an artifact comes back to the place being read', () => {
    const from = (place: string, at = '/auth/sign-in?return_to=%2Fa%2Fart_x') => new URL(signInHref(at, '/a/art_x', 'https://oa.example', place), 'https://oa.example').searchParams.get('return_to');
    assert.equal(from('#page=2'), '/a/art_x#page=2');
    assert.equal(from('#page=2', '/auth/sign-in'), '/a/art_x#page=2');
    assert.equal(from(''), '/a/art_x');
    assert.equal(from('#'), '/a/art_x');
    // The host's own place stays; one it would refuse the whole address for is left out.
    assert.equal(from('#page=2', '/auth/sign-in?return_to=%2Fa%2Fart_x%23top'), '/a/art_x#top');
    assert.equal(from('#a\\b'), '/a/art_x');
    assert.equal(from(`#${'a'.repeat(3000)}`), '/a/art_x');
  });
});

describe('roles', () => {
  const boot = (extra: Partial<ShellBoot>): Pick<ShellBoot, 'typeServer' | 'cloud'> => extra;
  it('comes from the cloud, else the type server, else the owner', () => {
    assert.equal(roleOf(null), 'owner');
    assert.equal(roleOf(boot({})), 'owner');
    assert.equal(roleOf(boot({ typeServer: { role: 'commenter' } })), 'commenter');
    assert.equal(roleOf(boot({ cloud: { ...CLOUD, role: 'editor' }, typeServer: { role: 'viewer' } })), 'editor');
  });

  it('decides what each role may do', () => {
    assert.deepEqual(['owner', 'editor', 'commenter', 'viewer'].map((r) => mayEdit(r as 'owner')), [true, true, false, false]);
    assert.deepEqual(['owner', 'editor', 'commenter', 'viewer'].map((r) => mayComment(r as 'owner')), [true, true, true, false]);
    assert.equal(mayAsk('owner', { editorsCanAskAgent: false }), true);
    assert.equal(mayAsk('editor'), true);
    assert.equal(mayAsk('editor', { editorsCanAskAgent: false }), false);
    assert.equal(mayAsk('commenter'), false);
    assert.equal(mayAsk('viewer'), false);
    assert.equal(mayExport('commenter'), true);
    assert.equal(mayExport('viewer'), false);
    assert.equal(mayExport('viewer', { viewersCanExport: true }), true);
  });
});

describe('members', () => {
  it('parses an address or a domain', () => {
    assert.deepEqual(parseMember(' Ada@Example.COM '), { id: 'email:ada@example.com', kind: 'email', label: 'ada@example.com' });
    assert.deepEqual(parseMember('@example.co.uk'), { id: 'domain:example.co.uk', kind: 'domain', label: '@example.co.uk' });
    assert.deepEqual(parseMember('<bo@x.io>'), { id: 'email:bo@x.io', kind: 'email', label: 'bo@x.io' });
    for (const bad of ['', 'ada', 'ada@', '@', '@localhost', 'a@b', 'a b@c.d', '@-x.com', 'example.com']) assert.equal(parseMember(bad), null, bad);
  });

  it('parses a list, once each, and names the rest', () => {
    assert.deepEqual(parseMembers('a@x.io, A@x.io;@x.io  nope'), {
      members: [
        { id: 'email:a@x.io', kind: 'email', label: 'a@x.io' },
        { id: 'domain:x.io', kind: 'domain', label: '@x.io' },
      ],
      invalid: ['nope'],
      refused: [],
    });
  });

  it('takes only the kinds the site shares with: the others are refused before anything is asked of it', () => {
    assert.deepEqual(parseMembers('a@x.io @x.io', ['email']), {
      members: [{ id: 'email:a@x.io', kind: 'email', label: 'a@x.io' }],
      invalid: [],
      refused: ['@x.io'],
    });
    assert.deepEqual(parseMembers('a@x.io @x.io', ['domain']).refused, ['a@x.io']);
    assert.deepEqual(parseMembers('a@x.io', []).refused, ['a@x.io']);
  });

  it('reads the kinds a site allows: absent is every kind, a list is that list, in order', () => {
    assert.deepEqual(peopleKindsOf(undefined), ['email', 'domain', 'group']);
    assert.deepEqual(peopleKindsOf(['group', 'email', 'friends']), ['email', 'group']);
    assert.deepEqual(peopleKindsOf([]), []);
    assert.equal(fieldKinds(['email', 'domain', 'group']), 'both');
    assert.equal(fieldKinds(['email', 'group']), 'email');
    assert.equal(fieldKinds(['domain']), 'domain');
    assert.equal(fieldKinds(['group']), 'none');
    assert.deepEqual(peopleFieldWords('email'), { placeholder: 'addPeoplePlaceholderEmail', hint: 'peopleOnlyEmail', invalid: 'addInvalidEmail', refused: 'addRefusedEmailOnly' });
    assert.equal(peopleFieldWords('both').hint, null);
    assert.equal(translate('en', 'peopleOnlyEmail'), 'This site shares with people by email address only.');
  });

  it('a member of a kind the site no longer shares with has no access; a person found by account counts as email', () => {
    assert.equal(memberOff({ kind: 'domain' }, ['email']), 'memberOffDomain');
    assert.equal(memberOff({ kind: 'group' }, ['email']), 'memberOffGroup');
    assert.equal(memberOff({ kind: 'user' }, ['email']), null);
    assert.equal(memberOff({ kind: 'user' }, ['domain']), 'memberOffEmail');
    assert.equal(memberOff({ kind: 'email' }, ['email', 'domain', 'group']), null);
  });

  it('reads member ids', () => {
    assert.deepEqual(memberIdOf('user:u1'), { kind: 'user', value: 'u1' });
    assert.deepEqual(memberIdOf('email:a@x.io'), { kind: 'email', value: 'a@x.io' });
    assert.deepEqual(memberIdOf('domain:x.io'), { kind: 'domain', value: 'x.io' });
    assert.deepEqual(memberIdOf('group:github:acme/devs'), { kind: 'group', value: 'github:acme/devs' });
    for (const bad of ['user', 'user:', ':u1', 'group:devs', 'group::x', 'link:abc']) assert.equal(memberIdOf(bad), null, bad);
  });
});

describe('share requests', () => {
  it('build the cloud parts of ShareRequest', () => {
    assert.deepEqual(addMembersRequest(parseMembers('a@x.io @y.io').members, 'commenter'), { members: { 'email:a@x.io': 'commenter', 'domain:y.io': 'commenter' } });
    assert.deepEqual(memberRoleRequest('user:u1', 'editor'), { members: { 'user:u1': 'editor' } });
    assert.deepEqual(memberRoleRequest('user:u1', null), { members: { 'user:u1': null } });
    assert.deepEqual(accessRequest('public'), { access: 'public' });
    assert.deepEqual(settingRequest('viewersCanExport', true), { settings: { viewersCanExport: true } });
  });

  it('show role links only past restricted', () => {
    assert.equal(showsRoleLinks('restricted'), false);
    assert.equal(showsRoleLinks('link'), true);
    assert.equal(showsRoleLinks('public'), true);
  });

  it('apply at once: roles, removal, new addresses as pending, access, settings, links', () => {
    const before = view();
    const after = applyCloudChange(before, {
      members: { 'user:u1': 'editor', 'email:b@x.io': 'viewer', 'domain:x.io': 'commenter', 'user:unknown': 'viewer' },
      access: 'link',
      settings: { viewersCanExport: true },
      links: { editor: true },
    });
    assert.deepEqual(after.cloud?.members, [
      { id: 'user:u1', kind: 'user', label: 'Ada', role: 'editor' },
      { id: 'email:b@x.io', kind: 'email', label: 'b@x.io', role: 'viewer', pending: true },
      { id: 'domain:x.io', kind: 'domain', label: '@x.io', role: 'commenter', pending: false },
    ]);
    assert.equal(after.cloud?.access, 'link');
    assert.deepEqual(after.cloud?.settings, { viewersCanExport: true, editorsCanAskAgent: true });
    assert.deepEqual(after.links.editor, { on: true });
    assert.equal(before.cloud?.members.length, 1, 'the old view is untouched');
    assert.deepEqual(applyCloudChange(after, { members: { 'user:u1': null } }).cloud?.members.map((m) => m.id), ['email:b@x.io', 'domain:x.io']);
    const local: ShareView = { lan: false, links: {} };
    assert.equal(applyCloudChange(local, { access: 'public' }), local);
  });

  it('shows the exact group and provider while a share change is pending', () => {
    const choice = { id: 'group:plugin:teams:role:admin', label: 'role:admin', provider: 'plugin:teams' };
    const before = view({ members: [], groups: [choice] });
    const changed = applyCloudChange(before, memberRoleRequest(choice.id, 'viewer'));
    assert.deepEqual(changed.cloud?.members, [{ ...choice, kind: 'group', role: 'viewer' }]);
  });

  it('marks the Share button shared once anyone is named or access is open', () => {
    assert.equal(isCloudShared({ access: 'restricted', members: [] }), false);
    assert.equal(isCloudShared({ access: 'link', members: [] }), true);
    assert.equal(isCloudShared({ access: 'link', members: [], shared: false }), false);
    assert.equal(isCloudShared({ access: 'restricted', members: [], shared: true }), true);
    assert.equal(isShared(view({ members: [] }), {}, null), false);
    assert.equal(isShared(view(), {}, null), true);
    assert.equal(isShared(view({ members: [], access: 'public' }), {}, { shared: false }), true);
  });
});

describe("the Ask pane on a cloud host", () => {
  const words = (said: { key: Parameters<typeof translate>[1]; vars?: Record<string, string | number> }, lang: 'en' | 'zh-CN' = 'en') => translate(lang, said.key, said.vars);

  it("says whether the owner's agent gets a request now, later, or not until one is connected", () => {
    assert.equal(words(cloudAskLine({ state: 'online', name: 'MacBook' }, true)), 'MacBook is connected: it gets this now.');
    assert.equal(words(cloudAskLine({ state: 'offline', name: 'MacBook' }, false)), 'MacBook will get this when its computer is back online.');
    assert.equal(words(cloudAskLine({ state: 'mcp', name: 'Claude' }, true)), 'Claude will see this the next time it works on the artifact.');
    assert.equal(words(cloudAskLine({ state: 'none', name: 'Agent' }, true)), 'No agent is connected to this site for you. Connect a computer or an MCP client; the request waits until then.');
    // An editor asks the owner's agent: "for you" is not theirs to fix.
    assert.equal(words(cloudAskLine({ state: 'none', name: 'Agent' }, false)), 'The owner has no agent connected to this site. The request waits until they connect one.');
    assert.equal(words(cloudAskLine({ state: 'online', name: 'MacBook' }, true), 'zh-CN'), 'MacBook 已连接：它现在就会收到。');
  });

  it("follows the host's answer once sent: delivered when the computer is connected, else waiting", () => {
    assert.equal(deliveryOf('link', 'delivered'), 'delivered');
    assert.equal(deliveryOf('link', 'inbox'), 'inbox');
    assert.equal(deliveryOf('link'), 'inbox');
    assert.equal(words(cloudSentLine('delivered', { state: 'online', name: 'MacBook' })), 'Delivered: MacBook has it now.');
    // The computer went away between the pane's last word and the send: the answer wins.
    assert.equal(words(cloudSentLine('inbox', { state: 'online', name: 'MacBook' })), 'Sent. MacBook will get it when its computer is back online.');
    assert.equal(words(cloudSentLine('inbox', { state: 'mcp', name: 'Claude' })), 'Sent. Claude will see it the next time it works on the artifact.');
    assert.equal(words(cloudSentLine('inbox', { state: 'none', name: 'Agent' })), 'Sent. It waits until an agent is connected.');
  });

  it("says when the owner's computer last synced, where it keeps its own copy, and what is sent goes with the next sync", () => {
    const hours = (n: number): string => new Date(Date.now() - n * 3600_000).toISOString();
    const away = { state: 'offline', name: 'MacBook', syncedAt: hours(2) } as const;
    assert.equal(words(cloudAskLine(away, true)), 'Synced with your computer 2 hours ago. What you send is delivered at the next sync.');
    assert.equal(words(cloudAskLine(away, false, 'Mei')), 'Synced with Mei’s computer 2 hours ago. What you send is delivered at the next sync.');
    assert.equal(words(cloudAskLine(away, false, '  ')), 'Synced with the owner’s computer 2 hours ago. What you send is delivered at the next sync.');
    assert.equal(words(cloudSentLine('inbox', away)), 'Sent. It is delivered at the next sync. The last one was 2 hours ago.');
    // One that is connected gets it now, whatever it says of a sync.
    assert.equal(syncsLater({ ...away, state: 'online' }), false);
    assert.equal(words(cloudAskLine({ ...away, state: 'online' }, false, 'Mei')), 'MacBook is connected: it gets this now.');
    assert.equal(syncsLater({ state: 'offline', name: 'MacBook' }), false);
  });

  // 2026-12-25: a connected computer whose session had been closed was shown as an agent that has the request now.
  it('does not promise a session that sleeps: it says the next turn, or that no session has the artifact', () => {
    const asleep = { state: 'online', name: 'Claude', wakesIdle: false } as const;
    const unowned = { state: 'online', name: 'Claude', unowned: true } as const;
    for (const lang of ['en', 'zh-CN'] as const) {
      const now = words(cloudAskLine({ state: 'online', name: 'Claude' }, true), lang);
      const lines = [words(cloudAskLine(asleep, true), lang), words(cloudAskLine(unowned, true), lang)];
      const sent = [words(cloudSentLine('delivered', asleep), lang), words(cloudSentLine('delivered', unowned), lang)];
      assert.equal(new Set([now, ...lines]).size, 3, lines.join(' | '));
      assert.equal(new Set([words(cloudSentLine('delivered', { state: 'online', name: 'Claude' }), lang), ...sent]).size, 3, sent.join(' | '));
    }
  });

  it('gives the owner the ways to go on that their computer said it has, while the agent sleeps', () => {
    const asleep = { state: 'online', name: 'Claude', wakesIdle: false, opens: true, newIn: 'Claude Desktop' } as const;
    assert.deepEqual(cloudGoOn(asleep, true), { opens: true, newIn: 'Claude Desktop' });
    assert.equal(cloudGoOn(asleep, false), null);
    assert.equal(cloudGoOn({ ...asleep, wakesIdle: undefined }, true), null);
    assert.equal(cloudGoOn({ ...asleep, state: 'offline' }, true), null);
    assert.equal(cloudGoOn({ state: 'online', name: 'Claude', wakesIdle: false }, true), null, 'an older computer opens nothing');
    assert.equal(cloudGoOn(null, true), null);
  });

  it('draws the dot from the agent', () => {
    assert.equal(cloudAgentBadge({ state: 'online', name: 'a' }), 'idle');
    assert.equal(cloudAgentBadge({ state: 'offline', name: 'a' }), 'offline');
    assert.equal(cloudAgentBadge({ state: 'mcp', name: 'a' }), 'offline');
    assert.equal(cloudAgentBadge({ state: 'none', name: 'a' }), 'none');
    assert.equal(cloudAgentBadge(null), 'none');
  });

  it('has every word in English and Chinese', () => {
    const keys = ['askCloudOnline', 'askCloudOffline', 'askCloudMcp', 'askCloudNone', 'askCloudNoneOther', 'sentCloudDelivered', 'sentCloudOffline', 'sentCloudMcp', 'sentCloudNone', 'viaWaitingAgent', 'statusConnected', 'statusNoAgent'] as const;
    for (const key of keys) assert.notEqual(translate('zh-CN', key, { agent: 'A' }), translate('en', key, { agent: 'A' }), key);
  });
});

describe('overlapping permission checks', () => {
  for (const offline of [false, true]) {
    it(`does not reinstate a late grant after ${offline ? 'reconnect failed' : 'revocation'}`, async () => {
      const read = latestDetailReader<boolean>();
      const seen: boolean[] = [];
      const show = (allowed: boolean) => { seen.push(allowed); };
      let grant!: (allowed: boolean) => void;
      const old = read(new Promise<boolean>((resolve) => { grant = resolve; }), show);
      const current = read(offline ? Promise.reject(new Error('offline')) : Promise.resolve(false), show);
      assert.equal(await current, offline ? null : false);
      grant(true);
      assert.equal(await old, offline ? null : false);
      assert.deepEqual(seen, offline ? [] : [false]);
    });
  }
});

describe('sortedMembers', () => {
  it('lists the oldest share first and one just added (no sharedAt) last, without changing the list it is given', () => {
    const members = [
      { id: 'user:b', sharedAt: '2026-03-02T00:00:00.000Z' },
      { id: 'email:new@example.com' },
      { id: 'user:owner', sharedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'domain:example.com', sharedAt: '2026-02-01T00:00:00.000Z' },
    ];
    assert.deepEqual(sortedMembers(members).map((m) => m.id), ['user:owner', 'domain:example.com', 'user:b', 'email:new@example.com']);
    assert.equal(members[0]!.id, 'user:b');
  });
});
