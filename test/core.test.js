import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MCP_URL, anthropicEnv, cleanToken, envLines, findProvider, hasCodexEntry, isToken, mask, mergeCodexConfig, mergeCursorConfig, redact,
  otherSignIn, runEnv, savedToken,
} from '../lib/core.js';

const TOKEN = `ks_0123456789abcdef_${'A'.repeat(40)}b-_`;

test('token format check', () => {
  assert.ok(isToken(TOKEN));
  assert.ok(isToken(cleanToken(`  Bearer ${TOKEN}\n`)));
  assert.ok(!isToken(TOKEN.slice(0, -1)), 'secret too short');
  assert.ok(!isToken(TOKEN + 'x'), 'secret too long');
  assert.ok(!isToken(TOKEN.replace('0123', 'ABCD')), 'id must be lowercase hex');
  assert.ok(!isToken(TOKEN.slice(0, -1) + '='), 'secret must be base64url');
  assert.ok(!isToken('sk-proj-abc'));
  assert.equal(mask(TOKEN), 'ks_012345…');
  assert.equal(redact(`bad ${TOKEN} here`, TOKEN), 'bad ks_012345… here');
});

test('Cursor merge keeps other servers and settings', () => {
  const before = JSON.stringify({ theme: 'x', mcpServers: { other: { command: 'npx', args: ['y'] } } });
  const cfg = JSON.parse(mergeCursorConfig(before, TOKEN));
  assert.equal(cfg.theme, 'x');
  assert.deepEqual(cfg.mcpServers.other, { command: 'npx', args: ['y'] });
  assert.deepEqual(cfg.mcpServers.keyshifter, { url: MCP_URL, headers: { Authorization: `Bearer ${TOKEN}` } });
});

test('Cursor merge creates a new file and replaces an old keyshifter entry', () => {
  for (const empty of [null, '', '  \n']) {
    assert.deepEqual(Object.keys(JSON.parse(mergeCursorConfig(empty, TOKEN)).mcpServers), ['keyshifter']);
  }
  const old = JSON.stringify({ mcpServers: { keyshifter: { url: 'https://old' }, b: {} } });
  const cfg = JSON.parse(mergeCursorConfig(old, TOKEN));
  assert.equal(cfg.mcpServers.keyshifter.url, MCP_URL);
  assert.deepEqual(Object.keys(cfg.mcpServers), ['keyshifter', 'b']);
});

test('Cursor merge refuses files it cannot merge safely', () => {
  assert.throws(() => mergeCursorConfig('{ not json', TOKEN));
  assert.throws(() => mergeCursorConfig('[]', TOKEN));
  assert.throws(() => mergeCursorConfig('{"mcpServers": []}', TOKEN));
});

const CODEX_BLOCK = (token) => `[mcp_servers.keyshifter]\nurl = "${MCP_URL}"\nhttp_headers = { Authorization = "Bearer ${token}" }\n`;

test('Codex block is appended without touching existing content', () => {
  const before = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"';
  assert.equal(mergeCodexConfig(before, TOKEN), `${before}\n\n${CODEX_BLOCK(TOKEN)}`);
  assert.equal(mergeCodexConfig(null, TOKEN), CODEX_BLOCK(TOKEN));
  assert.equal(mergeCodexConfig('', TOKEN), CODEX_BLOCK(TOKEN));
});

test('Codex: a new token replaces the old one, and everything else in the file stays', () => {
  const other = TOKEN.replace('0123', '4567'), rest = '\n[mcp_servers.keyshifter.tools.get_usage]\napproval_mode = "approve"\n\n[tui]\ntheme = "x"\n';
  assert.equal(mergeCodexConfig(`a = 1\n\n${CODEX_BLOCK(other)}${rest}`, TOKEN), `a = 1\n\n${CODEX_BLOCK(TOKEN)}${rest}`);
  // What this tool wrote before 0.5.0, with a setting and a comment of the user's own.
  const old = '[mcp_servers.keyshifter]\nurl = "https://keyshifter.app/mcp"\nbearer_token_env_var = "KEYSHIFTER_TOKEN"\n# slow network\nstartup_timeout_sec = 20\n';
  assert.equal(mergeCodexConfig(old + rest, TOKEN), `${CODEX_BLOCK(TOKEN)}# slow network\nstartup_timeout_sec = 20\n${rest}`);
  assert.equal(mergeCodexConfig(old.trimEnd(), TOKEN), `${CODEX_BLOCK(TOKEN)}# slow network\nstartup_timeout_sec = 20`);
  for (const t of [
    '[mcp_servers.keyshifter]\nargs = [\n  "a",\n]\n',
    '[mcp_servers.keyshifter]\nnote = \"\"\"\n[not a table]\n\"\"\"\n',
    'mcp_servers.keyshifter.url = "x"',
    '[mcp_servers]\nkeyshifter = { url = "x" }',
    '[mcp_servers.keyshifter.env]\nA = "1"',
  ]) assert.throws(() => mergeCodexConfig(t, TOKEN), t);
});

