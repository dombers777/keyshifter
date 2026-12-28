// Adds up what Claude Code and Codex write to their own log files on this computer: tokens per day, account and
// model, answers and chats per day and hour, and how much of each plan's limits is used. The same files hold the
// chats, so only lines with token counts are parsed, and only the numbers below ever leave these functions.
//
// shortcut: both log formats are internal to those tools and can change. Lines that look different are skipped, so
// numbers would stop growing rather than be wrong.

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CHUNK = 4 << 20;
const MAX_LINE = 32 << 20; // longer lines are skipped, so one can't fill the memory

/** The file from byte `from` on. Codex compresses chats that weren't used for a while; there it counts in the unpacked text. */
async function* chunks(file, from) {
  if (!file.endsWith('.zst')) return yield* createReadStream(file, { start: from, highWaterMark: CHUNK });
  const packed = createReadStream(file, { highWaterMark: CHUNK }), text = packed.pipe(zlib.createZstdDecompress({ chunkSize: CHUNK }));
  packed.on('error', (e) => text.destroy(e));
  for await (const chunk of text) {
    if (from < chunk.length) yield chunk.subarray(from);
    from = Math.max(0, from - chunk.length);
  }
}

/** Calls onLine for every finished line after `place.at` that contains a mark, and moves `place.at` along. */
export async function newLines(file, place, marks, onLine) {
  let rest = [], length = 0, at = place.at, skipping = false; // `rest` is the start of a line, joined only once its end is here
  for await (let buf of chunks(file, at)) {
    at += buf.length;
    if (skipping) {
      const end = buf.indexOf(10);
      if (end < 0) continue;
      buf = buf.subarray(end + 1);
      skipping = false;
    }
    let end = buf.lastIndexOf(10) + 1;
    if (end && length) {
      buf = Buffer.concat([...rest, buf]);
      end += length;
      rest = [];
      length = 0;
    }
    const next = marks.map((m) => buf.indexOf(m));
    for (let done = 0; ;) {
      let hit = -1;
      marks.forEach((m, i) => {
        if (next[i] >= 0 && next[i] < done) next[i] = buf.indexOf(m, done);
        if (next[i] >= 0 && (hit < 0 || next[i] < hit)) hit = next[i];
      });
      if (hit < 0 || hit >= end) break;
      const start = buf.lastIndexOf(10, hit) + 1;
      done = buf.indexOf(10, hit) + 1;
      onLine(buf.toString('utf8', start, done - 1));
    }
    rest.push(buf.subarray(end));
    length += buf.length - end;
    if (length > MAX_LINE) {
      rest = [];
      length = 0;
      skipping = true;
    }
    place.at = at - length;
  }
}

/** `name` stays the same when Codex compresses a chat. */
function logFiles(dir) {
  const out = new Map();
  let entries;
  try { entries = readdirSync(dir, { recursive: true, withFileTypes: true }); } catch { return []; }
  for (const e of entries) {
    if (!e.isFile() || !/\.jsonl(\.zst)?$/.test(e.name)) continue;
    const file = path.join(e.parentPath ?? e.path, e.name), packed = file.endsWith('.zst'), name = packed ? file.slice(0, -4) : file;
    if (packed && out.has(name)) continue;
    try { const { size, mtimeMs } = statSync(file); out.set(name, { name, file, packed, size, mtimeMs }); } catch {} // just removed
  }
  return [...out.values()];
}

const num = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);
const time = (v) => (v && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);

/** [input, output, read from cache, written to cache, of that for an hour]. Input includes both cache counts. */
function claudeCounts(u) {
  const read = num(u.cache_read_input_tokens), write = num(u.cache_creation_input_tokens);
  return [num(u.input_tokens) + read + write, num(u.output_tokens), read, write, Math.min(write, num(u.cache_creation?.ephemeral_1h_input_tokens))];
}
function codexCounts(u) {
  const input = num(u.input_tokens), read = Math.min(input, num(u.cached_input_tokens));
  return [input, num(u.output_tokens), read, Math.min(input - read, num(u.cache_write_input_tokens)), 0];
}

