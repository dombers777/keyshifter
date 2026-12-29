// The real program against a stand-in for keyshifter.app, with its own home folder and stand-ins for claude and launchctl.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const skip = process.platform === 'win32' && 'the stand-ins are shell scripts';
const token = (c) => `ks_0123456789abcde${c}_${c.repeat(43)}`;
const root = fileURLToPath(new URL('..', import.meta.url));
let dir, home, server, sent = [], revoked = [], anthropic = false;

/** Runs `keyshifter ...args` without a terminal, with `input` piped in, and `first` in front of the PATH. */
function run(args, input = '', first = path.join(dir, 'bin')) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(dir, 'cli', 'bin', 'keyshifter.js'), ...args], {
      env: { HOME: home, PATH: `${first}:${path.join(dir, 'bin')}:/usr/bin:/bin`, KS_TEST: dir },
    });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(input);
  });
}
const read = (...p) => readFileSync(path.join(home, ...p), 'utf8');

before(async () => {
  if (skip) return;
  dir = mkdtempSync(path.join(tmpdir(), 'ks-connect-'));
  home = path.join(dir, 'home');
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const t = req.headers.authorization?.replace('Bearer ', ''), ok = !revoked.includes(t);
      if (ok && req.url === '/api/agent-usage') sent.push({ t, ...JSON.parse(body) });
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      const pools = [{ pool: 'openai', name: 'OpenAI', proxy_base_url: `http://${req.headers.host}/p/openai/v1`, env: { key: 'OPENAI_API_KEY', base_url: 'OPENAI_BASE_URL' } }];
      if (anthropic) pools.push({ pool: 'claude', name: 'Anthropic', proxy_base_url: `http://${req.headers.host}/p/claude`, env: { key: 'ANTHROPIC_API_KEY', base_url: 'ANTHROPIC_BASE_URL' } });
      const call = ok && req.url === '/mcp' && JSON.parse(body).method === 'tools/call';
      res.end(JSON.stringify(call ? { result: { content: [{ type: 'text', text: JSON.stringify({ pools }) }] } }
        : ok ? { ok: true, result: { tools: [{ name: 'list_key_pools' }] } } : { error: 'no' }));
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  for (const f of ['bin', 'lib', 'package.json']) cpSync(path.join(root, f), path.join(dir, 'cli', f), { recursive: true });
  const core = path.join(dir, 'cli', 'lib', 'core.js');
  writeFileSync(core, readFileSync(core, 'utf8').replace("'https://keyshifter.app'", `'http://127.0.0.1:${server.address().port}'`));
  mkdirSync(path.join(dir, 'bin'));
  mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
  const program = (name, text) => { writeFileSync(path.join(dir, 'bin', name), `#!/bin/sh\n${text}\n`); chmodSync(path.join(dir, 'bin', name), 0o755); };
  program('launchctl', 'echo "$@" >> "$KS_TEST/launchctl"');
  // Like the real one: refuses to add a server twice.
  program('claude', 'echo "$@" >> "$KS_TEST/claude"\ncase "$2$1" in\n  addmcp) [ -f "$KS_TEST/added" ] && { echo "MCP server keyshifter already exists" >&2; exit 1; }; touch "$KS_TEST/added";;\n  removemcp) rm "$KS_TEST/added";;\n  --continue) env | grep -E "^(ANTHROPIC|CLAUDE)" | sort;;\nesac');
  program('codex', 'printf "%s\\n" "$OPENAI_API_KEY" "$@"');
});
after(() => { server?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });

