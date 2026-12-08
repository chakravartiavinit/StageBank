#!/usr/bin/env node
import { startServer } from './server.js';

const [command = 'up'] = process.argv.slice(2);
if (command !== 'up') {
  console.error('Usage: stagebank up\n\nEnvironment: PORT (default 4810), HOST (default 127.0.0.1), STAGEBANK_DATA (default ./.stagebank)');
  process.exit(1);
}

const app = await startServer();
console.log(`Stagebank is running

  Dashboard  ${app.url}
  MCP        ${app.url}/mcp

Connect Claude Code:
  claude mcp add --transport http stagebank ${app.url}/mcp`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await app.close();
    process.exit(0);
  });
}