const HOURS = (minutes) => (minutes === 10080 ? 'Week' : minutes % 1440 === 0 ? `${minutes / 1440} days` : `${Math.round(minutes / 6) / 10} hours`);

function codexWindows(r) {
  return [r.primary, r.secondary].filter((w) => w && w.window_minutes > 0 && Number.isFinite(w.used_percent))
    .map((w) => ({ name: HOURS(w.window_minutes), percent: w.used_percent, resets_at: num(w.resets_at) * 1000 || null }));
}

/** The plan limits in what `claude -p "/usage" --output-format stream-json --verbose` prints, or null. */
export function claudeLimits(output, now = Date.now()) {
  for (const line of String(output ?? '').split('\n')) {
    if (!line.includes('"usage_report"')) continue;
    let limits;
    try { limits = JSON.parse(line).usage_report?.rate_limits?.limits; } catch { continue; }
    if (!Array.isArray(limits)) continue;
    const windows = limits.filter((l) => Number.isFinite(l?.percent)).map((l) => ({
      name: l.group === 'session' ? '5 hours' : l.scope?.model?.display_name ? `Week (${l.scope.model.display_name})` : 'Week',
      percent: l.percent, resets_at: time(l.resets_at),
    }));
    if (windows.length) return { read_at: now, windows };
  }
  return null;
}

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);
/** Accounts are told apart by this, so the account's own id stays here. */
export const accountId = (tool, id) => hash(`${tool}:${id}`);

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** From the account part of Claude Code's settings: enough of the e-mail to recognise it, and the plan. */
export function claudeAccount(o) {
  if (!o?.accountUuid) return null;
  const [user, domain] = String(o.emailAddress ?? '').split('@');
  const times = /max_(\d+x)/.exec(o.organizationRateLimitTier ?? '')?.[1];
  return {
    id: accountId('claude', `${o.accountUuid}/${o.organizationUuid ?? ''}`), tool: 'claude',
    name: domain ? `${user.slice(0, user.length > 3 ? 2 : 1)}…@${domain}` : '',
    plan: times ? `Max ${times}` : capital(String(o.organizationType ?? '').replace(/^claude_/, '')),
  };
}

const two = (n) => String(n).padStart(2, '0');
/** The day on this computer's clock. */
const localDay = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

/** The first day of last month. Older days are closed: a line from then in a new file is a copy of an old chat. */
export function firstDay(now = Date.now()) {
  const d = new Date(now);
  return localDay(new Date(d.getFullYear(), d.getMonth() - 1, 1));
}

/** `days` and `hours` are kept for good, because Claude Code deletes old logs. */
export const newState = (token) => ({ v: 3, token, dirs: {}, files: {}, seen: {}, days: {}, hours: {}, accounts: {} });

/** What an older version saved, or null if that is no use. Version 2 missed most of Codex, so only that is read afresh. */
export function upgrade(s) {
  if (s?.v !== 2) return s?.v === 3 ? s : null;
  const only = (o, keep) => Object.fromEntries(Object.entries(o).filter(([key]) => keep(key)));
  const files = only(s.files, (name) => !path.basename(name).startsWith('rollout-')), claude = (key) => s.accounts[key.split(' ')[1]]?.tool === 'claude';
  return {
    ...s, v: 3, sent: undefined, files, days: only(s.days, claude), hours: only(s.hours, claude),
    dirs: only(s.dirs, (dir) => Object.keys(files).some((name) => name.startsWith(dir + path.sep))),
  };
}

/** Older versions of Codex didn't note the account. When there is one account here, those chats are its. True if any were. */
function joinCodex(state) {
  const [own, another] = Object.values(state.accounts).filter((a) => a.tool === 'codex' && a.id !== 'codex');
  if (!state.accounts.codex || !own || another) return false;
  for (const all of [state.days, state.hours]) {
    for (const key of Object.keys(all)) {
      const [day, who, ...model] = key.split(' ');
      if (who !== 'codex') continue;
      const to = [day, own.id, ...model].join(' ');
      all[to] = all[key].map((v, i) => v + (all[to]?.[i] ?? 0));
      delete all[key];
    }
  }
  delete state.accounts.codex;
  delete state.sent; // what was sent has the old name, so all of it is replaced
  return true;
}

