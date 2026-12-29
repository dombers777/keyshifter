#!/usr/bin/env node
// KeyShifter CLI: connect coding agents to https://keyshifter.app. No dependencies, no telemetry.
// The token is only ever sent to keyshifter.app and only written to the agent configs the user picks, or by "usage" to
// ~/.keyshifter/usage.json, or by "connect fallback" to ~/.keyshifter/fallback. The KeyShifter app for Mac runs this same
// file for its Connect buttons.

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { constants, homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLAUDE_REMOVE, DASHBOARD, KEYS_PAGE, MCP_URL, PROVIDERS, SITE, SKIP_DIRS, claudeArgs, cleanToken, codexArgs, envLines, fileKind,
  OWN_LOGIN, anthropicEnv, findProvider, isToken, mask, mergeCodexConfig, mergeCursorConfig, otherSignIn, redact, redactKeys, runEnv, savedToken, scanText,
} from '../lib/core.js';
import { accountId, claudeAccount, claudeLimits, newState, readLogs, rows, totals, upgrade } from '../lib/usage.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const RUN = 'npx github:dombers777/keyshifter';
const HOME = homedir();
const CURSOR_FILE = path.join(HOME, '.cursor', 'mcp.json');
const CODEX_FILE = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'config.toml');
const tilde = (p) => (p === HOME || p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p);
const say = (s = '') => process.stdout.write(s + '\n');

const HELP = `KeyShifter ${VERSION}: connect your coding agents to ${SITE}

Usage: ${RUN} <command>

Commands:
  setup             Connect Claude Code, Cursor and Codex to the KeyShifter MCP server
  connect <tool> [token]
                    The same for one tool and without questions: claude-code, codex, cursor, or usage
                    (the usage command below, kept up to date). The dashboard gives you this line.
  connect fallback [token]
                    Your own key for when a plan is used up. Saves the token, and shows how to go on with
                    Claude Code or Codex. --stop instead of the token deletes it again
  run -- <command>  Start a program with your keys, without a .env file. It gets a KeyShifter token and
                    each pool's address as environment variables, for this run only.
      --pool <name> Only this pool. Can be repeated
  env [provider]    Print the .env lines that send a provider's SDK through the KeyShifter proxy
  doctor            Check your access token against keyshifter.app
  scan [dir]        Find API keys in plain text: .env files under dir (default: this folder),
                    shell history and agent configs. Prints masked keys and how to move them.
      --no-home     Only scan dir, not your shell history and home folder agent configs
      --json        Print the masked findings as JSON
  usage             Show what your Claude Code and Codex accounts used, and how much of each plan is
                    left, on your Spending page. Adds up the token counts in their log files on
                    this computer and sends only totals. Run it again any time to update.
      --add <dir>   Also count an account that keeps its logs in another folder
      --stop        Stop the background updates and delete the saved token
  --help, -h        Show this help
  --version, -v     Show the version

You need an access token (ks_…). Create one in the dashboard: ${DASHBOARD}
doctor reads the token from KEYSHIFTER_TOKEN if it is set, otherwise it asks for it. run uses that one too, or the
one you connected Claude Code, Codex or Cursor with.
scan only reads files and makes no network calls. It exits with 0 when it finds no keys, 1 when it
finds some (so it works as a pre-commit or CI check) and 2 on an error.`;

