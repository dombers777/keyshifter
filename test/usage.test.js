import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { accountId, claudeAccount, claudeLimits, firstDay, newLines, newState, readLogs, rows, totals, upgrade } from '../lib/usage.js';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const line = (o) => JSON.stringify(o) + '\n';
const claude = (id, out, more = {}) => line({
  type: 'assistant', timestamp: '2026-12-27T10:00:00.000Z',
  message: { id, model: 'claude-opus-5-6', content: [{ type: 'text', text: 'SECRET CHAT "usage":{ TEXT' }], usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, cache_creation: { ephemeral_1h_input_tokens: 5 }, output_tokens: out } },
  ...more,
});
const codex = (id, more = {}) => line({ type: 'token_usage_record', timestamp: '2026-12-26T10:00:00.000Z', payload: { response_id: id, model: 'gpt-6.3-astra', usage: { input_tokens: 50, cached_input_tokens: 30, cache_write_input_tokens: 0, output_tokens: 7, total_tokens: 57 } }, ...more });
const limits = (at, used, more = {}) => line({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: used, window_minutes: 300, resets_at: 1798380000 }, secondary: { used_percent: 9.5, window_minutes: 10080, resets_at: 1798929188 }, ...more } } });

const meta = (who, more = {}) => line({ type: 'session_meta', timestamp: '2026-12-26T09:00:00Z', payload: { creator_account_id: who, ...more } });
const hour = (t) => new Date(t).getHours();
const ME = claudeAccount({ accountUuid: 'u1', organizationUuid: 'o1', emailAddress: 'someone@example.com', organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_5x' });

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ks-usage-')), at = (d) => path.join(dir, d);
  mkdirSync(path.join(at('claude'), 'project', 'subagents'), { recursive: true });
  mkdirSync(at('codex'));
  return {
    dir, a: at('claude/project/a.jsonl'), c: at('codex/c.jsonl'),
    sources: [{ tool: 'claude', dir: at('claude'), account: ME }, { tool: 'codex', dir: at('codex'), account: null }, { tool: 'codex', dir: at('archived'), account: null }],
  };
}
const again = (state) => JSON.parse(JSON.stringify(state));

test('counts each answer once, and picks up where it stopped', async () => {
  const { dir, sources, a, c } = setup();
  try {
    // One answer is logged several times while it grows. The last line isn't finished yet.
    writeFileSync(a, line({ type: 'user', message: 'hi' }) + claude('msg_000000000001', 1) + claude('msg_000000000001', 40) + claude('msg_000000000002', 5).slice(0, 50));
    writeFileSync(c, meta('acc') + codex('resp_0000000000c1') + limits('2026-12-26T10:00:00Z', 20));
    let state = newState('t'), done = 0;
    const got = await readLogs(state, sources, { now: NOW, onProgress: (p) => { assert.ok(p > done); done = p; } }), other = accountId('codex', 'acc');
    assert.equal(done, 1);
    const by = (list) => Object.fromEntries(list.map((r) => [r.account, r]));
    assert.deepEqual(by(got.days), {
      [ME.id]: { day: '2026-12-27', account: ME.id, tool: 'claude', model: 'claude-opus-5-6', input: 130, output: 40, read: 100, write: 20, long: 5 },
      [other]: { day: '2026-12-26', account: other, tool: 'codex', model: 'gpt-6.3-astra', input: 50, output: 7, read: 30, write: 0, long: 0 },
    });
    const mine = by(got.activity)[ME.id];
    assert.deepEqual([mine.answers, mine.chats, mine.hours.length, mine.hours[hour('2026-12-27T10:00:00Z')]], [1, 1, 24, 1]);
    assert.ok(!JSON.stringify([got, state]).includes('SECRET'));
    state = again(state);
    assert.deepEqual(await readLogs(state, sources, { now: NOW }), { days: [], activity: [] });

    appendFileSync(a, claude('msg_000000000002', 5).slice(50) + claude('msg_000000000002', 6));
    // A resumed chat starts with a copy of the old one. A Codex chat that is archived moves to another folder.
    writeFileSync(path.join(path.dirname(a), 'subagents', 'b.jsonl'), claude('msg_000000000001', 40) + claude('msg_000000000003', 1));
    mkdirSync(sources[2].dir);
    renameSync(c, path.join(sources[2].dir, 'c.jsonl'));
    state.seen = Object.fromEntries(Object.entries(state.seen).map(([m, ids]) => [m, ids.filter((id) => !id.endsWith('c1'))])); // as if it was long ago
    const next = await readLogs(state, sources, { now: NOW });
    assert.deepEqual(next.days, [{ day: '2026-12-27', account: ME.id, tool: 'claude', model: 'claude-opus-5-6', input: 390, output: 47, read: 300, write: 60, long: 15 }]);
    assert.deepEqual([next.activity[0].answers, next.activity[0].chats], [3, 1], 'a helper agent is not a chat of its own');
    assert.deepEqual(totals(state, NOW), { [ME.id]: { all: 437, month: 437 }, [other]: { all: 57, month: 57 } });
  } finally { rmSync(dir, { recursive: true }); }
});

test('keeps accounts apart', async () => {
  const { dir, sources, a, c } = setup();
  try {
    assert.deepEqual([ME.name, ME.plan, ME.id.length], ['so…@example.com', 'Max 5x', 12]);
    assert.equal(claudeAccount({ emailAddress: 'x@y.z' }), null);
    assert.deepEqual([claudeAccount({ accountUuid: 'u', emailAddress: 'bob@y.z', organizationType: 'claude_pro' })].map((x) => [x.name, x.plan]), [['b…@y.z', 'Pro']]);
    writeFileSync(a, claude('msg_1', 1, { sessionId: 'old' }) + claude('msg_2', 1, { sessionId: 'new' }));
    writeFileSync(c, meta('one') + codex('r1') + limits('2026-12-26T10:00:00Z', 20, { plan_type: 'plus' }));
    writeFileSync(path.join(path.dirname(c), 'd.jsonl'), meta('two', { thread_source: 'subagent' }) + codex('r2'));
    const state = newState('t'), { days, activity } = await readLogs(state, sources, { now: NOW, chats: { old: { id: 'before' } } });
    const one = accountId('codex', 'one'), two = accountId('codex', 'two');
    assert.deepEqual(new Set(days.map((d) => d.account)), new Set(['before', ME.id, one, two]));
    assert.equal(activity.find((x) => x.account === two).chats, 0);
    assert.deepEqual(state.accounts[ME.id], ME);
    assert.equal(state.accounts[one].plan, 'Plus');
    assert.deepEqual(state.accounts[two], { id: two, tool: 'codex', name: '', plan: '' });
  } finally { rmSync(dir, { recursive: true }); }
});

test('takes the whole history of a new folder once, and leaves out what is not an answer', async () => {
  const { dir, sources, a, c } = setup();
  try {
    const old = claude('msg_1', 1, { timestamp: '2026-03-31T12:00:00Z' });
    writeFileSync(a, old + claude('msg_2', 1, { type: 'progress' }) + claude('msg_3', 1, { timestamp: 'nonsense' }) + 'not json "usage":{\n' + line({ type: 'assistant', timestamp: '2026-12-01T12:00:00Z', message: { id: 'x', model: '<synthetic>', usage: { input_tokens: 5 } } }));
    writeFileSync(c, codex('r', { payload: { usage: {} } }) + limits('2026-12-26T10:00:00Z', 1, { limit_id: 'another' }));
    const state = newState('t');
    assert.deepEqual((await readLogs(state, sources, { now: NOW })).days.map((d) => d.day), ['2026-03-31']);
    assert.deepEqual(state.accounts, { [ME.id]: ME });
    assert.equal(firstDay(new Date(2027, 0, 5).getTime()), '2026-12-01');
    // Later, the ids of closed months are gone. A copy of that old chat must not count again.
    await readLogs(state, sources, { now: NOW });
    assert.deepEqual(state.seen, {});
    writeFileSync(path.join(path.dirname(a), 'copy.jsonl'), old + claude('msg_4', 1));
    assert.deepEqual((await readLogs(state, sources, { now: NOW })).days.map((d) => d.day), ['2026-12-27']);
    assert.equal(Object.keys(state.days).length, 2, 'the history stays');
  } finally { rmSync(dir, { recursive: true }); }
});

test('reads the newest limits of both tools', async () => {
  const { dir, sources, c } = setup();
  try {
    writeFileSync(c, limits('2026-12-26T12:00:00Z', 30) + limits('2026-12-26T11:00:00Z', 20));
    const state = newState('t');
    await readLogs(state, sources, { now: NOW });
    assert.deepEqual(state.accounts.codex.limits, { read_at: Date.parse('2026-12-26T12:00:00Z'), windows: [
      { name: '5 hours', percent: 30, resets_at: 1798380000000 }, { name: 'Week', percent: 9.5, resets_at: 1798929188000 }] });
  } finally { rmSync(dir, { recursive: true }); }
  const report = line({ type: 'system' }) + line({ type: 'assistant', usage_report: { rate_limits: { limits: [
    { group: 'session', percent: 5, resets_at: '2026-12-27T14:30:00+00:00', scope: null }, { group: 'weekly', percent: 47, resets_at: null, scope: null },
    { group: 'weekly', percent: 0, resets_at: null, scope: { model: { display_name: 'Fable' } } }] } } });
  assert.deepEqual(claudeLimits(report, NOW), { read_at: NOW, windows: [
    { name: '5 hours', percent: 5, resets_at: Date.parse('2026-12-27T14:30:00Z') }, { name: 'Week', percent: 47, resets_at: null }, { name: 'Week (Fable)', percent: 0, resets_at: null }] });
  assert.equal(claudeLimits('{"type":"result","result":"not signed in"}'), null);
});

test('finds lines across chunks and skips one that is too long', async () => {
  const { dir, a } = setup();
  try {
    const long = 'x'.repeat(5 << 20);
    writeFileSync(a, `${long} mark 1\n${'y'.repeat(40 << 20)} mark 2\nmark 3 ✓\nunfinished mark`);
    const got = [];
    const place = { at: 0 };
    await newLines(a, place, ['mark'], (l) => got.push(l.slice(-8)));
    assert.deepEqual(got, ['x mark 1', 'mark 3 ✓']);
    appendFileSync(a, ' 4\n');
    await newLines(a, place, ['mark'], (l) => got.push(l));
    assert.equal(got[2], 'unfinished mark 4');
  } finally { rmSync(dir, { recursive: true }); }
});

// What Codex wrote before September 2026: the chat's total so far and the last answer, without an id.
const older = (total, last, more = {}) => line({ type: 'event_msg', timestamp: '2026-07-01T10:00:00.000Z', payload: { type: 'token_count', info: {
  total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 9 }, last_token_usage: { input_tokens: last, cached_input_tokens: 0, output_tokens: 1 } } }, ...more });
