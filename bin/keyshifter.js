#!/usr/bin/env node
// KeyShifter CLI: connect coding agents to https://keyshifter.app. No dependencies, no telemetry.
// The token is only ever sent to keyshifter.app and only written to the agent configs the user picks.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  CODEX_BLOCK, CODEX_EXPORT, DASHBOARD, MCP_URL, PROVIDERS, SITE, addCodexBlock, claudeArgs, claudeCommand,
  cleanToken, cursorSnippet, envLines, findProvider, hasCodexEntry, isToken, mask, mergeCursorConfig, redact,
} from '../lib/core.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const RUN = 'npx github:dombers777/keyshifter';
const HOME = homedir();
const CURSOR_FILE = path.join(HOME, '.cursor', 'mcp.json');
const CODEX_FILE = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'config.toml');
const tilde = (p) => (p.startsWith(HOME) ? '~' + p.slice(HOME.length) : p);
const say = (s = '') => process.stdout.write(s + '\n');
const indent = (s) => s.replace(/^/gm, '    ');

const HELP = `KeyShifter ${VERSION}: connect your coding agents to ${SITE}

Usage: ${RUN} <command>

Commands:
  setup             Connect Claude Code, Cursor and Codex to the KeyShifter MCP server
  env [provider]    Print the .env lines that send a provider's SDK through the KeyShifter proxy
  doctor            Check your access token against keyshifter.app
  --help, -h        Show this help
  --version, -v     Show the version

You need an access token (ks_…). Create one in the dashboard: ${DASHBOARD}
doctor reads the token from KEYSHIFTER_TOKEN if it is set, otherwise it asks for it.`;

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

async function main([cmd, ...rest]) {
  switch (cmd) {
    case undefined: case 'help': case '--help': case '-h': say(HELP); return 0;
    case '--version': case '-v': case 'version': say(VERSION); return 0;
    case 'setup': return setup();
    case 'env': return env(rest[0]);
    case 'doctor': return doctor();
    default:
      process.stderr.write(`Unknown command "${cmd}". Run "${RUN} --help" to see the commands.\n`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`\n${e?.message ?? e}\n`); process.exitCode = 1; },
);