/**
 * Reads what is new in the logs since the last time and adds it to `state`. Returns the totals that changed.
 * `sources` are { tool, dir, account }: the account signed in there now. `chats` maps a Claude chat to its account,
 * where that is known. Codex notes the account in every chat.
 * A resumed or forked chat is copied into a new file, so every answer is counted by its id, once.
 * `unread`: how many files are compressed in a way this version of Node.js can't open.
 */
export async function readLogs(state, sources, { now = Date.now(), chats = {}, onProgress = () => {} } = {}) {
  const since = firstDay(now), month = since.slice(0, 7), changed = { days: new Set(), hours: new Set() };
  for (const m of Object.keys(state.seen)) if (m < month) delete state.seen[m];
  const seen = new Set(Object.values(state.seen).flat());

  const account = (tool, a) => {
    const id = a?.id ?? tool;
    state.accounts[id] ??= { id, tool, name: '', plan: '' };
    return id;
  };
  const add = (day, who, model, counts) => {
    if (!counts.some(Boolean)) return;
    const key = `${day} ${who} ${model}`;
    state.days[key] = (state.days[key] ?? [0, 0, 0, 0, 0]).map((v, i) => v + counts[i]);
    changed.days.add(key);
  };
  /** False when this answer was counted before. */
  const firstTime = (at, id, who, file) => {
    const day = localDay(at), short = String(id).slice(-12);
    if (seen.has(short)) return false;
    seen.add(short);
    (state.seen[day.slice(0, 7)] ??= []).push(short);
    const key = `${day} ${who}`, h = state.hours[key] ??= Array(26).fill(0); // answers, chats begun, answers per hour
    h[0]++;
    h[2 + at.getHours()]++;
    if (!file.sub && !file.begun) { h[1]++; file.begun = true; }
    changed.hours.add(key);
    return true;
  };

  const readers = {
    claude: [['"usage":{'], (j, file, source) => {
      const m = j.message, at = new Date(j.timestamp);
      if (j.type !== 'assistant' || !m?.usage || !m.id || !m.model || m.model === '<synthetic>' || !source.counts(at)) return;
      const counts = claudeCounts(m.usage), day = localDay(at);
      if (file.last?.[0] === m.id) { // the same answer again, further along: add only what is new
        const before = file.last[1];
        add(day, file.last[2], m.model, counts.map((v, i) => Math.max(0, v - before[i])));
        file.last[1] = counts.map((v, i) => Math.max(v, before[i]));
        return;
      }
      const who = account('claude', chats[j.sessionId] ?? source.account);
      if (firstTime(at, m.id, who, file)) {
        add(day, who, m.model, counts);
        file.last = [m.id, counts, who];
      }
    }],
    codex: [['"token_usage_record"', '"token_count"', '"turn_context"', '"session_meta"'], (j, file, source) => {
      const p = j.payload, at = new Date(j.timestamp);
      if (!p) return;
      const who = () => account('codex', file.who && { id: file.who });
      const count = (id, model, usage) => {
        const counts = codexCounts(usage);
        if (counts.some(Boolean) && source.counts(at) && firstTime(at, hash(id), who(), file)) add(localDay(at), who(), model, counts);
      };
      if (j.type === 'session_meta') {
        if (p.creator_account_id) file.who ??= accountId('codex', p.creator_account_id);
        if (p.thread_source === 'subagent') file.sub = true;
      } else if (j.type === 'turn_context') {
        file.model = p.model || file.model;
      } else if (j.type === 'token_usage_record' && p.usage && p.response_id && p.model) {
        file.records = true;
        count(p.response_id, p.model, p.usage);
      } else if (p.type === 'token_count') {
        // Before September 2026 Codex wrote only these. They have no id, but the chat's total so far is different after every answer.
        const { total_token_usage: total, last_token_usage: last } = p.info ?? {};
        if (!file.records && total && last) count(JSON.stringify([codexCounts(total), codexCounts(last)]), file.model ?? 'unknown', last);
        if (!p.rate_limits || ![undefined, null, 'codex'].includes(p.rate_limits.limit_id)) return;
        const windows = codexWindows(p.rate_limits), a = windows.length && state.accounts[who()];
        if (a && at.getTime() > (a.limits?.read_at ?? 0)) {
          a.limits = { read_at: at.getTime(), windows };
          a.plan = capital(String(p.rate_limits.plan_type ?? '')).replace('Prolite', 'Pro Lite');
        }
      }
    }],
  };

  const files = {}, todo = [], known = new Map(Object.keys(state.files).map((name) => [path.basename(name), name]));
  let unread = 0;
  for (const { tool, dir, account: signedIn } of sources) {
    if (signedIn) Object.assign(state.accounts[account(tool, signedIn)], signedIn);
    const open = !state.dirs[dir]; // the first read of a folder takes everything in it
    const source = { account: signedIn, counts: (at) => at.getTime() > 0 && (open || localDay(at) >= since) }, before = unread;
    for (const log of logFiles(dir)) {
      const { name, packed, size, mtimeMs } = log, old = known.get(path.basename(name));
      let file = state.files[name];
      if (!file && old && !existsSync(old) && !existsSync(`${old}.zst`)) file = state.files[old]; // Codex moves a chat when it is archived, and people rename folders
      if (!file && !open && mtimeMs < Date.parse(since)) continue;
      if (!file || (!packed && file.at > size)) file = { at: 0 }; // new, or written afresh
      files[name] = file;
      if (packed ? file.packed === size : file.at === size) continue;
      if (packed && !zlib.createZstdDecompress) { unread++; continue; }
      if (/[\\/]subagents[\\/]|[\\/]agent-[^\\/]*$/.test(name)) file.sub = true;
      // Oldest first, so of a chat that was copied, the original is counted. Codex has the start in the name.
      const start = Date.parse(path.basename(name).replace(/^rollout-(.{10})T(..)-(..)-(..).*/, '$1T$2:$3:$4')) || mtimeMs;
      todo.push({ ...log, start, work: packed ? size : size - file.at, state: file, source, reader: readers[tool] });
    }
    if (unread === before) state.dirs[dir] = true;
  }
  todo.sort((a, b) => a.start - b.start);
  const total = todo.reduce((n, t) => n + t.work, 0);
  let done = 0;
  for (const { file, packed, size, work, state: place, source, reader: [marks, onLine] } of todo) {
    try {
      await newLines(file, place, marks, (line) => {
        let j;
        try { j = JSON.parse(line); } catch { return; }
        if (j) onLine(j, place, source);
      });
      if (packed) place.packed = size;
    } catch {} // moved or locked right now: the next run gets it
    onProgress((done += work) / total);
  }
  state.files = files;
  const joined = joinCodex(state);
  return { ...(joined ? rows(state) : rows(state, changed.days, changed.hours)), ...(unread && { unread }) };
}

/** The totals to send: these days, or all of them for a connection that has none yet. */
export const rows = (state, days = Object.keys(state.days), hours = Object.keys(state.hours)) => ({
  days: [...days].map((key) => {
    const [day, who, ...model] = key.split(' '), [input, output, read, write, long] = state.days[key];
    return { day, account: who, tool: state.accounts[who].tool, model: model.join(' '), input, output, read, write, long };
  }),
  activity: [...hours].map((key) => {
    const [day, who] = key.split(' '), [answers, begun, ...perHour] = state.hours[key];
    return { day, account: who, answers, chats: begun, hours: perHour };
  }),
});

/** Tokens per account, all time and this month, for the terminal. */
export function totals(state, now = Date.now()) {
  const month = localDay(new Date(now)).slice(0, 7), out = {};
  for (const [key, c] of Object.entries(state.days)) {
    const [day, who] = key.split(' '), t = out[who] ??= { all: 0, month: 0 };
    t.all += c[0] + c[1];
    if (day.startsWith(month)) t.month += c[0] + c[1];
  }
  return out;
}
