#!/usr/bin/env node
// KeyShifter CLI: connect coding agents to https://keyshifter.app. No dependencies, no telemetry.
// The token is only ever sent to keyshifter.app and only written to the agent configs the user picks.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  CODEX_BLOCK, CODEX_EXPORT, DASHBOARD, KEYS_PAGE, MCP_URL, PROVIDERS, SITE, SKIP_DIRS, addCodexBlock, claudeArgs,
  claudeCommand, cleanToken, cursorSnippet, envLines, fileKind, findProvider, hasCodexEntry, isToken, mask,
  mergeCursorConfig, redact, redactKeys, scanText,
} from '../lib/core.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const RUN = 'npx github:dombers777/keyshifter';
const HOME = homedir();
const CURSOR_FILE = path.join(HOME, '.cursor', 'mcp.json');
const CODEX_FILE = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'config.toml');
const tilde = (p) => (p === HOME || p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p);
const say = (s = '') => process.stdout.write(s + '\n');
const indent = (s) => s.replace(/^/gm, '    ');

const HELP = `KeyShifter ${VERSION}: connect your coding agents to ${SITE}

Usage: ${RUN} <command>

Commands:
  setup             Connect Claude Code, Cursor and Codex to the KeyShifter MCP server
  env [provider]    Print the .env lines that send a provider's SDK through the KeyShifter proxy
  doctor            Check your access token against keyshifter.app
  scan [dir]        Find API keys in plain text: .env files under dir (default: this folder),
                    shell history and agent configs. Prints masked keys and how to move them.
      --no-home     Only scan dir, not your shell history and home folder agent configs
      --json        Print the masked findings as JSON
  --help, -h        Show this help
  --version, -v     Show the version

You need an access token (ks_…). Create one in the dashboard: ${DASHBOARD}
doctor reads the token from KEYSHIFTER_TOKEN if it is set, otherwise it asks for it.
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

async function askToken() {
  say(`Paste your KeyShifter access token. It starts with ks_ and is shown once, when you create a`);
  say(`connection at ${DASHBOARD}. The input is hidden.`);
  for (let i = 0; i < 3; i++) {
    const t = cleanToken(await ask('Token: ', { hidden: true }));
    if (!t) throw new Error('No token entered.');
    if (isToken(t)) return t;
    say('That does not look like a KeyShifter token. It should look like ks_<16 hex characters>_<43 characters>.');
  }
  throw new Error('No valid token entered.');
}

function needTerminal(cmd) {
  if (!process.stdin.isTTY) throw new Error(`"${cmd}" asks questions, so run it in a terminal.`);
}

// ---------- keyshifter.app ----------
/** One MCP tools/list call: authenticated, read-only, changes nothing in the vault. */
async function checkToken(token) {
  let res;
  try {
    res = await fetch(MCP_URL, {
      method: 'POST',
      redirect: 'error', // a redirect must never carry the token to another host
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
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
  const tools = body?.result?.tools;
  if (!Array.isArray(tools)) return { ok: false, message: 'keyshifter.app sent an answer this tool does not understand. Try again later.' };
  return { ok: true, tools: tools.map((t) => t.name) };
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
  copyFileSync(file, copy);
  return copy;
}

function connectClaude(token) {
  const bin = which('claude');
  if (!bin) {
    say('  The claude command is not on your PATH. Run this yourself, with your token in place of the placeholder:');
    say(indent(claudeCommand()));
    return false;
  }
  // .cmd shims on Windows need a shell, and a shell needs quoted arguments. Every argument here is quote-free.
  const shell = /\.(cmd|bat)$/i.test(bin);
  const r = shell
    ? spawnSync(`"${bin}"`, claudeArgs(token).map((a) => `"${a}"`), { encoding: 'utf8', shell: true })
    : spawnSync(bin, claudeArgs(token), { encoding: 'utf8' });
  if (r.status === 0) {
    say('  Added the keyshifter MCP server to Claude Code for every folder (--scope user).');
    return true;
  }
  const out = redact(`${r.stderr ?? ''}${r.stdout ?? ''}`.trim() || r.error?.message || 'unknown error', token);
  say(`  claude mcp add failed: ${out}`);
  if (/already exists/i.test(out)) say('  Remove the old entry with "claude mcp remove keyshifter -s user", then run setup again.');
  return false;
}

function connectCursor(token) {
  let text = null;
  try { text = existsSync(CURSOR_FILE) ? readFileSync(CURSOR_FILE, 'utf8') : null; } catch (e) {
    say(`  Could not read ${tilde(CURSOR_FILE)}: ${e.message}`);
    return false;
  }
  let next;
  try {
    next = mergeCursorConfig(text, token);
  } catch (e) {
    say(`  ${tilde(CURSOR_FILE)} could not be read as JSON (${e.message}). Nothing was changed.`);
    say('  Add this entry yourself, with your token in place of the placeholder:');
    say(indent(cursorSnippet()));
    return false;
  }
  const had = text?.trim() ? !!JSON.parse(text).mcpServers?.keyshifter : false; // parses: the merge above succeeded
  mkdirSync(path.dirname(CURSOR_FILE), { recursive: true });
  const copy = backup(CURSOR_FILE);
  writeFileSync(CURSOR_FILE, next, { mode: 0o600 });
  say(`  ${had ? 'Replaced the keyshifter entry in' : 'Added keyshifter to'} ${tilde(CURSOR_FILE)}. Your other MCP servers are unchanged.`);
  if (copy) say(`  The previous file is saved as ${tilde(copy)}.`);
  say('  Restart Cursor if KeyShifter does not show up under MCP servers.');
  return true;
}

function connectCodex(token) {
  let text = null;
  try { text = existsSync(CODEX_FILE) ? readFileSync(CODEX_FILE, 'utf8') : null; } catch (e) {
    say(`  Could not read ${tilde(CODEX_FILE)}: ${e.message}`);
    return false;
  }
  const next = addCodexBlock(text);
  if (next === null) {
    say(`  ${tilde(CODEX_FILE)} already has a keyshifter MCP server. It was left as it is. It should read:`);
    say(indent(CODEX_BLOCK.trimEnd()));
  } else {
    mkdirSync(path.dirname(CODEX_FILE), { recursive: true });
    const copy = backup(CODEX_FILE);
    writeFileSync(CODEX_FILE, next, { mode: 0o600 });
    say(`  Added [mcp_servers.keyshifter] to ${tilde(CODEX_FILE)}. The rest of the file is unchanged.`);
    if (copy) say(`  The previous file is saved as ${tilde(copy)}.`);
  }
  if (process.env.KEYSHIFTER_TOKEN === token) {
    say('  KEYSHIFTER_TOKEN is already set to this token in your shell.');
  } else {
    say('  Codex reads the token from the KEYSHIFTER_TOKEN environment variable. Add this line to your');
    say('  shell profile (for example ~/.zshrc), with your token in place of the placeholder, then open a new terminal:');
    say(indent(CODEX_EXPORT));
  }
  return true;
}

const AGENTS = [
  { name: 'Claude Code', found: () => !!which('claude') || existsSync(path.join(HOME, '.claude.json')), connect: connectClaude },
  { name: 'Cursor', found: () => existsSync(path.dirname(CURSOR_FILE)), connect: connectCursor },
  { name: 'Codex', found: () => !!which('codex') || existsSync(path.dirname(CODEX_FILE)), connect: connectCodex },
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
    if (!a.connect(token)) failed++;
  }
  say(`\n${failed ? 'Done. Finish the steps printed above for the rest.' : 'Done.'} Connected agents can now call list_key_pools and setup_project_env.`);
  say(`Check the token any time with: ${RUN} doctor`);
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
  if (hasCodexEntry(existsSync(CODEX_FILE) ? readFileSync(CODEX_FILE, 'utf8') : '') && !process.env.KEYSHIFTER_TOKEN) {
    say(`Note: Codex is set up in ${tilde(CODEX_FILE)}, but KEYSHIFTER_TOKEN is not set in this shell, so Codex cannot sign in.`);
  }
  return 0;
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

// Set inside git hooks. They point at the hook's repo and give wrong answers for a nested repo in the scanned folder.
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k)));

/** 'committed', 'in-history' (no longer tracked, still in past commits), 'ignored', 'not-ignored', or null outside a repo. */
function gitStatus(file) {
  // core.fsmonitor=false: a repo's own config must not get to run a program because we looked at it.
  const git = (...args) => spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', path.dirname(file), ...args, '--', path.basename(file)],
    { encoding: 'utf8', env: GIT_ENV, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const tracked = git('ls-files', '--error-unmatch');
  if (tracked.error || tracked.status === null || tracked.status > 1) return null; // no git, timed out, or not a repo
  if (tracked.status === 0) return 'committed';
  if (git('log', '--all', '-1', '--format=%h').stdout?.trim()) return 'in-history';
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

async function main([cmd, ...rest]) {
  switch (cmd) {
    case undefined: case 'help': case '--help': case '-h': say(HELP); return 0;
    case '--version': case '-v': case 'version': say(VERSION); return 0;
    case 'setup': return setup();
    case 'env': return env(rest[0]);
    case 'doctor': return doctor();
    case 'scan': return scan(rest);
    default:
      process.stderr.write(`Unknown command "${cmd}". Run "${RUN} --help" to see the commands.\n`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`\n${e?.message ?? e}\n`); process.exitCode = 1; },
);
