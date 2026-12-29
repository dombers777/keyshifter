// Pure helpers: no network, no file system. bin/keyshifter.js does the I/O.

export const SITE = 'https://keyshifter.app';
export const MCP_URL = `${SITE}/mcp`;
export const DASHBOARD = `${SITE}/#/connections`;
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
  ['perplexity', 'Perplexity', 'PERPLEXITY_API_KEY', 'PERPLEXITY_BASE_URL', 'perplexity', ''],
  ['cohere', 'Cohere', 'CO_API_KEY', 'CO_API_URL', 'cohere', ''],
  ['fireworks', 'Fireworks AI', 'FIREWORKS_API_KEY', 'FIREWORKS_BASE_URL', 'fireworks-ai', '/v1'],
  ['cerebras', 'Cerebras', 'CEREBRAS_API_KEY', 'CEREBRAS_BASE_URL', 'cerebras', ''],
  ['moonshot', 'Kimi (Moonshot)', 'MOONSHOT_API_KEY', 'MOONSHOT_BASE_URL', 'kimi-moonshot', '/v1'],
  ['huggingface', 'Hugging Face', 'HUGGINGFACE_API_KEY', 'HUGGINGFACE_BASE_URL', 'hugging-face', '/v1'],
  ['stability', 'Stability AI', 'STABILITY_API_KEY', 'STABILITY_BASE_URL', 'stability-ai', ''],
  ['deepgram', 'Deepgram', 'DEEPGRAM_API_KEY', 'DEEPGRAM_BASE_URL', 'deepgram', ''],
  ['assemblyai', 'AssemblyAI', 'ASSEMBLYAI_API_KEY', 'ASSEMBLYAI_BASE_URL', 'assemblyai', ''],
  ['tavily', 'Tavily', 'TAVILY_API_KEY', 'TAVILY_BASE_URL', 'tavily', ''],
  ['firecrawl', 'Firecrawl', 'FIRECRAWL_API_KEY', 'FIRECRAWL_API_URL', 'firecrawl', ''],
  ['exa', 'Exa', 'EXA_API_KEY', 'EXA_BASE_URL', 'exa', ''],
  ['brave', 'Brave Search', 'BRAVE_API_KEY', 'BRAVE_BASE_URL', 'brave-search', ''],
  ['github', 'GitHub', 'GITHUB_API_TOKEN', 'GITHUB_API_URL', 'github', ''],
  ['stripe', 'Stripe', 'STRIPE_SECRET_KEY', 'STRIPE_BASE_URL', 'stripe', ''],
  ['resend', 'Resend', 'RESEND_API_KEY', 'RESEND_BASE_URL', 'resend', ''],
  ['notion', 'Notion', 'NOTION_API_KEY', 'NOTION_BASE_URL', 'notion', ''],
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
export const CLAUDE_REMOVE = ['mcp', 'remove', 'keyshifter', '--scope', 'user'];

// ---- Cursor (~/.cursor/mcp.json) ----
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Returns the new file text. Keeps every other entry. Throws if the file is not something we can safely merge. */
export function mergeCursorConfig(text, token) {
  const cfg = text && text.trim() ? JSON.parse(text) : {};
  if (!isObj(cfg)) throw new Error('the file does not hold a JSON object');
  if (cfg.mcpServers !== undefined && !isObj(cfg.mcpServers)) throw new Error('"mcpServers" is not an object');
  cfg.mcpServers = { ...cfg.mcpServers, keyshifter: { url: MCP_URL, headers: { Authorization: `Bearer ${token}` } } };
  return JSON.stringify(cfg, null, 2) + '\n';
}

// ---- Codex (~/.codex/config.toml) ----
const CODEX_HEADER = '[mcp_servers.keyshifter]\n';
const codexLines = (token) => `url = "${MCP_URL}"\nhttp_headers = { Authorization = "Bearer ${token}" }\n`;