// ---------- Terminal input ----------
/** Reads one line in raw mode. Hidden input echoes * so the token never appears on screen. */
function ask(question, { hidden = false } = {}) {
  const { stdin, stdout } = process;
  stdout.write(question);
  return new Promise((resolve) => {
    let value = '';
    const cleanup = () => { stdin.off('data', onData); stdin.setRawMode(false); stdin.pause(); };
    const onData = (chunk) => {
      if (chunk.startsWith('\x1b')) return; // arrow keys and other escape sequences
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { cleanup(); stdout.write('\n'); return resolve(value.trim()); }
        if (ch === '\u0003' || ch === '\u0004') { cleanup(); stdout.write('\nCancelled.\n'); process.exit(1); }
        if (ch === '\u007f' || ch === '\b') {
          if (value) { value = value.slice(0, -1); stdout.write('\b \b'); }
        } else if (ch >= ' ') {
          value += ch;
          stdout.write(hidden ? '*' : ch);
        }
      }
    };
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function yes(question, dflt) {
  const a = (await ask(`${question} ${dflt ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
  return a ? a.startsWith('y') : dflt;
}

const NOT_A_TOKEN = 'That does not look like a KeyShifter token. It should look like ks_<16 hex characters>_<43 characters>.';

async function askToken(where = [`Paste your KeyShifter access token. It starts with ks_ and is shown once, when you create a`, `connection at ${DASHBOARD}. The input is hidden.`]) {
  where.forEach((l) => say(l));
  for (let i = 0; i < 3; i++) {
    const t = cleanToken(await ask('Token: ', { hidden: true }));
    if (!t) throw new Error('No token entered.');
    if (isToken(t)) return t;
    say(NOT_A_TOKEN);
  }
  throw new Error('No valid token entered.');
}

function needTerminal(cmd) {
  if (!process.stdin.isTTY) throw new Error(`"${cmd}" asks questions, so run it in a terminal.`);
}

/** From the command, piped in (the Mac app does that, so it never shows in the list of running programs), or asked for. */
async function readToken(given) {
  if (!given && process.stdin.isTTY) return askToken();
  const t = cleanToken(given ?? readFileSync(0, 'utf8'));
  if (!isToken(t)) throw new Error(NOT_A_TOKEN);
  return t;
}

// ---------- keyshifter.app ----------
/** One MCP call. The answer's result, or why there is none. */
async function mcp(token, method, params) {
  let res;
  try {
    res = await fetch(MCP_URL, {
      method: 'POST',
      redirect: 'error', // a redirect must never carry the token to another host
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
  } catch (e) {
    const why = e?.name === 'TimeoutError' ? 'no answer within 15 seconds' : e?.cause?.code ?? e?.message ?? 'network error';
    return { ok: false, offline: true, message: `Could not reach keyshifter.app (${why}). Check your internet connection.` };
  }
  const body = await res.json().catch(() => null);
  const server = body?.error?.message ? redact(body.error.message, token) : null;
  if (res.status === 401) {
    return { ok: false, message: 'keyshifter.app does not accept this token. It may have been revoked, or only part of it was copied. Create a new connection in the dashboard.' };
  }
  if (res.status === 429) return { ok: false, message: 'Too many requests from this connection. Wait a minute and try again.' };
  if (!res.ok) return { ok: false, message: server ?? `keyshifter.app answered with HTTP ${res.status}.` };
  return body?.result ? { ok: true, result: body.result } : { ok: false, message: server ?? UNKNOWN_ANSWER };
}
const UNKNOWN_ANSWER = 'keyshifter.app sent an answer this tool does not understand. Try again later.';

/** Authenticated and read-only: changes nothing in the vault. */
async function checkToken(token) {
  const r = await mcp(token, 'tools/list');
  if (!r.ok) return r;
  return Array.isArray(r.result.tools) ? { ok: true, tools: r.result.tools.map((t) => t.name) } : { ok: false, message: UNKNOWN_ANSWER };
}

// ---------- Agents ----------
function which(cmd) {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, cmd + ext);
      try { if (statSync(p).isFile()) return p; } catch {}
    }
  }
  return null;
}

/** Copies an existing file next to itself before we change it. */
function backup(file) {
  if (!existsSync(file)) return null;
  const copy = `${file}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  writeFileSync(copy, readFileSync(file), { mode: 0o600 }); // a plain copy keeps the old rights, and it may hold a token
  return copy;
}

// Each of these throws when it could not connect, and replaces the token of an earlier connection.

function connectClaude(token) {
  const bin = claudeProgram();
  if (!bin) throw new Error('Claude Code was not found on this computer. Install it, then try again.');
  // .cmd shims on Windows need a shell, and a shell needs quoted arguments. Every argument here is quote-free.
  const shell = /\.(cmd|bat)$/i.test(bin);
  const run = (args) => {
    const r = shell
      ? spawnSync(`"${bin}"`, args.map((a) => `"${a}"`), { encoding: 'utf8', shell: true })
      : spawnSync(bin, args, { encoding: 'utf8' });
    return r.status === 0 ? null : redact(`${r.stderr ?? ''}${r.stdout ?? ''}`.trim() || r.error?.message || `it stopped (${r.signal ?? r.status})`, token);
  };
  let problem = run(claudeArgs(token));
  if (/already exists/i.test(problem ?? '')) problem = run(CLAUDE_REMOVE) ?? run(claudeArgs(token));
  if (problem) throw new Error(`Claude Code could not add KeyShifter: ${problem}`);
  say('  Added the keyshifter MCP server to Claude Code for every folder (--scope user).');
}

/** Puts keyshifter into a settings file, after a copy of the old one. `merge` returns the new text or throws. */
function connectFile(file, merge, token) {
  let text, next;
  try {
    text = existsSync(file) ? readFileSync(file, 'utf8') : null;
    next = merge(text, token);
  } catch (e) {
    throw new Error(`${tilde(file)} was not changed: ${e.message}. Remove its keyshifter entry or fix the file, then try again.`);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const copy = backup(file);
  writeFileSync(file, next, { mode: 0o600 });
  chmodSync(file, 0o600); // an older file keeps its own rights, and now it holds a token
  say(`  Added keyshifter to ${tilde(file)}. The rest of the file is unchanged.`);
  if (copy) say(`  The previous file is saved as ${tilde(copy)}.`);
}

const AGENTS = [
  { id: 'claude-code', name: 'Claude Code', found: () => !!claudeProgram(), connect: connectClaude },
  { id: 'cursor', name: 'Cursor', found: () => existsSync(path.dirname(CURSOR_FILE)), connect: (t) => connectFile(CURSOR_FILE, mergeCursorConfig, t) },
  { id: 'codex', name: 'Codex', found: () => !!which('codex') || existsSync(path.dirname(CODEX_FILE)), connect: (t) => connectFile(CODEX_FILE, mergeCodexConfig, t) },
];

// ---------- Commands ----------
async function setup() {
  needTerminal('setup');
  say('KeyShifter setup\n');
  say('This connects your coding agents to the KeyShifter MCP server, so they can use your API keys');
  say('through KeyShifter without ever seeing them.\n');
  const token = await askToken();
  process.stdout.write(`Checking ${mask(token)} with keyshifter.app... `);
  const check = await checkToken(token);
  if (check.ok) say('OK.\n');
  else if (check.offline) say(`skipped.\n${check.message} Continuing anyway.\n`);
  else throw new Error(check.message);

  const picked = [];
  for (const a of AGENTS) {
    const found = a.found();
    if (await yes(`Connect ${a.name}? (${found ? 'found on this computer' : 'not found'})`, found)) picked.push(a);
  }
  if (!picked.length) {
    say('\nNothing to do. Run setup again when you want to connect an agent.');
    return 0;
  }
  let failed = 0;
  for (const a of picked) {
    say(`\n${a.name}`);
    try { a.connect(token); } catch (e) { say(`  ${e.message}`); failed++; }
  }
  say(`\n${failed ? 'Finished, but not everything is connected (see above).' : 'Done.'} Connected agents can now call list_key_pools and setup_project_env.`);
  say(`Check the token any time with: ${RUN} doctor`);
  return 0;
}

/** One tool, no questions. */
async function connect([tool, given]) {
  if (tool === 'fallback') return connectFallback(given);
  const agent = AGENTS.find((a) => a.id === tool);
  if (!agent && tool !== 'usage') throw new Error(`Usage: ${RUN} connect <${AGENTS.map((a) => a.id).join(' | ')} | usage | fallback> [token]`);
  const token = await readToken(given);
  if (!agent) return usage([], token);
  if (!agent.found()) throw new Error(`${agent.name} was not found on this computer. Install it and open it once, then try again.`);
  const check = await checkToken(token);
  if (!check.ok) throw new Error(check.message);
  agent.connect(token);
  say(`\nDone. Open a new chat in ${agent.name} and ask: "Which KeyShifter pools can you use?"`);
  return 0;
}

function env(arg) {
  const p = findProvider(arg);
  if (!p) {
    if (arg) process.stderr.write(`Unknown provider "${arg}".\n\n`);
    say(`Usage: ${RUN} env <provider>\n\nProviders:`);
    for (const x of PROVIDERS) say(`  ${x.id.padEnd(12)}${x.name}`);
    say(`\nExample: ${RUN} env openai >> .env`);
    return arg ? 1 : 0;
  }
  say(envLines(p).join('\n'));
  // Notes go to stderr so "env openai >> .env" writes only the two lines.
  process.stderr.write([
    '',
    `# Replace ks_YOUR_TOKEN with a KeyShifter token that can use your ${p.name} pool. Keep .env out of git.`,
    `# The URL assumes the pool's default URL name "${p.pool}". The Keys page in the dashboard shows the exact one.`,
    '# An agent connected over MCP can do this for you with setup_project_env, which also creates the token.',
    '',
  ].join('\n'));
  return 0;
}

async function doctor() {
  let token = cleanToken(process.env.KEYSHIFTER_TOKEN);
  if (token) {
    if (!isToken(token)) throw new Error('KEYSHIFTER_TOKEN is set, but it does not look like a KeyShifter token (ks_…).');
    say('Using the token from KEYSHIFTER_TOKEN.');
  } else {
    if (!process.stdin.isTTY) throw new Error('doctor needs a token: set KEYSHIFTER_TOKEN, or run it in a terminal so it can ask.');
    token = await askToken();
  }
  say(`Checking ${mask(token)} against ${MCP_URL}`);
  const check = await checkToken(token);
  if (!check.ok) throw new Error(check.message);
  say(`OK. The token works and this connection offers ${check.tools.length} KeyShifter tools.`);
  if (check.tools.includes('reveal_active_key')) say('Note: revealing raw keys is switched on for this connection.');
  if (existsSync(CODEX_FILE) && /^\s*bearer_token_env_var\s*=\s*"KEYSHIFTER_TOKEN"/m.test(readFileSync(CODEX_FILE, 'utf8')) && !process.env.KEYSHIFTER_TOKEN) {
    say(`Note: ${tilde(CODEX_FILE)} takes the token from KEYSHIFTER_TOKEN, which is not set in this shell, so Codex cannot sign in. "${RUN} connect codex" fixes that.`);
  }
  return 0;
}

async function listPools(token) {
  const answer = await mcp(token, 'tools/call', { name: 'list_key_pools', arguments: {} });
  if (!answer.ok) throw new Error(answer.message);
  let pools;
  try { ({ pools } = JSON.parse(answer.result.content[0].text)); } catch {}
  if (!Array.isArray(pools)) throw new Error(UNKNOWN_ANSWER);
  return pools;
}

/** Saves the token that run uses for Claude Code and Codex. Changes nothing in their settings. */
async function connectFallback(given) {
  if (given === '--stop') {
    say(existsSync(FALLBACK_FILE) ? `The token is deleted. You can revoke the connection at ${DASHBOARD}.` : 'There was no token.');
    rmSync(FALLBACK_FILE, { force: true });
    return 0;
  }
  const token = await readToken(given), pools = await listPools(token);
  const start = Object.entries(OWN_LOGIN).flatMap(([program, key]) => {
    const pool = pools.find((p) => p.env?.key === key);
    return pool ? [`  ${RUN} run --pool ${pool.pool} -- ${program}${program === 'claude' ? ' --continue' : ''}`] : [];
  });
  if (!start.length) throw new Error(`This connection can't use an Anthropic or OpenAI key. Give it one at ${DASHBOARD}.`);
  mkdirSync(path.dirname(FALLBACK_FILE), { recursive: true, mode: 0o700 });
  rmSync(FALLBACK_FILE, { force: true }); // so the file is new, and only you can read it
  writeFileSync(FALLBACK_FILE, token, { mode: 0o600 });
  say(`Done. When a plan is used up, quit the program and start it on your own key, in the same folder:\n${start.join('\n')}`);
  say('To return to the plan, start it the way you always do.');
  return 0;
}

// ---------- run ----------
async function run(args) {
  const only = [];
  while (args[0] === '--pool' && args[1]) only.push(...args.splice(0, 2).slice(1));
  if (args[0] === '--') args.shift();
  const [program, ...rest] = args;
  if (!program || program.startsWith('--')) throw new Error(`Usage: ${RUN} run [--pool <name>] -- <command>\nExample: ${RUN} run -- npm run dev`);

  const read = (file, toml) => (existsSync(file) ? savedToken(readFileSync(file, 'utf8'), toml) : null);
  const name = path.basename(program).replace(/\.\w+$/, '');
  const fallback = only.length && name in OWN_LOGIN && existsSync(FALLBACK_FILE) ? readFileSync(FALLBACK_FILE, 'utf8') : null;
  const token = cleanToken(process.env.KEYSHIFTER_TOKEN) || fallback || read(path.join(HOME, '.claude.json')) || read(CODEX_FILE, true) || read(CURSOR_FILE);
  if (!token) throw new Error(`No KeyShifter token on this computer yet. Connect Claude Code, Codex or Cursor at ${DASHBOARD}, or set KEYSHIFTER_TOKEN.`);
  if (!isToken(token)) throw new Error('KEYSHIFTER_TOKEN is set, but it does not look like a KeyShifter token (ks_…).');

  const pools = await listPools(token);
  const { vars, names, left } = runEnv(pools, token, name, only);
  if (!names.length && !left.length) throw new Error(`This connection can't use any pools yet. Give it one at ${DASHBOARD}.`);
  // To stderr, so the program's own output stays clean.
  if (names.length) process.stderr.write(`KeyShifter: ${names.join(', ')} ready for ${program}.\n`);
  for (const p of left) process.stderr.write(`KeyShifter: ${program} keeps its own login. To pay with your ${p.name} keys instead, add --pool ${p.pool}\n`);

  if (name === 'codex') rest.unshift(...codexArgs(vars));
  if (name === 'claude' && vars.ANTHROPIC_BASE_URL) {
    for (const file of [path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'settings.json'), ...['settings.json', 'settings.local.json'].map((f) => path.resolve('.claude', f))]) {
      const other = existsSync(file) && otherSignIn(readFileSync(file, 'utf8'));
      if (other) throw new Error(`${tilde(file)} sets "${other}", and Claude Code would use that with this address. Remove it there first.`);
    }
  }
  const windows = process.platform === 'win32'; // npm and npx are .cmd files there, which only a shell can start
  const child = spawn(program, windows ? rest.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)) : rest, { stdio: 'inherit', shell: windows, env: anthropicEnv(process.env, vars, name) });
  process.on('SIGINT', () => {}); // Ctrl-C reaches the program directly, and it decides when to stop
  for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => child.kill(s));
  return new Promise((resolve, reject) => {
    child.on('error', (e) => reject(new Error(e.code === 'ENOENT' ? `"${program}" was not found.` : e.message)));
    child.on('exit', (code, signal) => resolve(code ?? 128 + (constants.signals[signal] ?? 0)));
  });
}

// ---------- scan ----------
const MAX_DEPTH = 8; // folder levels below the scanned folder
const MAX_ENTRIES = 100_000; // files and folders looked at, so even a scan of a huge tree ends quickly
const MAX_ENV_BYTES = 1 << 20; // .env files are a few KB; one this big is something else
const MAX_OTHER_BYTES = 64 << 20; // shell history and ~/.claude.json can be large
const show = (p) => redactKeys(tilde(p)).replace(/[\x00-\x1f\x7f]/g, '?'); // a file name must not send terminal escapes
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Shell history and agent configs outside the project. Missing files are skipped later. */
function homeFiles() {
  const data = process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share');
  const appData = process.env.APPDATA;
  const claudeDir = path.join(HOME, '.claude');
  let settings = [];
  try { settings = readdirSync(claudeDir).filter((n) => fileKind(n, '.claude')).map((n) => path.join(claudeDir, n)); } catch {}
  const configs = [
    path.join(HOME, '.claude.json'), ...settings, CURSOR_FILE, CODEX_FILE,
    path.join(HOME, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
    path.join(HOME, '.config', 'Claude', 'claude_desktop_config.json'),
    appData && path.join(appData, 'Claude', 'claude_desktop_config.json'),
  ];
  const histories = [
    ['zsh', path.join(HOME, '.zsh_history')],
    ['bash', path.join(HOME, '.bash_history')],
    ['fish', path.join(data, 'fish', 'fish_history')],
    ['powershell', path.join(data, 'powershell', 'PSReadLine', 'ConsoleHost_history.txt')],
    ['powershell', appData && path.join(appData, 'Microsoft', 'Windows', 'PowerShell', 'PSReadLine', 'ConsoleHost_history.txt')],
  ];
  return [
    ...configs.filter(Boolean).map((p) => ({ path: p, kind: 'config' })),
    ...histories.filter(([, p]) => p).map(([shell, p]) => ({ path: p, kind: 'history', shell })),
  ];
}

/** Breadth-first, so shallow files are checked first when a limit is hit. Symlinked folders are not followed. */
function walk(root, warnings) {
  const found = [];
  const queue = [[root, 0]];
  let entries = 0;
  let deep = false;
  for (let i = 0; i < queue.length; i++) {
    const [dir, depth] = queue[i];
    let list;
    try { list = readdirSync(dir, { withFileTypes: true }); } catch { continue; } // a folder we may not read
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of list) {
      if (++entries > MAX_ENTRIES) {
        warnings.push(`Stopped after ${MAX_ENTRIES.toLocaleString('en')} files and folders. Scan a smaller folder to check the rest.`);
        return found;
      }
      const p = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name) || existsSync(path.join(p, 'pyvenv.cfg'))) continue; // pyvenv.cfg: a Python virtualenv
        if (depth < MAX_DEPTH) queue.push([p, depth + 1]);
        else deep = true;
      } else {
        const kind = fileKind(d.name, path.basename(dir));
        if (kind) found.push({ path: p, kind });
      }
    }
  }
  if (deep) warnings.push(`Folders more than ${MAX_DEPTH} levels below ${show(root)} were not checked.`);
  return found;
}

