# Security policy

## Report a vulnerability

Do not open a public issue for a security problem. Use GitHub's private reporting instead: open the **Security** tab of this repository and click **Report a vulnerability**.

Include the version, the steps to reproduce and the impact. You get a first answer within 7 days.

## Supported versions

Only the latest release gets security fixes while Stagebank is in `0.x`.

## Security model

Stagebank is a local development tool. It is safe by default only when you keep these defaults:

- It binds to `127.0.0.1`. Do not expose it to a network without authentication in front of it.
- It answers only requests whose `Host` header is `localhost` or `127.0.0.1` on its port (or in `STAGEBANK_ALLOWED_HOSTS`), refuses browser requests from other origins, and needs `content-type: application/json` for tool calls. This blocks DNS rebinding and cross-site requests from web pages.
- It refuses mainnet networks in its core, not only in the dashboard.
- Secrets (wallet keys, webhook secrets, RPC URLs with keys) come only from environment variables. They are never written to the database or shown on the dashboard. Recorded requests and responses mask secret headers, cookies and secret URL parameters.
- The data folder (`~/.stagebank` by default) is owner-only. It holds `keys.json` with the keys of wallets that `wallet_create` made.
- Use only test wallets that hold testnet funds. Never give Stagebank a key that controls real money.

In scope: anything that breaks one of these rules, such as a secret that reaches the database, a request from a web page that runs a tool, or a path to a mainnet transfer.
