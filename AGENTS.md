# Agent instructions

Read `CONTRIBUTING.md` for setup, the data rules and how to add a tool.

## Commits

- Write every commit message as a [Conventional Commit](https://www.conventionalcommits.org/): `type(scope): summary`, for example `fix(chain): keep the Solana signature on RPC errors`. Use one type per commit (`feat`, `fix`, `docs`, `test`, `refactor`, `build`, `ci` or `chore`).
- Put one task in each commit. When a change does two things, make two commits. Each commit must pass `npm run typecheck` and `npm test`.
- Never add an AI model as a co-author. Do not add `Co-authored-by` trailers for AI tools (Claude, Copilot, GPT, Gemini or others), and do not add "Generated with" lines to commits or pull requests.
