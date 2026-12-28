// Adds up what Claude Code and Codex write to their own log files on this computer: tokens per day, account and
// model, answers and chats per day and hour, and how much of each plan's limits is used. The same files hold the
// chats, so only lines with token counts are parsed, and only the numbers below ever leave these functions.
//
// shortcut: both log formats are internal to those tools and can change. Lines that look different are skipped, so
// numbers would stop growing rather than be wrong. Codex versions that don't write token_usage_record aren't counted.

import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const CHUNK = 4 << 20;
const MAX_LINE = 32 << 20; // longer lines are skipped, so one can't fill the memory

/** Calls onLine for every finished line after `from` that contains a mark. Returns where the next read should start. */
export function newLines(file, from, marks, onLine) {
  const fd = openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(CHUNK);
    let rest = Buffer.alloc(0), at = from, skipping = false;
    for (let n; (n = readSync(fd, chunk, 0, CHUNK, at)) > 0;) {
      at += n;
      let buf = chunk.subarray(0, n);
      if (skipping) {
        const end = buf.indexOf(10);
        if (end < 0) continue;
        buf = buf.subarray(end + 1);
        skipping = false;
      }
      if (rest.length) buf = Buffer.concat([rest, buf]);
      const end = buf.lastIndexOf(10) + 1;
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
      rest = Buffer.from(buf.subarray(end));
      if (rest.length > MAX_LINE) {
        rest = Buffer.alloc(0);
        skipping = true;
      }
    }
    return at - rest.length;
  } finally {
    closeSync(fd);
  }
}

function logFiles(dirs) {
  const out = [];
  for (const dir of dirs) {
    let entries;
    try { entries = readdirSync(dir, { recursive: true, withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      const name = path.join(e.parentPath ?? e.path, e.name);
      try { const { size, mtimeMs } = statSync(name); out.push({ name, size, mtimeMs }); } catch {} // just removed
    }
  }
  return out;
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

/** Accounts are told apart by this, so the account's own id stays here. */
export const accountId = (tool, id) => createHash('sha256').update(`${tool}:${id}`).digest('hex').slice(0, 12);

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

/** `days` and `hours` are kept for good, because Claude Code deletes old logs. Older versions kept two months: read afresh. */
export const newState = (token) => ({ v: 2, token, dirs: {}, files: {}, seen: {}, days: {}, hours: {}, accounts: {} });

/**
 * Reads what is new in the logs since the last time and adds it to `state`. Returns the totals that changed.
 * `sources` are { tool, dir, account }: the account signed in there now. `chats` maps a Claude chat to its account,
 * where that is known. Codex notes the account in every chat.
 * A resumed or forked chat is copied into a new file, so every answer is counted by its id, once.
 */
export function readLogs(state, sources, { now = Date.now(), chats = {}, onProgress = () => {} } = {}) {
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
    codex: [['"token_usage_record"', '"rate_limits":{', '"session_meta"'], (j, file, source) => {
      const p = j.payload, at = new Date(j.timestamp);
      if (!p) return;
      if (j.type === 'session_meta') {
        if (p.creator_account_id) file.who ??= accountId('codex', p.creator_account_id);
        if (p.thread_source === 'subagent') file.sub = true;
      } else if (j.type === 'token_usage_record' && p.usage && p.response_id && p.model && source.counts(at)) {
        const who = account('codex', file.who && { id: file.who });
        if (firstTime(at, p.response_id, who, file)) add(localDay(at), who, p.model, codexCounts(p.usage));
      } else if (p.type === 'token_count' && p.rate_limits && [undefined, null, 'codex'].includes(p.rate_limits.limit_id)) {
        const windows = codexWindows(p.rate_limits), a = state.accounts[account('codex', file.who && { id: file.who })];
        if (windows.length && at.getTime() > (a.limits?.read_at ?? 0)) {
          a.limits = { read_at: at.getTime(), windows };
          a.plan = capital(String(p.rate_limits.plan_type ?? '')).replace('Prolite', 'Pro Lite');
        }
      }
    }],
  };

  const files = {}, todo = [], known = new Map(Object.keys(state.files).map((name) => [path.basename(name), name]));
  for (const { tool, dir, account: signedIn } of sources) {
    if (signedIn) Object.assign(state.accounts[account(tool, signedIn)], signedIn);
    const open = !state.dirs[dir]; // the first read of a folder takes everything in it
    const source = { account: signedIn, counts: (at) => at.getTime() > 0 && (open || localDay(at) >= since) };
    for (const { name, size, mtimeMs } of logFiles([dir])) {
      let file = state.files[name];
      const before = known.get(path.basename(name)); // Codex moves a chat when it is archived, and people rename folders
      if (!file && before && !existsSync(before)) file = state.files[before];
      if (!file && !open && mtimeMs < Date.parse(since)) continue;
      if (!file || file.at > size) file = { at: 0 }; // new, or written afresh
      if (/[\\/]subagents[\\/]|[\\/]agent-[^\\/]*$/.test(name)) file.sub = true;
      files[name] = file;
      if (file.at !== size) todo.push({ name, size, mtimeMs, file, source, reader: readers[tool] });
    }
    state.dirs[dir] = true;
  }
  // Oldest first, so of a chat that was copied, the original is counted.
  todo.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const total = todo.reduce((n, t) => n + t.size - t.file.at, 0);
  let done = 0;
  for (const { name, size, file, source, reader: [marks, onLine] } of todo) {
    const from = file.at;
    try {
      file.at = newLines(name, from, marks, (line) => {
        let j;
        try { j = JSON.parse(line); } catch { return; }
        if (j) onLine(j, file, source);
      });
    } catch {} // moved or locked right now: the next run gets it
    onProgress((done += size - from) / total);
  }
  state.files = files;
  return rows(state, changed.days, changed.hours);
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