/** { text } or { skip: reason }, or null when the file does not exist. */
function readText(file, max) {
  let st;
  try { st = statSync(file); } catch { return null; }
  if (!st.isFile()) return null;
  if (st.size > max) return { skip: `larger than ${max >> 20} MB` };
  try {
    const text = readFileSync(file, 'utf8');
    return text.includes('\0') ? { skip: 'binary file' } : { text };
  } catch (e) {
    return { skip: e?.code ?? 'could not read it' };
  }
}

const GIT_ENV = {
  // Set inside git hooks. They point at the hook's repo and give wrong answers for a nested repo in the scanned folder.
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k))),
  // Never fetch what a partial clone lacks: scan is offline, and the repo's config picks the program that fetches.
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '!', // the same for older versions of git. A word would allow a remote helper of that name, even a repo's alias.
};
// A repo's own config must not get to run a program because we looked at it.
const GIT_SAFE = ['core.fsmonitor=false', 'core.hooksPath=/dev/null', 'fetch.bundleURI=', 'safe.bareRepository=explicit'].flatMap((c) => ['-c', c]);

/** 'committed', 'in-history' (no longer tracked, still in past commits), 'ignored', 'not-ignored', or null outside a repo. */
function gitStatus(file) {
  const git = (...args) => spawnSync('git', [...GIT_SAFE, '-C', path.dirname(file), ...args, '--', path.basename(file)],
    { encoding: 'utf8', env: GIT_ENV, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const tracked = git('ls-files', '--error-unmatch');
  if (tracked.error || tracked.status === null || tracked.status > 1) return null; // no git, timed out, or not a repo
  if (tracked.status === 0) return 'committed';
  // Not git log: with log.showSignature it runs the repo's gpg.program.
  if (git('rev-list', '--all', '-1').stdout?.trim()) return 'in-history';
  return git('check-ignore', '-q').status === 0 ? 'ignored' : 'not-ignored';
}

const GIT_LABEL = { committed: 'committed to git: rotate these keys', 'in-history': 'in git history: rotate these keys', ignored: 'gitignored', 'not-ignored': 'not gitignored' };
const KIND_LABEL = { history: 'shell history', config: 'agent config' };

/** Word-wraps a paragraph to 100 columns, with `pad` in front of every line after the first. */
function wrap(text, pad) {
  const lines = [''];
  for (const word of text.split(' ')) {
    if (lines.at(-1) && pad.length + lines.at(-1).length + word.length >= 100) lines.push('');
    lines[lines.length - 1] += (lines.at(-1) ? ' ' : '') + word;
  }
  return lines.join(`\n${pad}`);
}

function nextSteps(files) {
  const all = files.flatMap((f) => f.findings);
  const presets = [...new Set(all.map((x) => x.env).filter(Boolean))];
  const noPreset = [...new Set(all.filter((x) => !x.env).map((x) => x.provider))];
  const shells = new Set(files.filter((f) => f.kind === 'history').map((f) => f.shell));
  const unignored = files.filter((f) => f.kind === 'env' && f.git === 'not-ignored');
  const steps = [];
  if (files.some((f) => f.git === 'committed' || f.git === 'in-history')) {
    steps.push(['Rotate the keys in files marked "committed to git" or "in git history". Anyone with a copy of the repository can read them, and deleting the file now does not remove it from past commits. Create a new key at the provider, delete the old one, and import the new key in the next step.']);
  }
  steps.push([`Move the keys into KeyShifter. Open ${KEYS_PAGE}, click "Import .env" and paste the KEY=value lines, or drop in the .env file. Check the list and click "Encrypt and import". The keys are encrypted in your browser before anything is uploaded. Keys it does not recognize start unticked: pick "Other (storage only)" for them to keep them anyway.`]);
  steps.push([
    ...(presets.length ? [
      'Replace each raw key with a KeyShifter token and proxy URL. These print the lines to use:',
      ...presets.map((id) => `$ ${RUN} env ${id}`),
      `Put the two lines where the raw key was, and replace ks_YOUR_TOKEN with a token from ${DASHBOARD}. In an agent config, set the same two values in that server's env.`,
    ] : ['Delete the raw keys from these files once they are in KeyShifter.']),
    all.some((x) => x.provider === 'OpenAI-style') && '"OpenAI-style" keys (sk-…) can also belong to DeepSeek or another provider that uses the same format. Run env without a provider to see the list.',
    noPreset.length && `There is no proxy preset for ${noPreset.join(', ')}. KeyShifter can still store those keys, and you can add any other HTTP API as a custom pool on the Keys page.`,
  ]);
  if (shells.size) {
    steps.push([
      'Delete the keys from your shell history, then rotate them at the provider: history files get copied into backups and synced dotfiles, so treat these keys as leaked.',
      (shells.has('zsh') || shells.has('bash')) && 'zsh and bash: close your other terminal windows first, because a running shell can write the old lines back. Open the history file in a text editor, delete the lines listed above and save. Then leave this terminal with "unset HISTFILE; exit" so it does not save its history either, and open a new one.',
      shells.has('fish') && 'fish: run "history delete --contains <prefix>" with the start of the key shown above, for example sk-proj-, and pick the lines to delete.',
      shells.has('powershell') && 'PowerShell: close your other PowerShell windows, delete the lines in the history file listed above, save, and start a new session.',
    ]);
  }
  if (unignored.length) {
    steps.push([`Add ${unignored.map((f) => show(f.path)).join(', ')} to .gitignore, so ${unignored.length === 1 ? 'it is' : 'they are'} never committed.`]);
  }
  say('\nNext steps');
  steps.forEach((parts, i) => {
    say();
    parts.filter(Boolean).forEach((p, j) => say(p.startsWith('$ ') ? `      ${p.slice(2)}` : `${j ? '   ' : `${i + 1}. `}${wrap(p, '   ')}`));
  });
}

function scan(args) {
  try {
    let dir = null;
    const flags = new Set();
    for (const a of args) {
      if (a === '--no-home' || a === '--json') flags.add(a);
      else if (a === '--help' || a === '-h') { say(HELP); return 0; }
      else if (a.startsWith('-')) throw new Error(`Unknown option${/^--?[a-z-]{1,20}$/.test(a) ? ` "${a}"` : ''}. scan takes a folder, --no-home and --json.`);
      else if (dir === null) dir = a;
      else throw new Error('scan takes one folder.');
    }
    const root = path.resolve(dir ?? '.');
    let st;
    try { st = statSync(root); } catch { throw new Error(`No such folder: ${show(root)}`); }
    if (!st.isDirectory()) throw new Error(`Not a folder: ${show(root)}`);

    const warnings = [];
    const seen = new Set();
    const files = [];
    let checked = 0;
    for (const f of [...walk(root, warnings), ...(flags.has('--no-home') ? [] : homeFiles())]) {
      if (seen.has(f.path)) continue; // scanning ~ finds ~/.claude/settings.json twice
      seen.add(f.path);
      const r = readText(f.path, f.kind === 'env' ? MAX_ENV_BYTES : MAX_OTHER_BYTES);
      if (!r) continue;
      if (r.skip) { warnings.push(`Skipped ${show(f.path)}: ${r.skip}.`); continue; }
      checked++;
      const findings = scanText(r.text, { env: f.kind === 'env' });
      if (findings.length) files.push({ ...f, git: gitStatus(f.path), findings });
    }

    if (flags.has('--json')) {
      const findings = files.flatMap((f) => f.findings.map(({ env, ...x }) => ({ file: f.path, ...x, source: f.kind, git: f.git })));
      say(JSON.stringify({ dir: root, filesChecked: checked, findings, warnings }, null, 2));
      return findings.length ? 1 : 0;
    }
    const total = files.reduce((n, f) => n + f.findings.length, 0);
    const where = `${show(root)}${flags.has('--no-home') ? '' : ', shell history and agent configs'}`;
    say(total
      ? `Found ${plural(total, 'API key')} in ${plural(files.length, 'file')}. Checked ${plural(checked, 'file')} in ${where}.`
      : `No API keys found. Checked ${plural(checked, 'file')} in ${where}.`);
    for (const w of warnings) say(`Note: ${w}`);
    if (!total) return 0;
    for (const f of files) {
      const label = [KIND_LABEL[f.kind], GIT_LABEL[f.git]].filter(Boolean).join(', ');
      say(`\n${show(f.path)}${label ? `  (${label})` : ''}`);
      const rows = f.findings.map((x) => [`${show(f.path)}:${x.line}`, x.provider, x.masked, x.name ?? '']);
      const width = [0, 1, 2].map((c) => Math.max(...rows.map((r) => r[c].length)));
      for (const r of rows) say(`  ${r.map((c, i) => (i < 3 ? c.padEnd(width[i]) : c)).join('  ')}`.trimEnd());
    }
    nextSteps(files);
    return 1;
  } catch (e) {
    process.stderr.write(`${redactKeys(e?.message ?? e)}\n`);
    return 2;
  }
}

// ---------- usage ----------
const USAGE_DIR = path.join(HOME, '.keyshifter');
const FALLBACK_FILE = path.join(USAGE_DIR, 'fallback'); // the token for when a plan is used up
const USAGE_FILE = path.join(USAGE_DIR, 'usage.json'); // the token and how far the logs were read
const USAGE_COPY = path.join(USAGE_DIR, 'cli'); // what the background job runs, because npx may delete its own copy
const SPENDING = `${SITE}/#/spending`;
const JOB = 'app.keyshifter.usage';
const JOB_FILE = path.join(HOME, 'Library', 'LaunchAgents', `${JOB}.plist`);
const JOB_MINUTES = 15;
const CLAUDE_MINUTES = 30; // asking Claude Code for its limits takes it several seconds of work
const TOOL_NAMES = { claude: 'Claude Code', codex: 'Codex' };
const CLAUDE_HOME = path.join(HOME, '.claude');
const LOG_FOLDERS = { claude: ['projects'], codex: ['sessions', 'archived_sessions'] };

const toolOf = (home) => Object.keys(LOG_FOLDERS).find((t) => LOG_FOLDERS[t].some((d) => existsSync(path.join(home, d))));

/**
 * The folders where Claude Code and Codex keep their logs. People with several accounts give each its own, such as
 * ~/.claude-work, so every ~/.claude* and ~/.codex* is looked at. `known` are the ones from before and from --add.
 */
function logHomes(known = []) {
  let near = [];
  try { near = readdirSync(HOME).filter((n) => /^\.(claude|codex)/.test(n)).map((n) => path.join(HOME, n)); } catch {}
  const all = [process.env.CLAUDE_CONFIG_DIR, path.dirname(CODEX_FILE), CLAUDE_HOME, ...near, path.join(HOME, '.config', 'claude'), ...known];
  return [...new Set(all.filter(Boolean).map((d) => path.resolve(d)))].filter(toolOf);
}

const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

/** Which account is signed in there. This is in Claude Code's settings. Its login is kept elsewhere and never read. */
const signedIn = (home) => claudeAccount(readJson(path.join(home === CLAUDE_HOME ? HOME : home, '.claude.json'))?.oauthAccount);

function logSources(homes) {
  const seen = new Set(), out = [];
  for (const home of homes) {
    const tool = toolOf(home), account = tool === 'claude' ? signedIn(home) : null;
    for (const d of LOG_FOLDERS[tool]) {
      let dir;
      try { dir = realpathSync(path.join(home, d)); } catch { continue; }
      if (!seen.has(dir)) out.push({ tool, dir, account }); // accounts can share one folder through a link
      seen.add(dir);
    }
  }
  return out;
}

/** The Claude app keeps its chats in a folder per account, so chats from before an account switch are told apart too. */
function appChats() {
  const root = path.join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code-sessions'), out = {};
  const list = (dir) => { try { return readdirSync(dir); } catch { return []; } };
  for (const a of list(root)) for (const org of list(path.join(root, a))) for (const f of list(path.join(root, a, org))) {
    const id = f.endsWith('.json') && readJson(path.join(root, a, org, f))?.cliSessionId;
    if (id) out[id] = { id: accountId('claude', `${a}/${org}`) };
  }
  return out;
}

async function sendUsage(token, { days = [], activity = [], accounts = [], fresh = false } = {}) {
  for (let i = 0; i === 0 || i < Math.max(days.length, activity.length); i += 1000) {
    let res;
    try {
      res = await fetch(`${SITE}/api/agent-usage`, {
        method: 'POST',
        redirect: 'error', // a redirect must never carry the token to another host
        signal: AbortSignal.timeout(30_000),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ days: days.slice(i, i + 1000), activity: activity.slice(i, i + 1000), accounts, fresh: fresh && i === 0 }),
      });
    } catch (e) {
      throw new Error(`Could not reach keyshifter.app (${e?.cause?.code ?? e?.name ?? 'network error'}). Check your internet connection.`);
    }
    if (res.ok) continue;
    const body = await res.json().catch(() => null);
    const error = new Error(typeof body?.error === 'string' ? redact(body.error, token) : `keyshifter.app answered with HTTP ${res.status}.`);
    error.refused = (res.status === 401 || res.status === 403) && res.status;
    throw error;
  }
}

