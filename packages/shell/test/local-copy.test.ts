/** What the Shell says of a local copy of a published artifact, the answers to conflicts, and events against answers. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConflictChoice, ReplicaConflict, ReplicaState, ReplicaStatus } from '@openartifactsai/protocol';
import { t } from '../src/lib/i18n.ts';
import {
  answerRest,
  answersToSend,
  changedLines,
  choicesForRest,
  choicesOf,
  conflictName,
  conflictSaid,
  copyLine,
  copyProblem,
  EMPTY_COPY,
  fieldsInWords,
  isPlace,
  joinRequest,
  liveOnly,
  offersCopy,
  shownState,
  showsCopy,
  syncEnded,
  undecided,
  withAnswer,
  withEvent,
  withRead,
  type CopySaid,
} from '../src/lib/local-copy.ts';

const status = (over: Partial<ReplicaStatus> = {}): ReplicaStatus => ({
  id: 'a1',
  site: 'team',
  siteName: 'Team site',
  url: 'https://team.example/a/a1',
  mode: 'local',
  localRefusal: null,
  state: 'synced',
  changes: 0,
  incoming: false,
  syncedAt: '2026-12-25T10:00:00.000Z',
  conflicts: [],
  error: null,
  policy: 'auto',
  ...over,
});

const conflict = (path: string, over: Partial<ReplicaConflict> = {}): ReplicaConflict => ({
  path,
  kind: 'changed',
  offers: ['mine', 'site', 'both'],
  files: { base: `_agent/conflicts/${path}/base`, local: `_agent/conflicts/${path}/local`, site: `_agent/conflicts/${path}/site` },
  ...over,
});

const say = (said: CopySaid | null): string | null => (said ? t(said.key, said.vars) : null);
const line = (over: Partial<ReplicaStatus>, running: 'sync' | null = null): string | null => say(copyLine({ status: status(over), running })?.main ?? null);

test('the bar says each state in a few words, with the time where it helps', () => {
  assert.equal(copyLine({ status: status(), running: null }), null);
  assert.equal(line({ state: 'changed', changes: 1 }), '1 change not synced');
  assert.equal(line({ state: 'changed', changes: 3 }), '3 changes not synced');
  assert.equal(line({ state: 'changed', changes: 0 }), 'changes not synced');
  assert.equal(line({ state: 'behind', incoming: true }), 'newer version on Team site');
  assert.equal(line({ state: 'syncing' }), 'Syncing…');
  assert.equal(line({ state: 'conflict', conflicts: [conflict('a.html')] }), '1 conflict to settle');
  assert.equal(line({ state: 'conflict', conflicts: [conflict('a.html'), conflict('b.html')] }), '2 conflicts to settle');
  assert.equal(line({ state: 'offline' }), 'can’t reach Team site');
  assert.equal(line({ state: 'signed_out' }), 'sign in to sync');
  assert.equal(line({ state: 'failed', error: { code: 'error', message: 'x' } }), 'last sync failed');
  for (const [state, time] of [['changed', true], ['behind', true], ['syncing', false], ['conflict', false], ['offline', true], ['signed_out', false], ['failed', true]] as Array<[ReplicaState, boolean]>)
    assert.equal(copyLine({ status: status({ state }), running: null })?.time, time, state);
  assert.equal(line({ mode: 'live', returnsToLocal: true }), 'connected to Team site');
});

test('a sync the person asked for shows at once, before the daemon says so', () => {
  assert.equal(shownState({ status: status({ state: 'changed' }), running: 'sync' }), 'syncing');
  assert.equal(shownState({ status: status({ state: 'changed' }), running: 'live' }), 'syncing');
  assert.equal(shownState({ status: null, running: 'sync' }), null);
  assert.equal(line({ state: 'changed', changes: 2 }, 'sync'), 'Syncing…');
});

test('the bar has a status for a local copy, and for one that is live for a while', () => {
  assert.equal(showsCopy(null), false);
  assert.equal(showsCopy(status()), true);
  assert.equal(showsCopy(status({ mode: 'live' })), false);
  assert.equal(showsCopy(status({ mode: 'live', returnsToLocal: true })), true);
});

test('a problem says why and what to do', () => {
  assert.equal(copyProblem(status()), null);
  assert.match(say(copyProblem(status({ state: 'offline', error: { code: 'unreachable', message: 'ECONNREFUSED' } })))!, /tries again by itself/);
  assert.match(say(copyProblem(status({ state: 'offline', policy: 'manual' })))!, /Sync again/);
  assert.match(say(copyProblem(status({ state: 'signed_out' })))!, /Sign in/);
  assert.match(say(copyProblem(status({ state: 'failed', error: { code: 'too_large', message: 'x' } })))!, /too large/);
  assert.match(say(copyProblem(status({ state: 'failed', error: { code: 'refused', message: 'You can only view it.' } })))!, /You can only view it\./);
  assert.match(say(copyProblem(status({ state: 'failed', error: { code: 'error', message: 'Bad gateway.' } })))!, /Bad gateway\..*sync again/);
  assert.match(say(copyProblem(status({ state: 'conflict', conflicts: [conflict('a')] })))!, /Nothing is sent/);
});

test('the end of a sync is one sentence for a screen reader', () => {
  assert.equal(say(syncEnded(status())), 'Synced with Team site.');
  assert.equal(say(syncEnded(status({ state: 'changed', changes: 1 }))), 'Synced with Team site.');
  assert.equal(say(syncEnded(status({ state: 'conflict', conflicts: [conflict('a'), conflict('b')] }))), 'Not synced: 2 conflicts to settle.');
  assert.match(say(syncEnded(status({ state: 'offline' })))!, /Can’t reach Team site/);
});

test('live only says why, and the offer goes once to artifacts that could be local', () => {
  assert.equal(liveOnly(status()), null);
  assert.match(say(liveOnly(status({ mode: 'live', localRefusal: 'type' })))!, /keeps its contents on Team site/);
  assert.match(say(liveOnly(status({ mode: 'live', localRefusal: 'site' })))!, /needs an update/);
  assert.equal(offersCopy(status({ mode: 'live' }), false), true);
  assert.equal(offersCopy(status({ mode: 'live' }), true), false);
  assert.equal(offersCopy(status({ mode: 'live', localRefusal: 'type' }), false), false);
  assert.equal(offersCopy(status({ mode: 'live', returnsToLocal: true }), false), false);
  assert.equal(offersCopy(status(), false), false);
  assert.equal(offersCopy(null, false), false);
});

test('a read that set out before an event is dropped', () => {
  const seen = withEvent(EMPTY_COPY, status({ state: 'changed', changes: 2 }));
  assert.equal(seen.seen, 1);
  assert.equal(withRead(seen, status({ state: 'synced' }), 0), seen);
  assert.equal(withRead(seen, null, 0), seen);
  assert.equal(withRead(seen, status({ state: 'synced' }), 1).status?.state, 'synced');
  assert.equal(withRead(seen, null, 1).status, null);
});

test('the answer to a sync ends it; an event that came meanwhile is newer unless it only says it began', () => {
  const asked = { ...withEvent(EMPTY_COPY, status({ state: 'changed', changes: 2 })), running: 'sync' as const };
  // No event since.
  const plain = withAnswer(asked, status(), asked.seen);
  assert.deepEqual([plain.running, plain.status?.state], [null, 'synced']);
  // "syncing" came, and the stream is behind the answer.
  const began = withEvent(asked, status({ state: 'syncing' }));
  assert.equal(shownState(began), 'syncing');
  assert.equal(withAnswer(began, status(), asked.seen).status?.state, 'synced');
  // The person changed something right after the sync ended: that event is the newer word.
  const again = withEvent(began, status({ state: 'changed', changes: 1 }));
  const after = withAnswer(again, status(), asked.seen);
  assert.deepEqual([after.running, after.status?.state, after.status?.changes], [null, 'changed', 1]);
  // The event with the end comes after the answer.
  assert.equal(withEvent(plain, status({ syncedAt: '2026-12-25T10:05:00.000Z' })).status?.syncedAt, '2026-12-25T10:05:00.000Z');
});

test('answers stay with their conflict, and go when it does', () => {
  const two = status({ state: 'conflict', conflicts: [conflict('a'), conflict('b', { offers: ['mine', 'site'] })] });
  const open = { ...withEvent(EMPTY_COPY, two), deciding: true, answers: { a: 'both', b: 'mine' } as Record<string, ConflictChoice> };
  const same = withEvent(open, two);
  assert.equal(same.answers, open.answers);
  assert.equal(same.deciding, true);
  const one = withEvent(open, status({ state: 'conflict', conflicts: [conflict('a', { offers: ['mine', 'site'] })] }));
  assert.deepEqual(one.answers, {});
  assert.equal(one.deciding, true);
  const none = withEvent(open, status());
  assert.deepEqual([none.answers, none.deciding], [{}, false]);
});

test('nothing is picked for the person, and the sync waits for every answer', () => {
  const conflicts = [conflict('a'), conflict('b', { offers: ['mine', 'site'] }), conflict('c')];
  assert.equal(undecided(conflicts, {}).length, 3);
  assert.equal(answersToSend(conflicts, {}), null);
  assert.equal(answersToSend(conflicts, { a: 'mine', b: 'site' }), null);
  assert.equal(answersToSend([], {}), null);
  assert.deepEqual(answersToSend(conflicts, { a: 'mine', b: 'site', c: 'both' }), [{ path: 'a', use: 'mine' }, { path: 'b', use: 'site' }, { path: 'c', use: 'both' }]);
});

test('one answer for the rest leaves those already given, and those that do not take it', () => {
  const conflicts = [conflict('a'), conflict('b', { offers: ['mine', 'site'] }), conflict('c')];
  assert.deepEqual(choicesForRest(conflicts, {}).map((c) => c.choice), ['mine', 'site', 'both']);
  const some = answerRest(conflicts, { a: 'site' }, 'both');
  assert.deepEqual(some, { a: 'site', c: 'both' });
  // Only `b` is left, which cannot be both.
  assert.deepEqual(choicesForRest(conflicts, some).map((c) => c.choice), ['mine', 'site']);
  assert.equal(answerRest(conflicts, some, 'both'), some);
  assert.deepEqual(answerRest(conflicts, some, 'mine'), { a: 'site', b: 'mine', c: 'both' });
});

test('each kind of conflict says what either side did and what an answer does', () => {
  const words = (kind: ReplicaConflict['kind'], offers: ConflictChoice[] = ['site', 'mine']): string[] => {
    const one = conflict('a', { kind, offers });
    return [say(conflictSaid(one, 'Team site'))!, ...choicesOf(one, 'Team site').map((c) => `${t(c.name)}: ${say(c.note)}`)];
  };
  assert.deepEqual(words('changed', ['both', 'site', 'mine']), [
    'You changed it here, and it changed on Team site too.',
    'Keep mine: Team site gets your version',
    'Use the site’s: Your version here is replaced',
    'Keep both: They stay side by side',
  ]);
  assert.deepEqual(words('deleted-here'), ['You deleted it here, and it changed on Team site.', 'Keep mine: It is deleted on Team site too', 'Use the site’s: It comes back here']);
  assert.deepEqual(words('deleted-there'), ['You changed it here, and it was deleted on Team site.', 'Keep mine: It goes back to Team site', 'Use the site’s: It is deleted here too']);
  assert.equal(conflictName(conflict('slides/3.html', { label: ' Prices ' })), 'Prices');
  assert.equal(conflictName(conflict('slides/3.html')), 'slides/3.html');
});

test('changed fields read as words, once each', () => {
  const word = (key: Parameters<typeof t>[0]): string => t(key);
  assert.deepEqual(fieldsInWords(['title', 'slides'], word), ['title', 'order']);
  assert.deepEqual(fieldsInWords(['boards.Main.dc.html.x', 'boards.Main.dc.html.y', 'boards.Main.dc.html.width'], word), ['Main: position', 'Main: size']);
  assert.deepEqual(fieldsInWords(['settings.cornerRadius', 'constructor'], word), ['corner radius', 'constructor']);
  assert.deepEqual(fieldsInWords(['words', 'place', 'value'], word), ['text', 'position', 'value']);
  assert.deepEqual(fieldsInWords(undefined, word), []);
});

test('the lines a side changed are those the last synced version lacks', () => {
  assert.deepEqual([...changedLines('a\nb\nc', 'a\nc')], [1]);
  assert.deepEqual([...changedLines('a\r\nb', 'a\nb')], []);
  // A line there once before and twice now counts once; empty lines do not count.
  assert.deepEqual([...changedLines('a\na\n\n', 'a')], [1]);
  assert.deepEqual([...changedLines('a\nb', null)], []);
});

test('the request to join places of a doc or a workbook names the first of many, their files once, and the type\'s own actions', () => {
  const place = (n: number): ReplicaConflict => conflict(`sheet/edits.jsonl#s1/r.${n}/c.1`, { label: `Costs!B${n}`, files: { base: null, local: '_agent/conflicts/sheet/edits.jsonl/local', site: '_agent/conflicts/sheet/edits.jsonl/site' } });
  assert.deepEqual([isPlace(place(1)), isPlace(conflict('doc/tabs/t1.json')), isPlace(conflict('notes#1.md'))], [true, false, false]);
  const text = joinRequest(status({ conflicts: Array.from({ length: 34 }, (_, k) => place(k + 1)) }), 'Budget');
  assert.match(text, /these 34 places cannot be joined automatically:/);
  assert.match(text, /- sheet\/edits\.jsonl#s1\/r\.1\/c\.1 \("Costs!B1"\): last synced: no file; here: _agent/);
  assert.match(text, /\n- sheet\/edits\.jsonl#s1\/r\.2\/c\.1 \("Costs!B2"\)\n/);
  assert.match(text, /\n- and 4 more\n/);
  assert.match(text, /with the type's own actions, never in the files of a doc or a workbook/);
});

test('the request to join names the files, the versions and how to finish', () => {
  const text = joinRequest(status({ conflicts: [conflict('slides/3.html', { label: 'Prices' }), conflict('notes.md', { kind: 'deleted-there', files: { base: 'b', local: 'l', site: null } })] }), 'Q4 review');
  assert.match(text, /"Q4 review" changed both here and on Team site/);
  assert.match(text, /slides\/3\.html \("Prices"\): last synced: _agent\/conflicts\/slides\/3\.html\/base; here: _agent\/conflicts\/slides\/3\.html\/local; on the site: _agent\/conflicts\/slides\/3\.html\/site/);
  assert.match(text, /notes\.md: last synced: b; here: l; on the site: deleted/);
  assert.match(text, /action: "sync"/);
  assert.match(text, /"mine"/);
});
