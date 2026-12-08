#!/usr/bin/env node
import { startServer, version } from './server.ts';
import { serveStdio } from './stdio.ts';

const USAGE = `Stagebank ${version}: LocalStack for stablecoin neobanks

Usage:
  stagebank up      Start the server: dashboard, REST API and MCP over HTTP at /mcp
  stagebank mcp     Serve MCP over stdio, for clients without HTTP support.
                    Uses the running server, or starts one in the same process.

Environment:
  PORT                     Port (default 4810)
  HOST                     Interface (default 127.0.0.1)
  STAGEBANK_DATA           Data folder (default ./.stagebank)
  STAGEBANK_ALLOWED_HOSTS  Extra Host headers to accept, comma-separated
  STAGEBANK_URL            Server for "stagebank mcp" (default http://127.0.0.1:$PORT)`;

const [command = 'up'] = process.argv.slice(2);

if (command === 'mcp') {
  await serveStdio();
} else if (command === 'up') {
  const app = await startServer();
  console.log(`Stagebank is running

  Dashboard  ${app.url}
  MCP        ${app.url}/mcp

Connect Claude Code:
  claude mcp add --transport http stagebank ${app.url}/mcp`);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, async () => {
      await app.close();
      process.exit(0);
    });
  }
} else {
  console.error(USAGE);
  process.exit(command === 'help' || command === '--help' ? 0 : 1);
}
