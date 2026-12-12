import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer } from '../src/server.ts';

test('a run files its steps, executes HTTP calls and masks secret headers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-test-'));
  const app = await startServer({ port: 0, dataDir: dir });
  // The "app under test": answers 201 with an id and keeps the auth header it got.
  let gotAuth: string | undefined;
  const target = createServer((req, res) => {
    gotAuth = req.headers.authorization;
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'cus_1' }));
  });
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  const targetUrl = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
  const client = new Client({ name: 'runs-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await app.close();
    target.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const [content] = res.content as { text: string }[];
    return { isError: res.isError, data: res.isError ? content.text : JSON.parse(content.text) };
  };

  assert.match((await call('finish_run', { status: 'passed' })).data, /No open run/);
  await call('name_session', { name: 'INR pay-in' });
  const run = (await call('start_run', { flow: 'payin-inr-usdc', scenario: 'happy' })).data;
  assert.equal(run.status, 'running');

  await call('persona', { country: 'IN', seed: 1 });
  const step = (
    await call('record_step', {
      name: 'create customer',
      request: { method: 'POST', url: `${targetUrl}/customers`, headers: { authorization: 'Bearer sk_test_secret' }, body: { a: 1 } },
      expect_status: 200,
    })
  ).data;
  assert.equal(step.response.status, 201);
  assert.equal(step.response.body.id, 'cus_1');
  assert.equal(gotAuth, 'Bearer sk_test_secret', 'the real header is sent');
  assert.equal(step.request.headers.authorization, 'Bearer sk_test_secret', 'the agent gets the real header back, to reuse it');
  assert.equal(step.ok, false);
  assert.match(step.reason, /Expected status 200, got 201/);

  // A call the agent made itself: the response carries a session cookie, the URL a token.
  await call('record_step', {
    name: 'login',
    request: { method: 'POST', url: `${targetUrl}/login?api_key=sk_url_secret&page=2` },
    response: { status: 200, headers: { 'set-cookie': 'sid=cookie_secret', 'x-request-id': 'req_1', 'idempotency-key': 'idem_1' }, body: { ok: true } },
  });

  const done = (await call('finish_run', { status: 'failed', summary: 'Customer API returns 201, docs say 200.' })).data;
  assert.equal(done.status, 'failed');
  assert.ok(done.finished_at);

  const sessionId = (await (await fetch(`${app.url}/api/sessions`)).json() as any)[0].id;
  const detail: any = await (await fetch(`${app.url}/api/sessions/${sessionId}`)).json();
  assert.equal(detail.session.name, 'INR pay-in');
  assert.equal(detail.runs.length, 1);
  const inRun = detail.events.filter((e: { run_id: number }) => e.run_id === run.run_id).map((e: { name: string }) => e.name);
  assert.deepEqual(inRun.sort(), ['finish_run', 'persona', 'record_step', 'record_step', 'start_run']);
  const stepEvent = detail.events.find((e: { name: string; output: string }) => e.name === 'record_step' && e.output.includes('create customer'));
  assert.equal(stepEvent.ok, 0, 'a failed step is a failed event');
  const stored = JSON.stringify(detail);
  for (const secret of ['sk_test_secret', 'sk_url_secret', 'cookie_secret']) assert.ok(!stored.includes(secret), `${secret} never reaches the database`);
  assert.ok(stored.includes('req_1') && stored.includes('idem_1') && stored.includes('page=2'), 'harmless headers and parameters are kept');
  assert.equal(detail.entities[0].run_id, run.run_id);

  // The dashboard lists runs and generated data across sessions, and opens one run on its own.
  const sessions: any = await (await fetch(`${app.url}/api/sessions`)).json();
  assert.deepEqual([sessions[0].passed, sessions[0].failed], [0, 1]);
  const runs: any = await (await fetch(`${app.url}/api/runs`)).json();
  assert.equal(runs[0].id, run.run_id);
  assert.equal(runs[0].session_name, 'INR pay-in');
  const one: any = await (await fetch(`${app.url}/api/runs/${run.run_id}`)).json();
  assert.equal(one.run.status, 'failed');
  assert.equal(one.session.id, sessionId);
  assert.deepEqual(one.events.map((e: { name: string }) => e.name).sort(), inRun.sort());
  assert.equal(one.entities[0].kind, 'persona');
  assert.equal((await fetch(`${app.url}/api/runs/999`)).status, 404);
  const entities: any = await (await fetch(`${app.url}/api/entities?limit=1`)).json();
  assert.equal(entities.length, 1);
  assert.equal(entities[0].run_id, run.run_id);
});

test('requests from other web origins are refused', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-test-'));
  const app = await startServer({ port: 0, dataDir: dir });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (origin: string, type = 'application/json') =>
    fetch(`${app.url}/api/tools/persona`, { method: 'POST', headers: { origin, 'content-type': type }, body: '{"country":"IN"}' });
  assert.equal((await post('https://evil.example')).status, 403);
  assert.equal((await post('http://localhost')).status, 403, 'a page on another localhost port is another origin');
  assert.equal((await post(app.url)).status, 200);
  assert.equal((await post(app.url, 'text/plain')).status, 415, 'tool calls need JSON, which forces a CORS preflight');
});
