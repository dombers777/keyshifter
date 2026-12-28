// Adds up what Claude Code and Codex write to their own log files on this computer: tokens per day and model,
// and how much of the plan's limits is used. The same files hold the chats, so only lines with token counts are
// parsed, and only the numbers below ever leave these functions.
//
// shortcut: both log formats are internal to those tools and can change. Lines that look different are skipped, so
// numbers would stop growing rather than be wrong. Codex versions that don't write token_usage_record aren't counted.

import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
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

/** Oldest first, so of a chat that was copied, the original is counted. */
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
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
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

/** The first day of last month, in UTC: the dashboard shows this month and the one before. */
export function firstDay(now = Date.now()) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
}

export const newState = (token) => ({ token, files: {}, seen: {}, days: {}, limits: {} });

/**
 * Reads what is new in the logs since the last time and adds it to `state`. Returns the day totals that changed.
 * A resumed or forked chat is copied into a new file, so every answer is counted by its id, once.
 */
export function readLogs(state, { claude = [], codex = [] }, now = Date.now()) {
  const since = firstDay(now), month = since.slice(0, 7), changed = new Set();
  for (const m of Object.keys(state.seen)) if (m < month) delete state.seen[m];
  for (const k of Object.keys(state.days)) if (k < since) delete state.days[k];
  const seen = new Set(Object.values(state.seen).flat());

  const add = (day, tool, model, counts) => {
    if (!counts.some(Boolean)) return;
    const key = `${day} ${tool} ${model}`;
    state.days[key] = (state.days[key] ?? [0, 0, 0, 0, 0]).map((v, i) => v + counts[i]);
    changed.add(key);
  };
  const firstTime = (day, id) => {
    const short = String(id).slice(-12);
    if (seen.has(short)) return false;
    seen.add(short);
    (state.seen[day.slice(0, 7)] ??= []).push(short);
    return true;
  };
  const read = {
    claude: [['"usage":{'], (j, file) => {
      const m = j.message, day = String(j.timestamp).slice(0, 10);
      if (j.type !== 'assistant' || !m?.usage || !m.id || !m.model || m.model === '<synthetic>' || !(day >= since)) return;
      const counts = claudeCounts(m.usage);
      if (file.last?.[0] === m.id) { // the same answer again, further along: add only what is new
        const before = file.last[1];
        add(day, 'claude', m.model, counts.map((v, i) => Math.max(0, v - before[i])));
        file.last[1] = counts.map((v, i) => Math.max(v, before[i]));
      } else if (firstTime(day, m.id)) {
        add(day, 'claude', m.model, counts);
        file.last = [m.id, counts];
      }
    }],
    codex: [['"token_usage_record"', '"rate_limits":{'], (j) => {
      const p = j.payload, day = String(j.timestamp).slice(0, 10);
      if (!p || !(day >= since)) return;
      if (j.type === 'token_usage_record' && p.usage && p.response_id && p.model) {
        if (firstTime(day, p.response_id)) add(day, 'codex', p.model, codexCounts(p.usage));
      } else if (p.type === 'token_count' && p.rate_limits && [undefined, null, 'codex'].includes(p.rate_limits.limit_id)) {
        const at = time(j.timestamp), windows = codexWindows(p.rate_limits);
        if (windows.length && at > (state.limits.codex?.read_at ?? 0)) state.limits.codex = { read_at: at, windows };
      }
    }],
  };

  const files = {};
  for (const [tool, dirs] of [['claude', claude], ['codex', codex]]) {
    const [marks, onLine] = read[tool];
    for (const { name, size, mtimeMs } of logFiles(dirs)) {
      let file = state.files[name];
      if (!file && mtimeMs < Date.parse(since)) continue;
      if (!file || file.at > size) file = { at: 0 }; // new, or written afresh
      files[name] = file;
      if (file.at === size) continue;
      try {
        file.at = newLines(name, file.at, marks, (line) => {
          let j;
          try { j = JSON.parse(line); } catch { return; }
          if (j) onLine(j, file);
        });
      } catch {} // moved or locked right now: the next run gets it
    }
  }
  state.files = files;
  return [...changed].map((key) => row(key, state.days[key]));
}

function row(key, [input, output, read, write, long]) {
  const [day, tool, ...model] = key.split(' ');
  return { day, tool, model: model.join(' '), input, output, read, write, long };
}

/** Tokens per tool in this month, for the terminal. */
export function monthTotals(state, now = Date.now()) {
  const month = new Date(now).toISOString().slice(0, 7), out = {};
  for (const [key, c] of Object.entries(state.days)) {
    const r = row(key, c);
    if (r.day.startsWith(month)) out[r.tool] = (out[r.tool] ?? 0) + r.input + r.output;
  }
  return out;
}