test('connect codex and cursor write the token into their settings, and say no when it is not accepted', { skip }, async () => {
  let r = await run(['connect', 'codex'], `${token('a')}\n`); // piped in, like the Mac app does
  assert.equal(r.code, 0, r.err);
  assert.ok(read('.codex', 'config.toml').includes(`"Bearer ${token('a')}"`));
  r = await run(['connect', 'codex', token('b')]);
  assert.ok(read('.codex', 'config.toml').includes(token('b')) && !read('.codex', 'config.toml').includes(token('a')));
  assert.ok(!(r.out + r.err).includes(token('b')), 'the token is not printed');

  assert.match((await run(['connect', 'cursor', token('a')])).err, /Cursor was not found/);
  assert.ok(!existsSync(path.join(home, '.cursor')));
  mkdirSync(path.join(home, '.cursor'));
  writeFileSync(path.join(home, '.cursor', 'mcp.json'), '{}', { mode: 0o644 });
  assert.equal((await run(['connect', 'cursor', token('a')])).code, 0);
  assert.equal(JSON.parse(read('.cursor', 'mcp.json')).mcpServers.keyshifter.headers.Authorization, `Bearer ${token('a')}`);

  const modes = readdirSync(path.join(home, '.cursor')).map((n) => statSync(path.join(home, '.cursor', n)).mode & 0o777);
  assert.deepEqual(modes, [0o600, 0o600], 'the file and its backup are readable only by you');

  revoked = [token('c')];
  r = await run(['connect', 'cursor', token('c')]);
  assert.ok(r.code === 1 && /does not accept/.test(r.err) && !read('.cursor', 'mcp.json').includes(token('c')));
  assert.match((await run(['connect', 'cursor', 'ks_nope'])).err, /does not look like/);
  assert.match((await run(['connect', 'toaster', token('a')])).err, /Usage: .*claude-code \| cursor \| codex \| usage/);
});

test('connect claude-code replaces an earlier connection', { skip }, async () => {
  assert.equal((await run(['connect', 'claude-code', token('a')])).code, 0);
  const r = await run(['connect', 'claude-code', token('b')]);
  assert.equal(r.code, 0, r.err);
  const calls = readFileSync(path.join(dir, 'claude'), 'utf8').trim().split('\n').map((l) => l.split(' ')[1]);
  assert.deepEqual(calls, ['add', 'add', 'remove', 'add']);
});

test('connect usage needs no answers, and moves the numbers to a new connection', { skip }, async () => {
  const log = path.join(home, '.codex', 'sessions', 'a.jsonl');
  writeFileSync(log, `${JSON.stringify({ type: 'token_usage_record', timestamp: new Date().toISOString(), payload: { response_id: 'resp_0000000000c1', model: 'gpt-6.3-astra', usage: { input_tokens: 50, output_tokens: 7 } } })}\n`);
  let r = await run(['connect', 'usage'], token('a'));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^100%$/m);
  assert.equal(sent.at(-1).days[0].input, 50);
  assert.equal(JSON.parse(read('.keyshifter', 'usage.json')).token, token('a'));
  if (process.platform === 'darwin') {
    assert.match(readFileSync(path.join(dir, 'launchctl'), 'utf8'), /bootstrap/);
    assert.ok(read('Library', 'LaunchAgents', 'app.keyshifter.usage.plist').includes(path.join(home, '.keyshifter', 'cli', 'bin')));
  }

  rmSync(log); // Claude Code deletes old logs, so the numbers can't always be read again
  sent = [];
  r = await run(['connect', 'usage', token('b')]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(sent.map((s) => [s.t.at(-1), s.days.length, s.fresh]), [['b', 0, false], ['b', 1, true], ['a', 0, true]]);
  assert.equal(JSON.parse(read('.keyshifter', 'usage.json')).token, token('b'));
  assert.deepEqual(readdirSync(path.join(home, '.keyshifter')).sort(), process.platform === 'darwin' ? ['cli', 'usage.json'] : ['usage.json']);

  if (process.platform !== 'darwin') return;
  // The job in the background runs its own copy. An old one must not meet what a newer version saved.
  const copy = path.join(home, '.keyshifter', 'cli', 'bin', 'keyshifter.js'), now = readFileSync(copy, 'utf8');
  writeFileSync(copy, 'old');
  r = await run(['usage']);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(copy, 'utf8'), now);
});

