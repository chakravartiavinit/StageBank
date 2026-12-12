import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openDb } from '../src/db.ts';
import { loadFlow } from '../src/flowfile.ts';
import { createInvoker, toolsByName } from '../src/invoke.ts';
import { runFlow } from '../src/runner.ts';
import { startServer } from '../src/server.ts';

test('an agent run saved with save_flow runs again in CI and passes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-save-'));
  const app = await startServer({ port: 0, dataDir: join(dir, 'data') });
  // App under test: needs the bearer token, creates customers and reads them back.
  const customers = new Map<string, unknown>();
  const target = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization !== 'Bearer sk_test_1') return res.writeHead(401).end('{}');
      if (req.method === 'POST') {
        const id = `cus_${1000 + customers.size}`;
        customers.set(id, JSON.parse(body));
        return res.writeHead(201).end(JSON.stringify({ id }));
      }
      const c = customers.get(req.url!.split('/').pop()!);
      res.writeHead(c ? 200 : 404).end(JSON.stringify(c ?? {}));
    });
  });
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
  const client = new Client({ name: 'save-flow-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await app.close();
    target.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0].text;
    return res.isError ? { error: text } : JSON.parse(text);
  };
  const headers = { authorization: 'Bearer sk_test_1' };

  assert.match((await call('save_flow', { name: 'onboarding', dir })).error, /No run in this session/);
  await call('start_run', { flow: 'onboarding', scenario: 'happy' });
  const who = await call('persona', { country: 'US' });
  const created = await call('record_step', { name: 'create customer', request: { method: 'POST', url: `${base}/customers`, headers, body: { name: who.name.full, ssn: who.ids.ssn } }, expect_status: 201 });
  await call('record_step', { name: 'read customer', request: { url: `${base}/customers/${created.response.body.id}`, headers }, expect_status: 200 });
  await call('finish_run', { status: 'passed' });

  const saved = await call('save_flow', {
    name: 'onboarding',
    dir,
    scenarios: { happy: {}, no_token: { steps: { create_customer: { args: { request: { headers: { authorization: 'nope' } }, expect_status: 401 } }, read_customer: { skip: true } } } },
  });
  assert.equal(saved.path, join(dir, '.stagebank', 'flows', 'onboarding.yaml'));
  assert.deepEqual(saved.steps, ['persona', 'create_customer', 'read_customer']);
  assert.deepEqual(saved.env, ['AUTHORIZATION']);
  const yaml = readFileSync(saved.path, 'utf8');
  assert.ok(!yaml.includes('sk_test_1'), 'the token is not written to the file');
  assert.match(yaml, /\$\{create_customer\.response\.body\.id\}/);
  assert.match(yaml, /\$\{persona\.name\.full\}/);
  assert.match((await call('save_flow', { name: 'onboarding', dir })).error, /already exists/);
  assert.match((await call('save_flow', { name: 'x', dir: 'relative/path' })).error, /absolute path/);
  assert.match((await call('save_flow', { name: 'x', dir, steps: [{ id: 'a', tool: 'nope' }] })).error, /unknown tool nope/);
  assert.ok(!existsSync(join(dir, '.stagebank', 'flows', 'x.yaml')), 'an invalid flow is not written');

  // CI: a fresh database, the token from the environment.
  const ciDir = join(dir, 'ci');
  const db = openDb(ciDir);
  t.after(() => db.close());
  const results = await runFlow(loadFlow(saved.path, toolsByName), { db, invoke: createInvoker({ db, dataDir: ciDir, record: db.record }), env: { AUTHORIZATION: 'Bearer sk_test_1' } });
  assert.deepEqual(results.map((r) => [r.scenario, r.ok, r.failure?.reason]), [['happy', true, undefined], ['no_token', true, undefined]]);
});

test('save_flow refuses symlinks on the way to the file and lists env names of given steps', async (t) => {
  const { symlinkSync, writeFileSync: write, mkdirSync: mkdir, readFileSync: read } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-save-link-'));
  const app = await startServer({ port: 0, dataDir: join(dir, 'data') });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const save = async (body: Record<string, unknown>) => {
    const res = await fetch(`${app.url}/api/tools/save_flow`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const steps = [{ id: 'ping', tool: 'record_step', args: { name: 'ping', request: { url: '${env.APP_URL}/ok', headers: { authorization: '${env.TOKEN}' } } } }];

  const ok = await save({ name: 'ping', dir, steps });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.env, ['APP_URL', 'TOKEN']);

  const victim = join(dir, 'victim.txt');
  write(victim, 'keep me');
  symlinkSync(victim, join(dir, '.stagebank', 'flows', 'linked.yaml'));
  const linked = await save({ name: 'linked', dir, steps, overwrite: true });
  assert.equal(linked.status, 400);
  assert.match(linked.body.error, /symbolic link/);
  assert.equal(read(victim, 'utf8'), 'keep me');

  const other = join(dir, 'other');
  mkdir(join(other));
  symlinkSync(join(dir, 'data'), join(other, '.stagebank'));
  assert.match((await save({ name: 'ping', dir: other, steps })).body.error, /symbolic link/);
});
