# Security policy

## Reporting a vulnerability

Please report security problems privately. Do not open a public issue.

Email **support@keyshifter.app**. Use it for problems in this CLI and in the hosted service at keyshifter.app.

A useful report says:

- what is affected (this CLI, its version, or a part of keyshifter.app);
- the steps to reproduce it;
- what an attacker could do with it.

Never put a real KeyShifter token or API key in a report. If one of yours was exposed, revoke the token on the Connections page at https://keyshifter.app and rotate the API key at the provider.

Please give us a reasonable amount of time to fix the problem before you disclose it publicly.

## Scope

This repository holds only the command-line tool. It runs on your computer, talks only to `https://keyshifter.app`, and writes the agent configs you pick during `setup`. `scan` only reads files and makes no network calls. Reports about how it handles tokens, how it edits `~/.cursor/mcp.json` and `~/.codex/config.toml`, how it calls other programs, a way to make `run` send another login or key to KeyShifter, or a way to make `scan` print more of a key than its masked form are all welcome.