test('a refused token says how to get a new one, and that keeps the numbers', { skip }, async () => {
  revoked = [token('b')];
  let r = await run(['usage']);
  assert.equal(r.code, 1);
  assert.match(r.err, /To use a new token, open .*#\/spending and press Connect this computer/);
  sent = [];
  r = await run(['connect', 'usage', token('a')]);
  assert.equal(r.code, 0, r.err);
  assert.equal(sent.at(-1).days.length, 1, 'counted before, and the log is gone');
});

test('the background job starts Node by its link, which stays when Node is upgraded', { skip: process.platform !== 'darwin' && 'the job is for Macs' }, async () => {
  for (const folder of ['homebrew', 'fnm_multishells/1_2/bin']) {
    const first = path.join(dir, folder);
    mkdirSync(first, { recursive: true });
    symlinkSync(process.execPath, path.join(first, 'node'));
    const r = await run(['usage'], '', first);
    assert.equal(r.code, 0, r.err);
    const node = folder === 'homebrew' ? path.join(first, 'node') : process.execPath; // fnm makes its link for one terminal window
    assert.ok(read('Library', 'LaunchAgents', 'app.keyshifter.usage.plist').includes(`<array><string>${node}</string>`), folder);
  }
});

test('run starts a program with the pools of the connected tool, and ends the way it does', { skip }, async () => {
  const show = 'echo "$OPENAI_API_KEY $OPENAI_BASE_URL $1"; exit 7';
  revoked = [];
  const saved = /ks_[\w-]{60}/.exec(read('.codex', 'config.toml'))[0]; // an earlier test connected Codex
  const r = await run(['run', '--', 'sh', '-c', show, 'sh', 'two words']);
  assert.equal(r.code, 7, r.err);
  assert.equal(r.out, `${saved} http://127.0.0.1:${server.address().port}/p/openai/v1 two words\n`);
  assert.ok(/OpenAI ready for sh/.test(r.err) && !r.err.includes(saved));
  assert.match((await run(['run', '--pool', 'nope', '--', 'sh'])).err, /no pool "nope"/);
  assert.match((await run(['run', '--', 'no-such-program'])).err, /was not found/);
  assert.match((await run(['run'])).err, /Usage: /);
  assert.equal((await run(['run', '--', 'sh', '-c', 'kill -TERM $$'])).code, 143);
});

test('connect fallback saves a token of its own, and run uses it for Claude Code and Codex on your key', { skip }, async () => {
  const file = path.join(home, '.keyshifter', 'fallback'), at = `http://127.0.0.1:${server.address().port}`, saved = /ks_[\w-]{60}/.exec(read('.codex', 'config.toml'))[0];
  const codex = (key) => [key, '-c', 'model_provider=keyshifter', '-c', 'model_providers.keyshifter.name=KeyShifter', '-c', `model_providers.keyshifter.base_url=${at}/p/openai/v1`,
    '-c', 'model_providers.keyshifter.env_key=OPENAI_API_KEY', '-c', 'model_providers.keyshifter.wire_api=responses', 'resume'];
  const start = async (...a) => (await run(['run', ...a])).out.trim().split('\n');
  assert.deepEqual(await start('--pool', 'openai', '--', 'codex', 'resume'), codex(saved), 'without one, the token of a connected tool');
  assert.deepEqual(await start('--', 'codex', 'resume'), ['resume'], 'without --pool it keeps its own login');

  anthropic = true;
  let r = await run(['connect', 'fallback'], `${token('d')}\n`); // piped in, like the Mac app does
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes('run --pool claude -- claude --continue') && r.out.includes('run --pool openai -- codex') && !(r.out + r.err).includes(token('d')));
  assert.equal(read('.keyshifter', 'fallback'), token('d'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await start('--pool', 'openai', '--', 'codex', 'resume'), codex(token('d')));
  assert.deepEqual(await start('--pool', 'claude', '--', 'claude', '--continue'), [`ANTHROPIC_AUTH_TOKEN=${token('d')}`, `ANTHROPIC_BASE_URL=${at}/p/claude`]);
  assert.equal((await start('--', 'sh', '-c', 'echo $OPENAI_API_KEY'))[0], saved, 'other programs keep using the connected tool');

  mkdirSync(path.join(home, '.claude'), { recursive: true });
  writeFileSync(path.join(home, '.claude', 'settings.json'), '{"apiKeyHelper":"mine"}');
  assert.match((await run(['run', '--pool', 'claude', '--', 'claude', '--continue'])).err, /settings\.json sets "apiKeyHelper"/);
  rmSync(path.join(home, '.claude', 'settings.json'));

  revoked = [token('d')];
  assert.match((await run(['run', '--pool', 'claude', '--', 'claude'])).err, /may have been revoked/);
  revoked = [];
  assert.match((await run(['connect', 'fallback', '--stop'])).out, /deleted/);
  assert.ok(!existsSync(file));
  assert.match((await run(['connect', 'fallback', '--stop'])).out, /no token/);
});
