import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CODEX_BLOCK, MCP_URL, addCodexBlock, cleanToken, envLines, findProvider, hasCodexEntry, isToken, mask,
  mergeCursorConfig, redact,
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

test('Codex block is appended without touching existing content', () => {
  const before = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"';
  const after = addCodexBlock(before);
  assert.ok(after.startsWith(before + '\n'));
  assert.ok(after.endsWith(`\n\n${CODEX_BLOCK}`));
  assert.equal(addCodexBlock(null), CODEX_BLOCK);
  assert.equal(addCodexBlock(''), CODEX_BLOCK);
  assert.ok(!CODEX_BLOCK.includes('ks_'), 'the token never goes into config.toml');
});

test('Codex entry is detected in its common forms, so it is never added twice', () => {
  assert.equal(addCodexBlock(addCodexBlock('a = 1\n')), null);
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