const turn = (model) => line({ type: 'turn_context', timestamp: '2026-07-01T10:00:00.000Z', payload: { model } });
const noZstd = !zlib.zstdCompressSync && 'this Node.js has no zstd';

test('counts compressed and older Codex chats, each answer once', { skip: noZstd }, async () => {
  const { dir, sources, c } = setup(), at = (name) => path.join(path.dirname(c), name);
  try {
    const parent = meta('one') + turn('gpt-5.6-sol') + older(100, 100) + older(100, 100) + older(250, 150);
    // A helper starts with a copy of the parent's lines, and was written before the parent's last change.
    writeFileSync(at('rollout-2026-07-01T11-00-00-b.jsonl.zst'), zlib.zstdCompressSync(meta('one', { thread_source: 'subagent' }) + older(100, 100) + older(250, 150) + turn('gpt-5.5') + older(260, 10)));
    writeFileSync(at('rollout-2026-07-01T10-00-00-a.jsonl.zst'), zlib.zstdCompressSync(parent));
    // Codex was updated in the middle of this chat: from the first record on, both lines are about the same answer.
    writeFileSync(at('rollout-2026-07-02T10-00-00-c.jsonl'), meta(undefined) + turn('gpt-5.5') + older(1000, 1000) + codex('r1') + older(1050, 50));
    let state = newState('t');
    const { days, unread } = await readLogs(state, sources, { now: NOW }), one = accountId('codex', 'one');
    assert.equal(unread, undefined);
    assert.deepEqual(Object.fromEntries(days.map((d) => [`${d.day} ${d.account === one} ${d.model}`, d.input + d.output])), {
      '2026-07-01 true gpt-5.6-sol': 252, '2026-07-01 true gpt-5.5': 11 + 1001, '2026-12-26 true gpt-6.3-astra': 57 });
    assert.deepEqual(Object.keys(state.accounts), [ME.id, one], 'chats without an account belong to the only one');

    // Compressing a chat, and opening it again later, changes nothing that was counted.
    state = again(state);
    const name = at('rollout-2026-07-02T10-00-00-c.jsonl'), text = meta(undefined) + turn('gpt-5.5') + older(1000, 1000) + codex('r1') + older(1050, 50);
    rmSync(name);
    writeFileSync(`${name}.zst`, zlib.zstdCompressSync(text));
    assert.deepEqual(await readLogs(state, sources, { now: NOW }), { days: [], activity: [] });
    rmSync(`${name}.zst`);
    writeFileSync(name, text + codex('r2'));
    await readLogs(state, sources, { now: NOW });
    assert.deepEqual(rows(state).days.map((d) => d.input + d.output), [252, 1012, 114]);
  } finally { rmSync(dir, { recursive: true }); }
});

