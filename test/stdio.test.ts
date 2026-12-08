import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startServer } from '../src/server.ts';

const cli = new URL('../src/cli.ts', import.meta.url).pathname;

test('stagebank mcp forwards stdio calls to the running server', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-test-'));
  const app = await startServer({ port: 0, dataDir: dir });
  const client = new Client({ name: 'desktop-client', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env: { ...process.env, STAGEBANK_URL: app.url } as Record<string, string> })
  );
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === 'persona'));
  const res = await client.callTool({ name: 'persona', arguments: { country: 'IN', seed: 2, city: 'Delhi' } });
  const [content] = res.content as { text: string }[];
  assert.equal(JSON.parse(content.text).address.city, 'Delhi');

  const sessions = (await (await fetch(`${app.url}/api/sessions`)).json()) as { client: string }[];
  assert.equal(sessions[0].client, 'desktop-client (stdio)', 'the dashboard shows the real client');
});

test('stagebank mcp starts its own server when none is running', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-test-'));
  const client = new Client({ name: 'desktop-client', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // Port 0 picks a free port, and STAGEBANK_URL points at nothing, so the adapter starts a server.
  const env = { ...process.env, PORT: '0', STAGEBANK_URL: 'http://127.0.0.1:9', STAGEBANK_DATA: dir } as Record<string, string>;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env, stderr: 'pipe' }));
  const res = await client.callTool({ name: 'persona', arguments: { country: 'US', seed: 3 } });
  assert.equal(res.isError, undefined);
});

test('stagebank mcp reconnects when the server restarts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-test-'));
  let app = await startServer({ port: 0, dataDir: dir });
  const port = new URL(app.url).port;
  const client = new Client({ name: 'desktop-client', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const env = { ...process.env, STAGEBANK_URL: app.url } as Record<string, string>;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], env }));
  await client.callTool({ name: 'persona', arguments: { country: 'IN', seed: 1 } });

  await app.close();
  app = await startServer({ port: Number(port), dataDir: dir });
  const res = await client.callTool({ name: 'persona', arguments: { country: 'IN', seed: 1 } });
  assert.equal(res.isError, undefined, 'the call works against the new server, which no longer knows the old session');
});
