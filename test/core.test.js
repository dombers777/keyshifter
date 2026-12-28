import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MCP_URL, cleanToken, envLines, findProvider, hasCodexEntry, isToken, mask, mergeCodexConfig, mergeCursorConfig, redact,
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