test('an update from version 2 reads Codex afresh and keeps Claude', async () => {
  const { dir, sources, a, c } = setup(), name = path.join(path.dirname(c), 'rollout-2026-12-26T10-00-00-c.jsonl');
  try {
    writeFileSync(a, claude('msg_1', 1));
    writeFileSync(name, meta('one') + older(100, 100) + codex('r1'));
    let state = newState('t');
    await readLogs(state, sources, { now: NOW });
    const right = again(rows(state));
    rmSync(a); // Claude Code deletes old logs
    state = again({ ...state, v: 2, sent: 'x', seen: { '2026-12': ['msg_1', 'r1'] } });
    for (const key of Object.keys(state.days)) if (key.includes(accountId('codex', 'one'))) state.days[key] = [1, 1, 0, 0, 0]; // it had missed some
    state = upgrade(state);
    assert.equal(state.sent, undefined);
    await readLogs(state, sources, { now: NOW });
    const sorted = ({ days, activity }) => [...days, ...activity].map((x) => JSON.stringify(x)).sort();
    assert.deepEqual(sorted(rows(state)), sorted(right));
    assert.deepEqual([upgrade(null), upgrade({ v: 1 }), upgrade(state)], [null, null, state]);
  } finally { rmSync(dir, { recursive: true }); }
});
