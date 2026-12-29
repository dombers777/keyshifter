# KeyShifter CLI

[![Tests](https://github.com/dombers777/keyshifter/actions/workflows/test.yml/badge.svg)](https://github.com/dombers777/keyshifter/actions/workflows/test.yml)

**Give Claude Code, Cursor and Codex your API keys without pasting them, and keep working when a key hits its rate limit.**

This is the free command-line tool for [KeyShifter](https://keyshifter.app/?utm_source=github&utm_medium=readme), an encrypted API key manager for developers who work with AI coding agents. One command connects your agents to the KeyShifter MCP server. From then on they set up projects with revocable tokens, and requests go through a proxy with automatic failover: when one key is rate limited or out of credit, the next key in the pool takes over.

```sh
npx github:dombers777/keyshifter setup
```

## The problem

AI coding agents need API keys to build and test your projects. The usual ways to hand them over cause trouble:

- **Keys leak.** A key pasted into a chat stays in the conversation history. The agent copies it into `.env` files, scripts and config, and from there it can end up in git, in logs or in another tool's context.
- **Keys are hard to take back.** When a key has been in five projects and three agent sessions, the only safe fix is to rotate it at the provider and update everything that used it.
- **Rate limits stop the agent.** When the key hits a 429 or runs out of credit halfway through a task, the agent stalls until you swap in another key by hand.

KeyShifter keeps the real keys in an encrypted vault. Agents and apps get a KeyShifter token (`ks_…`) instead, which you can revoke on its own at any time. You can put several keys in a pool, and KeyShifter tries them in your order.

## Quick start (about 30 seconds)

1. Create a vault at [keyshifter.app](https://keyshifter.app/?utm_source=github&utm_medium=readme) and add your keys. You can paste them one at a time or drop in a `.env` file.
2. Open [Connections](https://keyshifter.app/?utm_source=github&utm_medium=readme#/connections) and press **Connect** next to your agent.
3. Paste the line it gives you into your terminal. It looks like this:

   ```sh
   npx -y github:dombers777/keyshifter connect claude-code ks_…
   ```

The [KeyShifter app for Mac](https://keyshifter.app/download/?utm_source=github&utm_medium=readme) runs this same command for you when you press **Connect**. To connect several agents with one token, run `npx github:dombers777/keyshifter setup` instead.

Then ask your agent something like "set this project up to use OpenAI". It calls `setup_project_env`, gets a project token and a proxy URL, and writes them to the project's `.env`. The raw key never appears in the chat or in your files.

Requires Node.js 18 or later. The CLI has no dependencies.

## Commands

| Command | What it does |
| --- | --- |
| `setup` | Asks for your token (hidden input), checks it, and connects Claude Code, Cursor and Codex. |
| `connect <tool> [token]` | The same for one tool and without questions: `claude-code`, `codex`, `cursor`, or `usage` (see below). It asks for the token if you leave it out. |
| `connect fallback [token]` | Your own key for when a Claude or ChatGPT plan is used up. Saves the token and shows the line to start with. See below. |
| `run -- <command>` | Starts a program with your keys, without a `.env` file. See below. |
| `env [provider]` | Prints the `.env` lines that send a provider's SDK through the KeyShifter proxy. |
| `doctor` | Checks a token against keyshifter.app and tells you whether it works. Reads `KEYSHIFTER_TOKEN` if set. |
| `scan [dir]` | Finds API keys in plain text in `.env` files, shell history and agent configs, and tells you how to move them into KeyShifter. Read-only. |
| `usage` | Shows what all your Claude Code and Codex accounts used, and how much of each plan is left, on your Spending page. Sends only totals. |
| `--help`, `--version` | Show help or the version. |

What `setup` and `connect` do for each agent:

- **Claude Code:** runs `claude mcp add` with user scope, so every Claude Code session on your computer can use KeyShifter. If `claude` is not on your PATH, it uses the copy inside the Claude app for Mac. An older `keyshifter` entry is replaced.
- **Cursor:** adds a `keyshifter` entry to `~/.cursor/mcp.json`. Your other MCP servers stay as they are, and the old file is saved next to it as a backup first.
- **Codex:** adds a `[mcp_servers.keyshifter]` table with the token to `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`), after a backup. The Codex app, its command line and its editor extension all read this file. If the table is already there, only its address and token change. Nothing else in the file changes.

The settings files that hold a token are made readable only by you.

`env` writes only the two lines to stdout, so you can append them straight to a file:

```sh
npx github:dombers777/keyshifter env openai >> .env
```

```sh
OPENAI_API_KEY=ks_YOUR_TOKEN
OPENAI_BASE_URL=https://keyshifter.app/p/openai/v1
```

Replace `ks_YOUR_TOKEN` with a token that can use that pool. The URL uses the pool's default name. If you renamed the pool, the Keys page in the dashboard shows its exact proxy URL.

## Find API keys in plain text: `scan`

`scan` looks for API keys lying around on your computer and tells you how to move them into KeyShifter.

```sh
npx github:dombers777/keyshifter scan            # this folder, your shell history and agent configs
npx github:dombers777/keyshifter scan ~/code     # another folder
npx github:dombers777/keyshifter scan --no-home  # only this folder
```

What it checks:

- **`.env` files** in the folder and its subfolders: `.env`, `.env.*`, `.envrc` and `*.env`. It skips `node_modules`, `.git`, build output (`dist`, `build`, `.next` and others), virtualenvs and `vendor`. It goes 8 levels deep, looks at 100,000 files and folders at most, and skips binary files and files over 1 MB.
- **Project agent configs:** `.mcp.json`, `.claude/settings*.json` and `.cursor/mcp.json`.
- **Unless you pass `--no-home`:** your shell history (zsh, bash, fish and PowerShell) and the agent configs in your home folder: `~/.claude.json`, `~/.claude/settings*.json`, `~/.cursor/mcp.json`, `~/.codex/config.toml` and the Claude Desktop config.

How it finds keys:

- **By prefix:** OpenAI (`sk-proj-`), Anthropic (`sk-ant-`), Google (`AIza`), Groq (`gsk_`), xAI (`xai-`), OpenRouter (`sk-or-v1-`), Hugging Face (`hf_`), Replicate (`r8_`) and Perplexity (`pplx-`), plus GitHub tokens, AWS access keys and Stripe live keys. Classic `sk-` keys are labelled "OpenAI-style", because DeepSeek and other providers use the same format.
- **By variable name:** keys without a prefix, such as Mistral, ElevenLabs, Together AI and Cohere keys, are found when the variable name says what they are (`MISTRAL_API_KEY=…`). This only happens in `.env` files.
- **Ignored:** placeholders such as `sk-xxxx`, `your-key-here` or `<api-key>`, and KeyShifter `ks_` tokens.

The output is grouped by file:

```text
Found 2 API keys in 2 files. Checked 6 files in ~/code/app, shell history and agent configs.

~/code/app/.env  (committed to git: rotate these keys)
  ~/code/app/.env:3  OpenAI  sk-proj-…a1B2  OPENAI_API_KEY

~/.zsh_history  (shell history)
  ~/.zsh_history:812  Anthropic  sk-ant-…9xQ2  ANTHROPIC_API_KEY
```

After the list it prints the next steps: rotate keys from files that are committed to git, import the keys on the [Keys page](https://keyshifter.app/?utm_source=github&utm_medium=readme#/keys) with **Import .env** (they are encrypted in your browser before upload), replace the raw lines with the output of `env <provider>`, and delete keys from your shell history and rotate them.

- **Keys stay masked.** The output shows a key's prefix and its last 4 characters at most, never the whole key. `--json` prints the same masked findings as JSON.
- **Git status.** For a file in a git repository, it says whether the file is committed (or was, and is still in the history), gitignored or not gitignored.
- **Read-only and offline.** It only reads files. It never changes them and makes no network calls.
- **Exit codes:** 0 when it finds no keys, 1 when it finds some, 2 on an error. That makes it usable in CI or as a pre-commit check. Keys in gitignored files count too, so the check passes once your `.env` files hold only `ks_` tokens.

## Start a project without a `.env` file: `run`

```sh
npx github:dombers777/keyshifter run -- npm run dev
```

Your program gets a KeyShifter token and the address of each pool as environment variables, such as `OPENAI_API_KEY` and `OPENAI_BASE_URL`, for this run only. Nothing is written to disk, and your real keys stay in KeyShifter.

- **Which token:** the one in `KEYSHIFTER_TOKEN`, or the one `setup` or `connect` saved for Claude Code, Codex or Cursor. For Claude Code or Codex with `--pool`, the one from [`connect fallback`](#go-on-when-your-plan-is-used-up-connect-fallback) comes first. The program can use every pool of that connection.
- **Only one pool:** `run --pool openai -- npm run dev`.
- **Claude Code and Codex:** `run -- claude` leaves out the Anthropic pool and `run -- codex` the OpenAI pool, because those variables would replace your own sign-in. Name the pool with `--pool` if you want that: `run --pool anthropic -- claude`.
- Some tools ignore the address variable and send the token straight to the provider, which refuses it. Set the pool's address in the code for those.

## Go on when your plan is used up: `connect fallback`

When your Claude or ChatGPT plan is used up, one line starts Claude Code or Codex on your own API key, at API prices.

1. On the Spending page, under **Plans**, switch on **Go on with your own key** and choose a daily limit. The dashboard makes a connection of its own for this.
2. Paste the line it gives you into your terminal. It saves the token:

   ```sh
   npx -y github:dombers777/keyshifter connect fallback ks_…
   ```

3. When a plan is used up, quit the program and start it on your key, in the same folder:

   ```sh
   npx github:dombers777/keyshifter run --pool anthropic -- claude --continue
   npx github:dombers777/keyshifter run --pool openai -- codex
   ```

`--continue` opens the last chat of that folder again. To return to your plan, start the program the way you always do.

- **What it changes:** nothing in the settings of Claude Code or Codex. The token is in `~/.keyshifter/fallback`, readable only by you.
- **Your plan's login:** `run` never reads it. Claude Code can send its own login to another address, for example when it is started from inside the Claude app. So `run` starts it with the KeyShifter token only, and refuses if Claude Code's settings name another key or address.
- **Where it works:** in the terminal, not in the Claude and Codex apps.
- **To stop:** `npx github:dombers777/keyshifter connect fallback --stop` deletes the token. You can also revoke the connection in the dashboard.

## See your Claude Code and Codex usage: `usage`

`usage` adds up what all your Claude Code and Codex accounts used on this computer, and shows it on the [Spending page](https://keyshifter.app/?utm_source=github&utm_medium=readme#/spending): tokens from today to lifetime, what they would cost at API prices, your models, your biggest day, and how much of each plan is used.

1. On the Spending page, open **Claude Code and Codex** and press **Connect this computer**.
2. Paste the line it gives you into your terminal:

   ```sh
   npx -y github:dombers777/keyshifter connect usage ks_…
   ```

On a Mac it then keeps the numbers up to date in the background, every 15 minutes. On Windows and Linux, run `npx github:dombers777/keyshifter usage` when you want to update.

- **Several accounts:** it looks in every `~/.claude*` and `~/.codex*` folder. Codex notes the account in each chat (older versions didn't; with one Codex account here, those chats count as its own), and the Claude app for Mac keeps its chats in a folder per account. Other Claude chats count for the account that is signed in when they are first read. If you keep an account in another folder, add it once: `npx github:dombers777/keyshifter usage --add ~/your/folder`.
- **What it reads:** the token counts in those tools' log files, as far back as they go, and from Claude Code's settings which account is signed in. An answer that appears in several files, because a chat was resumed or forked, is counted once.
- **What it sends:** tokens per day, account and model, answers per hour, chats per day, each limit's name, percentage and reset time, the plan's name, and a shortened account name like `do…@gmail.com`. Your chats, file names and project names stay on your computer.
- **How it gets the limits:** Codex writes them to its log. For Claude, it runs Claude Code's own `/usage` report, which doesn't use up your plan. It never reads the login of either tool.
- **What it stores:** the token, the totals and how far it has read, in `~/.keyshifter/usage.json`, readable only by you. This kind of token can only report usage. It can't open any of your keys.
- **To stop:** `npx github:dombers777/keyshifter usage --stop` removes the background job and the token. Revoking the connection in the dashboard also deletes the numbers there.
- **Limits of this:** both log formats are internal to those tools and can change with an update. Logs that were deleted before the first run can't be counted. Codex compresses chats you haven't used for a while, and reading those needs Node.js 22.15 or newer. The total can differ a little from the one on your Codex profile, which also counts your other devices.

## What happens to a request

Your code or agent sends its request to the pool's proxy URL, with the KeyShifter token where the API key would go. KeyShifter checks the token, adds the real key and forwards the request to the provider. Streaming responses work as usual.

```mermaid
sequenceDiagram
    participant App as Your code or agent
    participant KS as KeyShifter proxy
    participant P as Provider (OpenAI, Anthropic, ...)
    App->>KS: Request with ks_ token
    KS->>KS: Check token, pick key 1
    KS->>P: Same request with key 1
    P-->>KS: 429 rate limited
    KS->>KS: Rest key 1, move to key 2
    KS->>P: Same request with key 2
    P-->>KS: 200 OK
    KS-->>App: Response
```

KeyShifter moves to the next key when the provider says a key is rate limited (429), out of credit (402 or "insufficient quota") or invalid (401). It rests that key for a while and retries the same request with the next one. You can also give each key a daily request limit or a monthly token limit. Every shift is logged on the Activity page with the reason.

## Security overview

- **Encrypted on your device.** Your API keys are encrypted in your browser, with a key derived from your master password, before they are uploaded. The server stores only ciphertext.
- **Face ID, Touch ID or Windows Hello.** Unlock with a passkey on your phone or computer. Its secure hardware unwraps your vault key, so the master password is only the fallback.
- **Your master password stays with you.** It is never sent to the server, and nobody can reset it for you, KeyShifter included. You get a recovery key when you sign up.
- **Agents get revocable tokens.** Over MCP, an agent can list your pools, create a project token, read usage, ask you for a missing key and ask for a Cloudflare secret sync that you approve. None of these tools return a raw key. A `reveal_active_key` tool exists for programs that cannot use a proxy, and it is off unless you switch it on for a connection.
- **What the proxy sees.** While it forwards a request, the server holds that key in memory, as any API proxy must. Plaintext keys are never written to disk.
- **Limits for each connection.** Only reading, a monthly budget, a list of addresses, one network, an end date, or "ask me first": then a request that would change something waits until you allow it in the dashboard.
- **One place to revoke.** Revoke a connection or project token on the Connections page and it stops working immediately. Your provider keys and your other projects are unaffected.

More detail: [How KeyShifter protects your API keys](https://keyshifter.app/security/?utm_source=github&utm_medium=readme).

What this CLI does with your token:

- It sends the token only to `https://keyshifter.app`, and refuses redirects.
- It writes the token only into the agent configs you pick during setup (and their backups, which are copies of those files). `run` passes it to the program you start, as environment variables. `usage` saves its own token, which can't open any keys, in `~/.keyshifter/usage.json`. `connect fallback` saves its own token in `~/.keyshifter/fallback`.
- It never prints the full token. It shows the short form `ks_123456…`, like the dashboard does.
- It has no telemetry and makes no other network calls. `usage` sends only the totals described above.

## MCP server

KeyShifter is a hosted, remote MCP server. There is nothing to install or run locally.

- **URL:** `https://keyshifter.app/mcp`
- **Transport:** Streamable HTTP
- **Auth:** `Authorization: Bearer ks_…`, a token you create under Connections in the dashboard. You can revoke it at any time.
- **Listed in:** the [official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=app.keyshifter) as `app.keyshifter/keyshifter`, and on [Glama](https://glama.ai/mcp/connectors/app.keyshifter/keyshifter).

To add it to any MCP client by hand:

```json
{
  "mcpServers": {
    "keyshifter": {
      "type": "http",
      "url": "https://keyshifter.app/mcp",
      "headers": { "Authorization": "Bearer ks_YOUR_TOKEN" }
    }
  }
}
```

| Tool | What it does |
| --- | --- |
| `list_key_pools` | Lists the key pools the connection can use: provider, proxy URL, the active key and the health of each backup key. No secret values. |
| `setup_project_env` | Creates a revocable project token for one pool and returns the `.env` lines and an SDK snippet. |
| `get_usage` | Today's usage per key and recent failovers (rate limits, exhausted keys) for one pool or all pools. |
| `request_key` | Asks you for a key that is missing. You add it in the dashboard, and the connection can use it without seeing it. |
| `list_sync_targets` | Lists the Cloudflare Workers a pool is synced into, and the secret names it writes. |
| `get_sync_status` | Shows whether each Worker secret is set and in sync, and the last push. |
| `request_secret_sync` | Asks you to approve pushing a pool into a Worker's secrets. Nothing is pushed until you click Approve in the dashboard. |
| `reveal_active_key` | Returns the raw active key, for tools that cannot use the proxy. Off unless you switch it on for a connection. |

## Supported agents and providers

**Agents set up by this CLI:** Claude Code, Cursor, Codex.

**Other MCP clients:** any client that can connect to a remote MCP server over HTTP with an `Authorization` header can use the same server, `https://keyshifter.app/mcp`, with your token.

**AI providers:** OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Mistral, xAI, DeepSeek, Together AI, Perplexity, Cohere, Fireworks AI, Cerebras, Kimi, Hugging Face, ElevenLabs, Deepgram, AssemblyAI, Stability AI and Replicate.

**Other services:** Tavily, Firecrawl, Exa, Brave Search, GitHub, Stripe, Resend and Notion, plus any other HTTP API you add yourself in the dashboard.

## FAQ

### Does the agent ever see my API key?

No. It works with KeyShifter tokens only, unless you switch on `reveal_active_key` for that connection.

### What if a token leaks?

Revoke it on the Connections page. It stops working immediately. Your provider key stays valid, so you don't have to rotate it or touch your other projects.

### Can Claude Code itself run on my Anthropic keys, with failover?

Yes, from the terminal:

```sh
npx github:dombers777/keyshifter run --pool anthropic -- claude
```

When one Anthropic key hits a limit, Claude Code keeps going on the next. Don't set `ANTHROPIC_BASE_URL` to KeyShifter in your shell profile or Claude Code's settings instead: the Claude app uses the address from there but not the token, so it could send your plan's login to it.

### Can Codex run on my OpenAI keys?

Yes: `npx github:dombers777/keyshifter run --pool openai -- codex` for one run. To use them always, add this to `~/.codex/config.toml` and set `KEYSHIFTER_TOKEN` to your token:

```toml
model_provider = "keyshifter"

[model_providers.keyshifter]
name = "KeyShifter"
base_url = "https://keyshifter.app/p/openai/v1"
env_key = "KEYSHIFTER_TOKEN"
wire_api = "responses"
```

### Do I have to change my code?

Usually not. Most SDKs read a base URL from the environment, such as `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`. Set it to the pool's proxy URL and use the token as the API key.

### What happens when every key in a pool is resting?

KeyShifter answers with a 429 and a `retry-after` header that says when the first key is available again. If every key it tried failed, you get the provider's last error, so your SDK's error handling still works.

### How do I see which key served a request?

Each response served by one of your keys has an `x-keyshifter-key` header with the key's position in the pool, and `x-keyshifter-attempts` with how many keys were tried. The Activity page shows every shift between keys.

### Does it help with API key rotation?

Yes. Projects and agents hold KeyShifter tokens, not provider keys. When you rotate a key at the provider, update it once in KeyShifter and every project uses the new key.

### Can I use more than one key from the same provider?

Yes, that is what pools are for. Backup keys are there for reliability. Follow each provider's terms on how many accounts and keys you may use.

### Can I set the CLI to a different server?

No. The CLI only talks to `https://keyshifter.app`, so your token cannot be sent anywhere else by accident.

## Links

- [KeyShifter](https://keyshifter.app/?utm_source=github&utm_medium=readme)
- [How it works](https://keyshifter.app/how-it-works/?utm_source=github&utm_medium=readme)
- [KeyShifter for Claude Code, Codex and Cursor](https://keyshifter.app/ai-coding-agents/?utm_source=github&utm_medium=readme)
- [Security](https://keyshifter.app/security/?utm_source=github&utm_medium=readme)
- [Report a vulnerability](SECURITY.md)

## License

[Apache License 2.0](LICENSE). This CLI is open source. The hosted KeyShifter service at keyshifter.app is not part of this repository, and the KeyShifter name and logo are not covered by the license.
