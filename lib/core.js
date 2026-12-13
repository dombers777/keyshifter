// Pure helpers: no network, no file system. bin/keyshifter.js does the I/O.

export const SITE = 'https://keyshifter.app';
export const MCP_URL = `${SITE}/mcp`;
export const DASHBOARD = `${SITE}/#/connections`;
export const PLACEHOLDER = '<your KeyShifter token>';
export const ENV_PLACEHOLDER = 'ks_YOUR_TOKEN';

const TOKEN_RE = /^ks_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/;

/** Trim, and drop a "Bearer " the user may have copied along with the token. */
export const cleanToken = (s) => String(s ?? '').trim().replace(/^Bearer\s+/i, '');
export const isToken = (s) => TOKEN_RE.test(s);
/** Same short form the dashboard shows: ks_ plus the first 6 characters of the token id. */
export const mask = (token) => `${token.slice(0, 9)}…`;
export const redact = (text, token) => (token ? String(text).split(token).join(mask(token)) : String(text));

// Provider id, name, key env var, base URL env var, default pool URL name, path the SDK expects after it.
export const PROVIDERS = [
  ['openai', 'OpenAI', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'openai', '/v1'],
  ['anthropic', 'Anthropic', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'anthropic', ''],
  ['google', 'Google Gemini', 'GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'google-gemini', ''],
  ['openrouter', 'OpenRouter', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'openrouter', '/v1'],
  ['groq', 'Groq', 'GROQ_API_KEY', 'GROQ_BASE_URL', 'groq', '/v1'],
  ['mistral', 'Mistral', 'MISTRAL_API_KEY', 'MISTRAL_BASE_URL', 'mistral', '/v1'],
  ['xai', 'xAI', 'XAI_API_KEY', 'XAI_BASE_URL', 'xai', '/v1'],
  ['deepseek', 'DeepSeek', 'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'deepseek', '/v1'],
  ['together', 'Together AI', 'TOGETHER_API_KEY', 'TOGETHER_BASE_URL', 'together-ai', '/v1'],
  ['elevenlabs', 'ElevenLabs', 'ELEVENLABS_API_KEY', 'ELEVENLABS_BASE_URL', 'elevenlabs', ''],
  ['replicate', 'Replicate', 'REPLICATE_API_TOKEN', 'REPLICATE_BASE_URL', 'replicate', '/v1'],
].map(([id, name, keyEnv, baseUrlEnv, pool, suffix]) => ({ id, name, keyEnv, baseUrlEnv, pool, suffix }));

export const findProvider = (s) => {
  const v = String(s ?? '').trim().toLowerCase();
  return PROVIDERS.find((p) => p.id === v || p.pool === v) ?? null;
};

/** The .env lines the dashboard hands out for a pool, with the token left as a placeholder. */
export const envLines = (p) => [`${p.keyEnv}=${ENV_PLACEHOLDER}`, `${p.baseUrlEnv}=${SITE}/p/${p.pool}${p.suffix}`];

// ---- Claude Code ----
export const claudeArgs = (token) =>
  ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'keyshifter', MCP_URL, '--header', `Authorization: Bearer ${token}`];
export const claudeCommand = (token = PLACEHOLDER) =>
  `claude mcp add --transport http --scope user keyshifter ${MCP_URL} \\\n  --header "Authorization: Bearer ${token}"`;

// ---- Cursor (~/.cursor/mcp.json) ----
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const cursorEntry = (token = PLACEHOLDER) => ({ url: MCP_URL, headers: { Authorization: `Bearer ${token}` } });
export const cursorSnippet = () => JSON.stringify({ mcpServers: { keyshifter: cursorEntry() } }, null, 2);

/** Returns the new file text. Keeps every other entry. Throws if the file is not something we can safely merge. */
export function mergeCursorConfig(text, token) {
  const cfg = text && text.trim() ? JSON.parse(text) : {};
  if (!isObj(cfg)) throw new Error('the file does not hold a JSON object');
  if (cfg.mcpServers !== undefined && !isObj(cfg.mcpServers)) throw new Error('"mcpServers" is not an object');
  cfg.mcpServers = { ...cfg.mcpServers, keyshifter: cursorEntry(token) };
  return JSON.stringify(cfg, null, 2) + '\n';
}

// ---- Codex (~/.codex/config.toml) ----
export const CODEX_BLOCK = `[mcp_servers.keyshifter]\nurl = "${MCP_URL}"\nbearer_token_env_var = "KEYSHIFTER_TOKEN"\n`;
export const CODEX_EXPORT = `export KEYSHIFTER_TOKEN=${PLACEHOLDER}`;

/** True if the TOML already defines mcp_servers.keyshifter in any common form (table, sub-table, dotted key, inline). */
export function hasCodexEntry(text) {
  const t = text ?? '';
  if (/^[ \t]*\[?[ \t]*mcp_servers[ \t]*\.[ \t]*["']?keyshifter["']?[ \t]*[\].=]/m.test(t)) return true;
  return /^[ \t]*\[[ \t]*mcp_servers[ \t]*\][ \t]*(#.*)?$/m.test(t) && /^[ \t]*["']?keyshifter["']?[ \t]*[.=]/m.test(t);
}

/** Returns the new file text, or null when Codex already has a keyshifter entry (we never edit existing TOML). */
export function addCodexBlock(text) {
  if (hasCodexEntry(text)) return null;
  const t = text ?? '';
  return t + (t && !t.endsWith('\n') ? '\n' : '') + (t.trim() ? '\n' : '') + CODEX_BLOCK;
}
