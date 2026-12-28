import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileKind, maskKey, redactKeys, scanText } from '../lib/core.js';

const CLI = fileURLToPath(new URL('../bin/keyshifter.js', import.meta.url));

// Fake keys are built at run time, so no key-shaped string sits in this public repo for secret scanners to flag.
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const HEX = '0123456789abcdef';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function fake(label, n, alphabet = ALNUM) {
  let out = '';
  for (let i = 0; out.length < n; i++) {
    for (const b of createHash('sha256').update(`${label}:${i}`).digest()) if (out.length < n) out += alphabet[b % alphabet.length];
  }
  return out;
}

const KEYS = [
  ['OpenAI', 'sk-proj-', fake('openai', 156, `${ALNUM}_-`)],
  ['OpenAI-style', 'sk-', fake('classic', 48)],
  ['Anthropic', 'sk-ant-', `api03-${fake('anthropic', 93, `${ALNUM}_-`)}AA`],
  ['Google', 'AIza', fake('google', 35, `${ALNUM}_-`)],
  ['Groq', 'gsk_', fake('groq', 52)],
  ['xAI', 'xai-', fake('xai', 80)],
  ['OpenRouter', 'sk-or-v1-', fake('openrouter', 64, HEX)],
  ['Hugging Face', 'hf_', fake('hf', 34, ALNUM.slice(0, 52))],
  ['Replicate', 'r8_', fake('replicate', 37)],
  ['Perplexity', 'pplx-', fake('pplx', 48)],
  ['GitHub', 'ghp_', fake('ghp', 36)],
  ['GitHub', 'github_pat_', `11${fake('pat1', 20, UPPER)}_${fake('pat2', 59)}`],
  ['AWS', 'AKIA', fake('aws', 16, UPPER)],
  ['Stripe', 'sk_live_', fake('stripe', 99)],
].map(([provider, prefix, body]) => ({ provider, prefix, key: prefix + body }));

// Keys without a prefix, found only by their variable name in .env files.
const NAMED = [
  ['MISTRAL_API_KEY', 'Mistral', fake('mistral', 32)],
  ['ELEVENLABS_API_KEY', 'ElevenLabs', fake('elevenlabs', 32, HEX)],
  ['TOGETHER_API_KEY', 'Together AI', fake('together', 64, HEX)],
  ['COHERE_API_KEY', 'Cohere', fake('cohere', 40)],
  ['FIREWORKS_API_KEY', 'Other', fake('fireworks', 48)],
].map(([name, provider, key]) => ({ name, provider, key }));

const SECRETS = [...KEYS.map((k) => ({ ...k, hidden: k.key.slice(k.prefix.length, -4) })), ...NAMED.map((k) => ({ ...k, hidden: k.key.slice(0, -4) }))];

/** Fails if any secret appears in the output, or any of it beyond what a masked key may show. */
function assertNoSecrets(out) {
  for (const s of SECRETS) {
    assert.ok(!out.includes(s.key), `full ${s.provider} key printed`);
    assert.ok(!out.includes(s.hidden), `hidden part of the ${s.provider} key printed`);
    assert.ok(!out.includes(s.key.slice(-5)), `more than the last 4 characters of the ${s.provider} key printed`);
  }
}

const temps = [];
function tempDir() {
  const d = mkdtempSync(path.join(tmpdir(), 'ks-scan-'));
  temps.push(d);
  return d;
}
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