/** True if the TOML already defines mcp_servers.keyshifter in any common form (table, sub-table, dotted key, inline). */
export function hasCodexEntry(text) {
  const t = text ?? '';
  if (/^[ \t]*\[?[ \t]*mcp_servers[ \t]*\.[ \t]*["']?keyshifter["']?[ \t]*[\].=]/m.test(t)) return true;
  return /^[ \t]*\[[ \t]*mcp_servers[ \t]*\][ \t]*(#.*)?$/m.test(t) && /^[ \t]*["']?keyshifter["']?[ \t]*[.=]/m.test(t);
}

// One setting on one line, or an empty line or a comment.
const CODEX_LINE = /^[ \t]*(#.*|[\w-]+[ \t]*=[ \t]*("[^"\\]*"|'[^']*'|true|false|[\d._]+|\[[^[\]]*\]|\{[^{}]*\})[ \t]*(#.*)?)?\r?$/;

/**
 * Returns the new file text. An older keyshifter table keeps its other settings and only gets the new address and token.
 * Throws when keyshifter is set up in another form, because rewriting any TOML by hand could break the file.
 */
export function mergeCodexConfig(text, token) {
  const t = text ?? '';
  if (!hasCodexEntry(t)) return t + (t && !t.endsWith('\n') ? '\n' : '') + (t.trim() ? '\n' : '') + CODEX_HEADER + codexLines(token);
  const header = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*["']?keyshifter["']?[ \t]*\][ \t]*(#.*)?\r?(\n|$)/m.exec(t);
  const start = header ? header.index + header[0].length : 0, rest = t.slice(start), next = rest.search(/^[ \t]*\[/m);
  const body = next < 0 ? rest : rest.slice(0, next), lines = body.split('\n');
  if (!header || !lines.every((l) => CODEX_LINE.test(l))) throw new Error('its keyshifter entry is written in a way this tool does not change');
  const kept = lines.filter((l) => !/^[ \t]*(url|command|args|enabled|bearer_token_env_var|http_headers|env_http_headers)[ \t]*=/.test(l)).join('\n');
  return t.slice(0, header.index) + CODEX_HEADER + codexLines(token) + kept + (next < 0 ? '' : rest.slice(next));
}

// ---- run: start a program with your keys, without a .env file ----
/** The token of the keyshifter entry that connect wrote into a settings file, or null. Reads nothing else from it. */
export function savedToken(text, toml = false) {
  let entry = '';
  if (toml) entry = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*["']?keyshifter["']?[ \t]*\][^\n]*\n([\s\S]*?)(?=^[ \t]*\[|(?![\s\S]))/m.exec(text)?.[1] ?? '';
  else try { entry = String(JSON.parse(text)?.mcpServers?.keyshifter?.headers?.Authorization ?? ''); } catch {}
  return /ks_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/.exec(entry)?.[0] ?? null;
}

// These sign in with your plan. With an API key they would quietly switch to paying per use.
export const OWN_LOGIN = { claude: 'ANTHROPIC_API_KEY', codex: 'OPENAI_API_KEY' };

/**
 * The variables for a program: each pool's token and address, as list_key_pools names them. The first pool of a service
 * wins. `only`: just these pools. `left`: what was kept out so the program keeps its own login.
 */
export function runEnv(pools, token, program, only = []) {
  const vars = {}, names = [], left = [];
  for (const id of only) if (!pools.some((p) => p.pool === id)) throw new Error(`This connection has no pool "${id}". It can use: ${pools.map((p) => p.pool).join(', ') || 'none'}.`);
  for (const p of pools) {
    if (!p.env || !p.proxy_base_url || (only.length ? !only.includes(p.pool) : p.env.key in vars)) continue;
    // Only names that say what they are, and only our own address: an answer must never be able to set PATH or NODE_OPTIONS,
    // or to send a program somewhere else.
    if (!/^[A-Z0-9_]+_(KEY|TOKEN)$/.test(p.env.key) || !/^[A-Z0-9_]+_(API|BASE)_URL$/.test(p.env.base_url) || !p.proxy_base_url.startsWith(`${SITE}/p/`)) continue;
    if (!only.length && OWN_LOGIN[program] === p.env.key) { left.push(p); continue; }
    vars[p.env.key] = token;
    vars[p.env.base_url] = p.proxy_base_url;
    names.push(p.name);
  }
  return { vars, names, left };
}

/**
 * The environment for a program that gets our address for Anthropic. Claude Code can send its own login there: after a "No"
 * to its question about ANTHROPIC_API_KEY, and whenever CLAUDE_CODE_ENTRYPOINT says that it is part of the Claude app. So it
 * gets the token in the variable it always uses first, and nothing of the Claude Code or the sign-in around it.
 */
export function anthropicEnv(env, vars, program) {
  if (!vars.ANTHROPIC_BASE_URL) return { ...env, ...vars };
  const next = Object.fromEntries(Object.entries(env).filter(([k]) => k === 'CLAUDE_CONFIG_DIR' || !/^(CLAUDE|ANTHROPIC_(API_KEY|AUTH_TOKEN|CUSTOM_HEADERS)$)/i.test(k)));
  Object.assign(next, vars, { ANTHROPIC_AUTH_TOKEN: vars.ANTHROPIC_API_KEY });
  if (program === 'claude') delete next.ANTHROPIC_API_KEY; // or it asks about it
  return next;
}

/** What in Claude Code's settings would win over that, or null. */
export function otherSignIn(text) {
  let s;
  try { s = JSON.parse(text); } catch { return null; }
  if (s?.apiKeyHelper) return 'apiKeyHelper';
  return Object.keys(s?.env ?? {}).find((k) => /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS)|CLAUDE_CODE_(ENTRYPOINT|OAUTH_TOKEN|USE_\w+))$/.test(k)) ?? null;
}

/** Codex takes no address from the environment, only from its settings. This gives them for one run, before its other arguments. */
export function codexArgs(vars) {
  if (!vars.OPENAI_BASE_URL) return [];
  const provider = { name: 'KeyShifter', base_url: vars.OPENAI_BASE_URL, env_key: 'OPENAI_API_KEY', wire_api: 'responses' };
  return ['-c', 'model_provider=keyshifter', ...Object.entries(provider).flatMap(([k, v]) => ['-c', `model_providers.keyshifter.${k}=${v}`])];
}

// ---- scan: find API keys lying around in plain text ----
export const KEYS_PAGE = `${SITE}/#/keys`;

// Provider label, fixed prefix (the only part a masked key shows besides its last 4), body, `env` preset id.
// Specific sk- prefixes come first; none of these can match inside another, so a key gets exactly one rule.
// shortcut: formats as the providers publish them in 2026; a provider that changes its format needs its row updated.
const KEY_RULES = [
  ['Anthropic', 'sk-ant-', '[A-Za-z0-9_-]{20,}', 'anthropic'],
  ['OpenRouter', 'sk-or-v1-', '[A-Za-z0-9]{32,}', 'openrouter'],
  ['OpenAI', 'sk-proj-', '[A-Za-z0-9_-]{20,}', 'openai'],
  ['OpenAI', 'sk-svcacct-', '[A-Za-z0-9_-]{20,}', 'openai'],
  ['OpenAI', 'sk-admin-', '[A-Za-z0-9_-]{20,}', 'openai'],
  ['OpenAI-style', 'sk-', '[A-Za-z0-9]{32,}', 'openai'], // classic OpenAI format, also used by DeepSeek and others
  ['Google', 'AIza', '[A-Za-z0-9_-]{35}', 'google'],
  ['Groq', 'gsk_', '[A-Za-z0-9]{32,}', 'groq'],
  ['xAI', 'xai-', '[A-Za-z0-9]{32,}', 'xai'],
  ['Hugging Face', 'hf_', '[A-Za-z0-9]{30,}', 'huggingface'],
  ['Replicate', 'r8_', '[A-Za-z0-9]{30,}', 'replicate'],
  ['Perplexity', 'pplx-', '[A-Za-z0-9]{32,}', 'perplexity'],
  ['GitHub', 'ghp_', '[A-Za-z0-9]{36}', 'github'],
  ['GitHub', 'github_pat_', '[A-Za-z0-9_]{40,}', 'github'],
  ['AWS', 'AKIA', '[0-9A-Z]{16}', null],
  ['Stripe', 'sk_live_', '[A-Za-z0-9]{20,}', 'stripe'],
  ['Stripe', 'rk_live_', '[A-Za-z0-9]{20,}', 'stripe'],
].map(([provider, prefix, body, env]) => ({ provider, prefix, body, env, re: new RegExp(`^${prefix}${body}$`) }));

// A key must stand alone: not glued to other key characters on either side (so nothing inside a ks_ token matches).
const KEY_RE = new RegExp(`(?<![A-Za-z0-9_-])(?:${KEY_RULES.map((r) => r.prefix + r.body).join('|')})(?![A-Za-z0-9_-])`, 'g');

// Env var names for keys that have no fixed prefix, by the name's first word (MISTRAL_API_KEY -> MISTRAL).
const NAME_PROVIDERS = {
  MISTRAL: ['Mistral', 'mistral'], ELEVENLABS: ['ElevenLabs', 'elevenlabs'], XI: ['ElevenLabs', 'elevenlabs'],
  TOGETHER: ['Together AI', 'together'], TOGETHERAI: ['Together AI', 'together'], DEEPSEEK: ['DeepSeek', 'deepseek'],
  COHERE: ['Cohere', 'cohere'], CO: ['Cohere', 'cohere'],
};
const nameProvider = (name) => NAME_PROVIDERS[String(name ?? '').toUpperCase().split('_')[0]] ?? null;
// Names that say "this is an API key". Plain *_TOKEN and *_SECRET are left out: too many of those are not provider keys.
const KEY_NAME = /(?:^|_)(?:API_?KEY|API_?TOKEN|ACCESS_?TOKEN|AUTH_?TOKEN|SECRET_ACCESS_KEY)$/;
const ENV_LINE = /^\s*(?:#\s*)?(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
// The variable a key is assigned to (OPENAI_API_KEY= or "OPENAI_API_KEY": "). It must be a whole word: never the
// tail of another key, as in sk-…AAAA:sk-…, which would print part of that key.
const NAME_BEFORE = /(?:^|[^A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_]{0,63})["']?\s*[=:]\s*["']?$/;

/** Prefix plus the last 4 characters at most, and the last 4 only when at least 12 more stay hidden. */
export const maskKey = (key, shown = 0) => `${key.slice(0, shown)}…${key.length - shown >= 16 ? key.slice(-4) : ''}`;

/** sk-xxxx…, your-key-here, <...>, ${VAR}, AKIA…EXAMPLE, 1234567…: text people put in examples, not keys. */
export const isPlaceholder = (body) =>
  /^(.)\1*$/.test(body.replace(/[-_.]/g, ''))
  || /^(?:your|insert|enter|paste|replace|fake|test|demo)/i.test(body)
  || /example|placeholder|changeme|redacted|dummy|sample|x{5}|\*{3}|\.{3}|…|0123456|1234567|abcdefg|[<>{}$]/i.test(body);

/** A value under an API key name that looks like a real key: long, one token, mixed characters, not a placeholder. */
const looksLikeKey = (v) =>
  v.length >= 20 && v.length <= 300 && /^[A-Za-z0-9_\-.+/=]+$/.test(v) && !v.startsWith('ks_')
  && !isPlaceholder(v.slice(KEY_RULES.find((r) => v.startsWith(r.prefix))?.prefix.length ?? 0)) // sk-proj-your-key…
  && [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(v)).length >= 2;

/**
 * Finds API keys in a file's text. Returns { line, provider, name, masked, env } and never the key itself.
 * Keys without a known prefix are found by their variable name, and only when `env` is set (.env-style files).
 */
export function scanText(text, { env = false } = {}) {
  const found = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    let hits = 0;
    for (const m of line.matchAll(KEY_RE)) {
      const key = m[0];
      const rule = KEY_RULES.find((r) => r.re.test(key));
      if (isPlaceholder(key.slice(rule.prefix.length))) continue;
      const from = Math.max(0, m.index - 100);
      const name = NAME_BEFORE.exec((from ? '-' : '') + line.slice(from, m.index))?.[1] ?? null; // '-': the cut is not a word start
      const byName = rule.provider === 'OpenAI-style' ? nameProvider(name) : null; // DEEPSEEK_API_KEY=sk-… is DeepSeek
      found.push({ line: i + 1, provider: byName?.[0] ?? rule.provider, name, masked: maskKey(key, rule.prefix.length), env: byName ? byName[1] : rule.env });
      hits++;
    }
    const m = env && !hits ? ENV_LINE.exec(line) : null;
    if (!m || !KEY_NAME.test(m[1].toUpperCase()) || /PUBLIC|PUBLISHABLE/i.test(m[1])) return; // NEXT_PUBLIC_* is public on purpose
    const raw = m[2].trim();
    const value = /^(["'])(.*?)\1/.exec(raw)?.[2] ?? raw.split(/\s+#/)[0].trim();
    if (!looksLikeKey(value)) return;
    const [provider, envId] = nameProvider(m[1]) ?? ['Other', null];
    found.push({ line: i + 1, provider, name: m[1], masked: maskKey(value), env: envId });
  });
  return found;
}

/** Masks anything key-shaped in text that is about to be printed, such as a mistyped argument. */
export const redactKeys = (text) => String(text).replace(KEY_RE, (k) => maskKey(k, KEY_RULES.find((r) => r.re.test(k)).prefix.length));

/** 'env' for .env-style files, 'config' for project agent configs, null for files scan does not read. */
export function fileKind(name, parent = '') {
  if (name.endsWith('.env') || name.startsWith('.env.') || name === '.envrc') return 'env';
  if (name === '.mcp.json' || (parent === '.cursor' && name === 'mcp.json') || (parent === '.claude' && /^settings.*\.json$/.test(name))) return 'config';
  return null;
}

/** Folders scan never walks into: dependencies, build output, caches, virtualenvs and version control. */
export const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.turbo',
  '.cache', '.parcel-cache', '.venv', 'venv', '__pycache__', '.tox', '.pytest_cache', '.mypy_cache', 'vendor', 'target',
  'coverage', '.gradle', 'Pods', 'DerivedData', '.terraform', 'Library', '.Trash',
]);
