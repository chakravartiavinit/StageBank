# Contributing to Stagebank

Thank you for helping. Stagebank is useful only when its data is correct, so most of this guide is about accuracy.

## Ways to help

| Contribution | Where | Good first issue? |
|---|---|---|
| More data for a country (bank codes, cities, names) | `packs/<country>/` | Yes |
| A new country (names, addresses, phone and ID rules) | `packs/<country>/`, its schema in `src/packs.ts` and generator code | Ask first |
| A bank rail (IBAN, sort code, CLABE, PIX...) | `packs/<country>/` plus a checksum in `src/` if the rail has one | Yes |
| A fix to a wrong rule | the pack file that holds it | Yes |
| A partner webhook pack | `packs/partners/` (phase 2) | Ask first |
| A new MCP tool | `src/tools/` | Open an issue first |
| Docs and examples | `docs/`, `examples/` | Yes |

## Rules for data

1. **Every rule has a source.** Each rule in a pack has `source`, `url` and `checked` (the date you checked it). Use the official source when one exists (a central bank, a tax authority, a numbering plan).
2. **Real identifiers must be real.** Bank codes (IFSC, ABA routing numbers) in a pack must be real and public. Check each one. If you cannot check it, leave it out.
3. **Personal data is always synthetic.** Never add a real person's name, ID number, account number, phone number or address.
4. **Invalid cases break one rule.** Each invalid case names the one rule it breaks and gives a `reason` a developer can read.
5. **Tests.** Every valid generated value passes `validate`, and every invalid one fails on the rule it names. The pack tests check this for you.

## Development

Requirements: Node.js 22.18 or later. Docker is optional.

```bash
npm install
npm run dev        # server with reload, http://localhost:4810, data in ~/.stagebank
npm run typecheck
npm test
```

Node runs the TypeScript sources directly, so there is no build step during development. Use only erasable TypeScript syntax: no `enum`, no `namespace`, no constructor parameter properties. Import relative files with their `.ts` extension.

### Add a tool

1. Create or extend a file in `src/tools/` with `defineTool({ name, title, description, input, run })`.
2. Add the group to `src/tools/index.ts`.
3. Write the `description` for an AI agent: what the tool returns and when to use it.
4. Throw `ToolError` for a caller mistake. The message goes back to the agent as-is.
5. If the input or output holds a secret, add `redact` or `redactOutput` so the secret never reaches the database or the dashboard.

The server serves every tool over MCP and at `POST /api/tools/<name>`, records each call and shows it on the dashboard. You do not need to add routes.

## Pull requests

- One concern per pull request.
- Follow the [commit rules](AGENTS.md#commits): Conventional Commits, one task per commit, no AI co-authors. They apply to people and agents.
- Say where each new rule comes from in the pull request description.
- CI must pass: type check, tests, build and the Docker health check.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). Be kind.