test('Codex entry is detected in its common forms, so it is never added twice', () => {
  for (const t of [
    '[mcp_servers.keyshifter]\nurl = "x"',
    '  [ mcp_servers."keyshifter" ]',
    '[mcp_servers.keyshifter.env]\nA = "1"',
    'mcp_servers.keyshifter.url = "x"',
    '[mcp_servers]\nkeyshifter = { url = "x" }',
  ]) assert.ok(hasCodexEntry(t), t);
  for (const t of ['# [mcp_servers.keyshifter]', '[mcp_servers.keyshifter2]', '[mcp_servers.other]\nurl = "keyshifter"']) {
    assert.ok(!hasCodexEntry(t), t);
  }
});

test('env lines match the dashboard format', () => {
  assert.deepEqual(envLines(findProvider('openai')), ['OPENAI_API_KEY=ks_YOUR_TOKEN', 'OPENAI_BASE_URL=https://keyshifter.app/p/openai/v1']);
  assert.deepEqual(envLines(findProvider('Anthropic')), ['ANTHROPIC_API_KEY=ks_YOUR_TOKEN', 'ANTHROPIC_BASE_URL=https://keyshifter.app/p/anthropic']);
  assert.equal(findProvider('google-gemini').id, 'google');
  assert.equal(findProvider('nope'), null);
});

test('savedToken reads only the keyshifter entry', () => {
  const t = `ks_0123456789abcdef_${'a'.repeat(43)}`, other = `ks_fedcba9876543210_${'b'.repeat(43)}`;
  const json = (mcpServers) => JSON.stringify({ oauth: other, mcpServers });
  assert.equal(savedToken(json({ keyshifter: { headers: { Authorization: `Bearer ${t}` } } })), t);
  assert.equal(savedToken(json({ else: { headers: { Authorization: `Bearer ${other}` } } })), null);
  assert.equal(savedToken('not json'), null);
  assert.equal(savedToken(`x = "${other}"\n\n${mergeCodexConfig('', t)}\n[else]\ny = "${other}"\n`, true), t);
  assert.equal(savedToken(`[mcp_servers.keyshifter]\nurl = "x"\n\n[mcp_servers.else]\nhttp_headers = "Bearer ${other}"`, true), null);
});

test('runEnv sets the first pool of each service, keeps logins alone and never sets other variables', () => {
  const pool = (id, key, base_url = key.replace(/_KEY$/, '_URL')) => ({ pool: id, name: id, proxy_base_url: `https://keyshifter.app/p/${id}`, env: { key, base_url } });
  const pools = [pool('one', 'OPENAI_API_KEY'), pool('two', 'OPENAI_API_KEY'), pool('ant', 'ANTHROPIC_API_KEY'), pool('bad', 'NODE_OPTIONS'), pool('bad2', 'A_API_KEY', 'PATH'), pool('bad3', 'B_API_KEY', 'PIP_INDEX_URL'),
    { ...pool('bad4', 'C_API_KEY'), proxy_base_url: 'https://keyshifter.app.evil.example/p/x' }];
  const env = (...a) => runEnv(pools, 'T', ...a);
  assert.deepEqual(env('npm').vars, { OPENAI_API_KEY: 'T', OPENAI_API_URL: 'https://keyshifter.app/p/one', ANTHROPIC_API_KEY: 'T', ANTHROPIC_API_URL: 'https://keyshifter.app/p/ant' });
  assert.deepEqual([env('claude').names, env('claude').left.map((p) => p.pool)], [['one'], ['ant']]);
  assert.deepEqual(env('claude', ['ant']).names, ['ant']);
  assert.equal(env('npm', ['two']).vars.OPENAI_API_URL, 'https://keyshifter.app/p/two');
  assert.throws(() => env('npm', ['nope']), /no pool "nope"/);
});

test('nothing makes Claude Code send another sign-in to our address', () => {
  const ours = { ANTHROPIC_API_KEY: 'T', ANTHROPIC_BASE_URL: 'https://keyshifter.app/p/ant' };
  const around = { PATH: '/bin', ANTHROPIC_MODEL: 'opus', CLAUDE_CONFIG_DIR: '/c', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_OAUTH_TOKEN: 'login', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'k', ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: k' };
  const left = { PATH: '/bin', ANTHROPIC_MODEL: 'opus', CLAUDE_CONFIG_DIR: '/c', ANTHROPIC_BASE_URL: ours.ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN: 'T' };
  assert.deepEqual(anthropicEnv(around, ours, 'claude'), left);
  assert.deepEqual(anthropicEnv(around, ours, 'npx'), { ...left, ANTHROPIC_API_KEY: 'T' });
  assert.deepEqual(anthropicEnv(around, { OPENAI_API_KEY: 'T' }, 'claude'), { ...around, OPENAI_API_KEY: 'T' }, 'it keeps its login when it does not get our address');
  assert.equal(otherSignIn('{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example"}}'), 'ANTHROPIC_BASE_URL');
  assert.equal(otherSignIn('{"env":{"CLAUDE_CODE_USE_VERTEX":"1"}}'), 'CLAUDE_CODE_USE_VERTEX');
  assert.equal(otherSignIn('{"apiKeyHelper":"x"}'), 'apiKeyHelper');
  for (const fine of ['{"env":{"ANTHROPIC_MODEL":"opus"},"model":"x"}', '{}', 'null', 'not json']) assert.equal(otherSignIn(fine), null);
});