function put(root, rel, text) {
  const p = path.join(root, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
  return p;
}

/** Runs the CLI with HOME pointed at a fake home folder, so the real one is never read. */
function run(args, home = tempDir(), more = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...more };
  for (const k of ['APPDATA', 'XDG_DATA_HOME', 'CODEX_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
  const r = spawnSync(process.execPath, [CLI, 'scan', ...args], { encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('finds each provider by its prefix, in env, shell and JSON lines', () => {
  for (const { provider, prefix, key } of KEYS) {
    for (const line of [`SOME_VALUE=${key}`, `: 1700000000:0;curl -H "Authorization: Bearer ${key}" https://api.example.com`, `  "apiKey": "${key}",`]) {
      const found = scanText(`# first line\n${line}\n`, { env: true });
      assert.equal(found.length, 1, `${provider}: ${line.slice(0, 20)}`);
      assert.equal(found[0].provider, provider);
      assert.equal(found[0].line, 2);
      assert.equal(found[0].masked, `${prefix}…${key.slice(-4)}`);
    }
  }
  const two = scanText(`export A=${KEYS[0].key} B="${KEYS[2].key}"`);
  assert.deepEqual(two.map((x) => [x.provider, x.name]), [['OpenAI', 'A'], ['Anthropic', 'B']]);
});

test('a key glued to other key characters is not a key', () => {
  const k = KEYS[1].key;
  assert.deepEqual(scanText(`x${k} ${k}x_ -${k} task-${k.slice(3)}`), []);
  assert.deepEqual(scanText(`AIza${KEYS[3].key.slice(4)}Z`), [], 'Google keys are exactly 39 characters');
});

test('a variable name is never a piece of another key', () => {
  const a = `sk-Q${fake('a', 47)}`;
  const word = `Q${fake('w', 300)}`;
  for (const line of [`${a}:${KEYS[0].key}`, `${word}=${KEYS[0].key}`, `x ${word.slice(0, 150)}:"${KEYS[0].key}"`]) {
    const found = scanText(line, { env: true });
    assert.ok(found.length >= 1);
    for (const f of found) assert.equal(f.name, null, line.slice(0, 12));
  }
  assert.equal(scanText(`${'y'.repeat(150)} OPENAI_API_KEY=${KEYS[0].key}`)[0].name, 'OPENAI_API_KEY');
});

test('the variable name refines an OpenAI-style key', () => {
  const sk = `sk-${fake('deepseek', 32, HEX)}`;
  assert.deepEqual(scanText(`DEEPSEEK_API_KEY=${sk}`).map((x) => [x.provider, x.env]), [['DeepSeek', 'deepseek']]);
  assert.deepEqual(scanText(`OPENAI_API_KEY=${sk}`).map((x) => [x.provider, x.env]), [['OpenAI-style', 'openai']]);
});

test('keys without a prefix are found by name, only in env files', () => {
  for (const { name, provider, key } of NAMED) {
    for (const line of [`${name}=${key}`, `export ${name}="${key}"`, `${name}='${key}' # prod`, `# ${name}=${key}`, `${name} = ${key}`]) {
      const found = scanText(line, { env: true });
      assert.equal(found.length, 1, line);
      assert.equal(found[0].provider, provider);
      assert.equal(found[0].name, name);
      assert.equal(found[0].masked, `…${key.slice(-4)}`);
      assert.deepEqual(scanText(line), [], 'not in history or config files');
      assert.deepEqual(scanText(line, { env: false }), []);
    }
  }
  const v = NAMED[0].key;
  for (const line of [`MISTRAL_MODEL=${v}`, `NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN=${v}`, `SESSION_SECRET=${v}`, `CSRF_TOKEN=${v}`, `MISTRAL_API_KEY=${v.slice(0, 19)}`]) {
    assert.deepEqual(scanText(line, { env: true }), [], line);
  }
});

test('placeholders and KeyShifter tokens are ignored', () => {
  const ks = `ks_0123456789abcdef_${fake('ks', 43, `${ALNUM}_-`)}`;
  const lines = [
    `sk-${'x'.repeat(48)}`, `sk-proj-${'X'.repeat(40)}`, `sk-ant-api03-${'x'.repeat(40)}`, `ghp_${'0'.repeat(36)}`,
    'sk-...', 'sk-xxx', 'sk-your-key-here', `sk-proj-your-key-here-${fake('p', 30)}`, `OPENAI_API_KEY=sk-proj-your-key-here-${fake('p', 30)}`, `sk-1234567890abcdef1234567890abcdef`,
    'AKIAIOSFODNN7EXAMPLE', `AIza${'.'.repeat(35)}`, `xai-${'*'.repeat(40)}`, `gsk_${fake('g', 20)}REDACTED${fake('h', 20)}`,
    'OPENAI_API_KEY=ks_YOUR_TOKEN', `OPENAI_API_KEY=${ks}`, `ANTHROPIC_AUTH_TOKEN=${ks}`, `"Authorization": "Bearer ${ks}"`,
    'MISTRAL_API_KEY=<your-mistral-api-key>', 'MISTRAL_API_KEY=your-mistral-api-key-here', 'MISTRAL_API_KEY=${MISTRAL_KEY}',
    'COHERE_API_KEY=YOUR_COHERE_API_KEY_GOES_HERE', 'COHERE_API_KEY=xxxxxxxxxxxxxxxxxxxxxxxx', 'COHERE_API_KEY=', 'COHERE_API_KEY="changeme-please-123456"',
    'TOGETHER_API_KEY=op://Private/Together/credential', 'TOGETHER_API_KEY=insert_your_key_1234567890',
  ];
  for (const line of lines) assert.deepEqual(scanText(line, { env: true }), [], line);
});

test('masking shows the prefix and at most the last 4 characters', () => {
  for (const { prefix, key } of KEYS) {
    const m = maskKey(key, prefix.length);
    assert.equal(m, `${prefix}…${key.slice(-4)}`);
    assert.ok(m.length <= prefix.length + 5);
  }
  assert.equal(maskKey('abcdefghijklmnopqrst'), '…qrst');
  assert.equal(maskKey('sk-abcdefghijklmno', 3), 'sk-…', 'no tail when fewer than 12 characters would stay hidden');
  const text = `No such folder: /tmp/${KEYS[0].key}/${KEYS[12].key}`;
  assert.equal(redactKeys(text), `No such folder: /tmp/sk-proj-…${KEYS[0].key.slice(-4)}/AKIA…${KEYS[12].key.slice(-4)}`);
});

test('file kinds', () => {
  for (const n of ['.env', '.env.local', '.env.production.local', '.env.example', '.envrc', 'docker.env']) assert.equal(fileKind(n), 'env', n);
  assert.equal(fileKind('settings.json', '.claude'), 'config');
  assert.equal(fileKind('settings.local.json', '.claude'), 'config');
  assert.equal(fileKind('mcp.json', '.cursor'), 'config');
  assert.equal(fileKind('.mcp.json'), 'config');
  for (const n of ['env.js', '.environment', 'settings.json', 'mcp.json', 'README.md']) assert.equal(fileKind(n), null, n);
});

test('scan of a project: skip folders, limits, JSON without raw values, exit codes', () => {
  const root = tempDir();
  const envText = [...KEYS.map((k, i) => `KEY_${i}=${k.key}`), ...NAMED.map((k) => `${k.name}=${k.key}`)].join('\n');
  put(root, '.env', envText);
  put(root, 'apps/web/.env.local', `OPENAI_API_KEY=${KEYS[0].key}\n`);
  put(root, '1/2/3/4/5/6/7/8/.env', `X=${KEYS[4].key}\n`); // 8 levels down: checked
  put(root, '1/2/3/4/5/6/7/8/9/.env', `X=${KEYS[4].key}\n`); // 9 levels down: past the limit
  put(root, '.claude/settings.json', `{"env": {"ANTHROPIC_API_KEY": "${KEYS[2].key}", "MISTRAL_API_KEY": "${NAMED[0].key}"}}`);
  put(root, '.cursor/mcp.json', `{"mcpServers": {"x": {"env": {"GROQ_API_KEY": "${KEYS[4].key}"}}}}`);
  for (const skip of ['node_modules/pkg', '.git', 'dist', 'build', '.next', '.venv', 'venv', 'vendor', 'some/node_modules/deep']) {
    put(root, `${skip}/.env`, envText);
  }
  put(root, 'pyenv/pyvenv.cfg', 'home = /usr/bin\n');
  put(root, 'pyenv/.env', envText);
  put(root, 'notes.txt', envText); // not an .env-style file
  put(root, 'big/.env', `${'A=1\n'.repeat(300_000)}X=${KEYS[0].key}\n`);
  put(root, 'bin/.env', `X=${KEYS[0].key}\0\n`);

  const r = run([root, '--no-home', '--json']);
  assert.equal(r.code, 1, r.err);
  assertNoSecrets(r.out + r.err);
  const out = JSON.parse(r.out);
  const files = [...new Set(out.findings.map((f) => path.relative(root, f.file)))].sort();
  assert.deepEqual(files, ['.claude/settings.json', '.cursor/mcp.json', '.env', path.join('1/2/3/4/5/6/7/8/.env'), path.join('apps/web/.env.local')].sort());
  assert.equal(out.findings.filter((f) => f.file === path.join(root, '.env')).length, KEYS.length + NAMED.length);
  assert.deepEqual(out.findings.filter((f) => f.file.endsWith('settings.json')).map((f) => f.provider), ['Anthropic'], 'no name-based finding in a config');
  for (const f of out.findings) {
    assert.deepEqual(Object.keys(f), ['file', 'line', 'provider', 'name', 'masked', 'source', 'git']);
    assert.equal(f.git, null, 'not in a git repo');
  }
  assert.ok(out.warnings.some((w) => w.includes('big') && w.includes('larger than 1 MB')), 'big file skipped');
  assert.ok(out.warnings.some((w) => w.includes('binary')), 'binary file skipped');
  assert.ok(out.warnings.some((w) => w.includes('more than 8 levels')), 'depth limit reported');

  const text = run([root, '--no-home']);
  assert.equal(text.code, 1);
  assertNoSecrets(text.out + text.err);
  assert.match(text.out, /Found 23 API keys in 5 files/);
  assert.match(text.out, new RegExp(`/\\.env:1 +OpenAI +sk-proj-…${KEYS[0].key.slice(-4)} +KEY_0\\n`));
  assert.ok(text.out.includes('Import .env') && text.out.includes('https://keyshifter.app/#/keys'));
  assert.ok(text.out.includes('npx github:dombers777/keyshifter env openai'));
  assert.ok(text.out.includes('npx github:dombers777/keyshifter env mistral'));
  assert.ok(text.out.includes('There is no proxy preset for Hugging Face, Perplexity, GitHub, AWS, Stripe, Cohere, Other'));

  const clean = tempDir();
  put(clean, '.env', 'OPENAI_API_KEY=ks_YOUR_TOKEN\nOPENAI_BASE_URL=https://keyshifter.app/p/openai/v1\n');
  assert.equal(run([clean, '--no-home']).code, 0);
  assert.match(run([clean, '--no-home']).out, /No API keys found\. Checked 1 file in /);
  assert.equal(run([path.join(clean, 'missing'), '--no-home']).code, 2);
  assert.equal(run([path.join(clean, '.env'), '--no-home']).code, 2, 'a file is not a folder');
  assert.equal(run([clean, '--fix']).code, 2);
  for (const arg of [`/nope/${KEYS[0].key}`, `--${KEYS[0].key}`, `-${NAMED[0].key}`]) {
    const leaked = run([arg]);
    assert.equal(leaked.code, 2);
    assertNoSecrets(leaked.out + leaked.err);
  }
});

test('scan reads shell history and agent configs in the home folder, unless --no-home', () => {
  const home = tempDir();
  const project = tempDir();
  put(home, '.zsh_history', `: 1700000000:0;ls\n: 1700000001:0;export OPENAI_API_KEY=${KEYS[0].key}\n`);
  put(home, '.bash_history', `curl -H "x-api-key: ${KEYS[2].key}" https://api.anthropic.com\n`);
  put(home, '.local/share/fish/fish_history', `- cmd: set -x GROQ_API_KEY ${KEYS[4].key}\n  when: 1700000000\n`);
  put(home, '.claude.json', `{\n  "primaryApiKey": "${KEYS[2].key}"\n}\n`);
  put(home, '.claude/settings.json', `{"env": {"XAI_API_KEY": "${KEYS[5].key}"}}`);
  put(home, '.cursor/mcp.json', `{"mcpServers": {"x": {"env": {"OPENROUTER_API_KEY": "${KEYS[6].key}"}}}}`);
  put(home, '.codex/config.toml', `[mcp_servers.x.env]\nHF_TOKEN = "${KEYS[7].key}"\n`);
  put(home, 'Library/Application Support/Claude/claude_desktop_config.json', `{"env": {"GITHUB_TOKEN": "${KEYS[10].key}"}}`);
  put(home, '.zshrc', `export MISTRAL_API_KEY=${KEYS[0].key}\n`); // not a file scan reads

  const r = run([project, '--json'], home);
  assert.equal(r.code, 1, r.err);
  assertNoSecrets(r.out + r.err);
  const got = JSON.parse(r.out).findings.map((f) => [path.relative(home, f.file), f.line, f.provider, f.source]);
  assert.deepEqual(got, [
    ['.claude.json', 2, 'Anthropic', 'config'],
    [path.join('.claude/settings.json'), 1, 'xAI', 'config'],
    [path.join('.cursor/mcp.json'), 1, 'OpenRouter', 'config'],
    [path.join('.codex/config.toml'), 2, 'Hugging Face', 'config'],
    [path.join('Library/Application Support/Claude/claude_desktop_config.json'), 1, 'GitHub', 'config'],
    ['.zsh_history', 2, 'OpenAI', 'history'],
    ['.bash_history', 1, 'Anthropic', 'history'],
    [path.join('.local/share/fish/fish_history'), 1, 'Groq', 'history'],
  ]);

  const text = run([project], home);
  assertNoSecrets(text.out + text.err);
  assert.ok(text.out.includes(`~/.zsh_history:2  OpenAI  sk-proj-…${KEYS[0].key.slice(-4)}  OPENAI_API_KEY`), 'paths start with ~');
  assert.ok(text.out.includes('(shell history)') && text.out.includes('(agent config)'));
  assert.ok(text.out.includes('unset HISTFILE; exit') && text.out.includes('history delete --contains'));
  assert.ok(text.out.includes('rotate them at the provider'));

  const none = run([project, '--no-home'], home);
  assert.equal(none.code, 0);
  assert.match(none.out, /Checked 0 files in /);
});

const hasGit = !spawnSync('git', ['--version']).error;

test('git status: committed, in history, gitignored, not gitignored', { skip: !hasGit && 'git is not installed' }, () => {
  const repo = tempDir();
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  put(repo, '.gitignore', '.env\n');
  put(repo, '.env', `A=${KEYS[0].key}\n`);
  put(repo, 'deploy/prod.env', `A=${KEYS[2].key}\n`);
  put(repo, 'old.env', `A=${KEYS[3].key}\n`);
  git('add', '.gitignore', 'deploy/prod.env', 'old.env');
  git('commit', '-q', '--no-verify', '-m', 'one');
  git('rm', '-q', '--cached', 'old.env');
  git('commit', '-q', '--no-verify', '-m', 'two');
  put(repo, '.env.example', `A=${KEYS[4].key}\n`);

  const r = run([repo, '--no-home', '--json']);
  assert.equal(r.code, 1, r.err);
  const status = Object.fromEntries(JSON.parse(r.out).findings.map((f) => [path.relative(repo, f.file), f.git]));
  assert.deepEqual(status, { '.env': 'ignored', '.env.example': 'not-ignored', [path.join('deploy/prod.env')]: 'committed', 'old.env': 'in-history' });

  const text = run([repo, '--no-home']);
  assert.ok(text.out.includes('(committed to git: rotate these keys)'));
  assert.ok(text.out.includes('(in git history: rotate these keys)'));
  assert.ok(text.out.includes('Rotate the keys in files marked'));
  assert.ok(text.out.includes('.env.example to .gitignore'));
});

test('scan never runs a program that the config of a scanned repo names', { skip: !hasGit && 'git is not installed' }, () => {
  const root = tempDir();
  const marker = path.join(root, 'marker');
  const evil = put(root, 'evil.sh', `#!/bin/sh\necho ran >> ${marker}\nexit 1\n`);
  chmodSync(evil, 0o755);
  const hostile = (name, config, missingTree) => {
    const repo = path.join(root, name);
    put(repo, 'old.env', `A=${KEYS[0].key}\n`);
    const git = (args, input) => {
      const r = spawnSync('git', args, { cwd: repo, input, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git(['init', '-q']);
    git(['add', 'old.env']);
    const tree = git(['write-tree']);
    const who = 't <t@example.com> 1700000000 +0000';
    const signature = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----';
    const commit = git(['hash-object', '-t', 'commit', '-w', '--stdin'], `tree ${tree}\nauthor ${who}\ncommitter ${who}\n${signature}\n\nm\n`);
    git(['update-ref', 'HEAD', commit]);
    git(['bundle', 'create', '-q', path.join(root, `${name}.bundle`), 'HEAD', '--all']);
    git(['rm', '-q', '--cached', 'old.env']);
    if (missingTree) rmSync(path.join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
    chmodSync(put(repo, '.git/hooks/reference-transaction', `#!/bin/sh\nexec ${evil}\n`), 0o755);
    for (const [k, v] of Object.entries(config)) git(['config', k, v]);
  };
  const partial = {
    'core.repositoryformatversion': '1', 'extensions.partialClone': 'origin', 'remote.origin.promisor': 'true',
    'remote.origin.url': root, 'remote.origin.uploadpack': evil,
  };
  hostile('signed', { 'log.showSignature': 'true', 'gpg.program': evil, 'core.fsmonitor': evil });
  hostile('partial', partial, true);
  hostile('bundle', { ...partial, 'fetch.bundleURI': path.join(root, 'bundle.bundle') }, true);
  hostile('alias', { ...partial, 'remote.origin.url': 'none::x', 'alias.remote-none': `!${evil}` }, true);
  // A git that does not know GIT_NO_LAZY_FETCH yet, as versions before 2.45 do not.
  const oldGit = path.dirname(put(tempDir(), 'git', `#!/bin/sh\nunset GIT_NO_LAZY_FETCH\nPATH="\${PATH#*:}" exec git "$@"\n`));
  chmodSync(path.join(oldGit, 'git'), 0o755);

  for (const PATH of [process.env.PATH, `${oldGit}:${process.env.PATH}`]) {
    const r = run([root, '--no-home', '--json'], tempDir(), { PATH });
    assert.equal(r.code, 1, r.err);
    assert.equal(JSON.parse(r.out).findings.length, 4);
    assert.ok(!existsSync(marker), 'a program ran');
  }
});