/** Claude Code itself: the one on the PATH, or the newest copy inside the Claude app for Mac. */
function claudeProgram() {
  const own = which('claude');
  if (own) return own;
  const dir = path.join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code');
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && e.name === 'claude').map((e) => path.join(e.parentPath ?? e.path, e.name))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop() ?? null;
  } catch { return null; }
}

/** Asks Claude Code for its own /usage report. It answers without using the plan, and its login stays with it. */
function askClaudeLimits(home) {
  const program = claudeProgram();
  if (!program) return null;
  // So it also answers when this runs inside Claude Code, and only ever sends the plan's login to Anthropic: in a chat that
  // was started with run, the address in the environment is ours.
  const { CLAUDECODE, CLAUDE_CONFIG_DIR, ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, ...env } = process.env;
  if (home !== CLAUDE_HOME) env.CLAUDE_CONFIG_DIR = home;
  const r = spawnSync(program, [
    '-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', '',
  ], { cwd: tmpdir(), env, encoding: 'utf8', timeout: 90_000, maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  return claudeLimits(r.stdout);
}

function saveUsage(state) {
  mkdirSync(USAGE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(`${USAGE_FILE}.new`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${USAGE_FILE}.new`, USAGE_FILE);
}

const launchctl = (...args) => spawnSync('launchctl', args, { stdio: 'ignore' }).status === 0;

/** shortcut: background updates are for Macs only (launchd). Add a scheduled task when someone on Windows or Linux asks. */
function startJob() {
  const here = fileURLToPath(new URL('..', import.meta.url));
  if (path.resolve(here) !== USAGE_COPY) {
    for (const f of ['bin', 'lib', 'package.json']) cpSync(path.join(here, f), path.join(USAGE_COPY, f), { recursive: true });
  }
  const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  // The link on the PATH if it leads to this same Node: Homebrew deletes the folder in execPath when it upgrades Node.
  // Not fnm's link, which is made for one terminal window.
  const link = which('node');
  const node = link && !link.includes('fnm_multishells') && realpathSync(link) === process.execPath ? path.resolve(link) : process.execPath;
  const list = [node, path.join(USAGE_COPY, 'bin', 'keyshifter.js'), 'usage', '--background'];
  mkdirSync(path.dirname(JOB_FILE), { recursive: true });
  writeFileSync(JOB_FILE, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${JOB}</string>
  <key>ProgramArguments</key><array>${list.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(process.env.PATH ?? '')}</string></dict>
  <key>StartInterval</key><integer>${JOB_MINUTES * 60}</integer>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
`);
  const domain = `gui/${process.getuid()}`;
  launchctl('bootout', `${domain}/${JOB}`); // an older one
  return launchctl('bootstrap', domain, JOB_FILE);
}

function stopUsage() {
  rmSync(JOB_FILE, { force: true });
  rmSync(USAGE_FILE, { force: true });
  rmSync(USAGE_COPY, { recursive: true, force: true });
  if (process.platform === 'darwin') launchctl('bootout', `gui/${process.getuid()}/${JOB}`); // last: it may end this very process
}

const compact = (n) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);

/** `given`: a token for this computer, so don't ask anything. */
async function usage(args, given = null) {
  if (args[0] === '--stop') {
    stopUsage();
    say(`Stopped, and the saved token is deleted. To remove the numbers from your Spending page too, revoke the connection at ${DASHBOARD}.`);
    return 0;
  }
  const background = args[0] === '--background', extra = args[0] === '--add' && args[1] ? path.resolve(args[1]) : null;
  if (args.length && !background && !extra) throw new Error(`Unknown option "${args[0]}". Use --add <folder>, --stop, or no option.`);
  if (extra && !toolOf(extra)) throw new Error(`${tilde(extra)} has no Claude Code or Codex logs. It should contain a folder named "projects" or "sessions".`);
  const saved = readJson(USAGE_FILE);
  let state = upgrade(saved) ?? (isToken(saved?.token) ? newState(saved.token) : null);
  const first = !!given || !isToken(state?.token), old = given && isToken(state?.token) && state.token !== given ? state.token : null;
  if (given) {
    await sendUsage(given); // is this the right kind of token?
    // Logs from long ago may be deleted by now, so what was counted before moves to the new connection.
    state = state ? { ...state, token: given, sent: undefined } : newState(given);
  } else if (first) {
    if (background) return 1;
    needTerminal('usage');
    say('KeyShifter usage\n');
    say('Shows what your Claude Code and Codex accounts use, and how much of each plan is left, on your');
    say('Spending page. Their log files are read on this computer. Only totals, the limits and a shortened');
    say('account name (like do…@gmail.com) are sent. Your chats, file names and project names are not.\n');
    state = newState(await askToken([`Paste the token you get at ${SPENDING} when you press`, 'Connect this computer. The input is hidden.']));
    await sendUsage(state.token);
  }

  let unread;
  try {
    const homes = state.homes = logHomes([...(state.homes ?? []), extra]);
    const live = process.stdout.isTTY;
    let percent = -1;
    if (!background) say('Reading the logs on this computer. The first time can take a few minutes...');
    const changed = await readLogs(state, logSources(homes), {
      chats: appChats(),
      onProgress: (part) => {
        const next = Math.floor(part * 100);
        if (background || next === percent) return;
        percent = next;
        process.stdout.write(live ? `\r  ${percent}%  ` : `${percent}%\n`); // the Mac app reads the lines
      },
    });
    if (live) process.stdout.write('\r        \r');
    unread = changed.unread;
    const fresh = !state.sent, { days, activity } = fresh ? rows(state) : changed; // replaces what an older version sent
    if (days.some((d) => d.tool === 'claude')) state.claude_used = true;
    if (!background || (state.claude_used && Date.now() - (state.claude_asked ?? 0) > CLAUDE_MINUTES * 60_000)) {
      state.claude_asked = Date.now();
      state.claude_used = false;
      for (const home of homes.filter((h) => toolOf(h) === 'claude')) {
        const id = signedIn(home)?.id, limits = id && askClaudeLimits(home);
        if (limits && state.accounts[id]) state.accounts[id].limits = limits;
      }
    }
    // Nothing new: no request.
    const accounts = Object.values(state.accounts), now = JSON.stringify(accounts);
    if (!background || days.length || now !== state.sent) await sendUsage(state.token, { days, activity, accounts, fresh });
    state.sent = now;
    // The background job has its own copy of this program. An older one would not understand what is saved here and start over.
    if (!background && existsSync(JOB_FILE)) startJob();
    saveUsage(state); // only after sending, so a failed run is made up for by the next one
    if (old) await sendUsage(old, { fresh: true }).catch(() => {}); // or the same account would count this computer twice
  } catch (e) {
    if (background && e.refused) stopUsage(); // revoked in the dashboard
    else if (e.refused === 401) e.message += ` To use a new token, open ${SPENDING} and press Connect this computer.`;
    throw e;
  }
  if (background) return 0;

  const used = totals(state);
  for (const a of Object.values(state.accounts)) {
    const t = used[a.id], limits = a.limits?.windows.filter((w) => !w.resets_at || w.resets_at > Date.now()).map((w) => `${w.name} ${Math.round(w.percent)}%`).join(', ');
    say(`  ${[TOOL_NAMES[a.tool], a.name, a.plan].filter(Boolean).join(' · ')}: ${t ? `${compact(t.all)} tokens in total, ${compact(t.month)} this month` : 'nothing yet'}${limits ? `. Limits used: ${limits}` : ''}`);
  }
  if (unread) say(`\n  ${unread} older Codex chats are compressed and not counted yet. Install Node.js 24 or newer and run this again to add them.`);
  say(`\nSent. See it at ${SPENDING}`);
  if (first) {
    if (process.platform === 'darwin' && (given || await yes(`\nKeep it up to date in the background, every ${JOB_MINUTES} minutes?`, true))) {
      if (!startJob()) throw new Error(`macOS did not start the background job. Run "${RUN} usage" again whenever you want to update.`);
      say(`It updates by itself every ${JOB_MINUTES} minutes. Stop it any time with: ${RUN} usage --stop`);
    } else say(`Run "${RUN} usage" again whenever you want to update.`);
    say(`The token is saved in ${tilde(USAGE_FILE)}, readable only by you. It can report usage and nothing else.`);
  }
  return 0;
}

async function main([cmd, ...rest]) {
  switch (cmd) {
    case undefined: case 'help': case '--help': case '-h': say(HELP); return 0;
    case '--version': case '-v': case 'version': say(VERSION); return 0;
    case 'setup': return setup();
    case 'connect': return connect(rest);
    case 'env': return env(rest[0]);
    case 'run': return run(rest);
    case 'doctor': return doctor();
    case 'scan': return scan(rest);
    case 'usage': return usage(rest);
    default:
      process.stderr.write(`Unknown command "${cmd}". Run "${RUN} --help" to see the commands.\n`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`\n${e?.message ?? e}\n`); process.exitCode = 1; },
);
