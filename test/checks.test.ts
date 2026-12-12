import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer } from '../src/server.ts';

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

// Starts Stagebank and a local "app under test" that runs `handler`; returns a tool caller and the stored events.
async function setup(t: TestContext, handler: Handler = (_req, res) => json(res, 200, {})) {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-test-'));
  const app = await startServer({ port: 0, dataDir: dir });
  const target = createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  const targetUrl = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
  const client = new Client({ name: 'checks-test', version: '0.0.0' });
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
  // Everything Stagebank stored for the session: events and the JSON text of all of it.
  const stored = async () => {
    const sessionId = ((await (await fetch(`${app.url}/api/sessions`)).json()) as { id: string }[])[0].id;
    const detail: any = await (await fetch(`${app.url}/api/sessions/${sessionId}`)).json();
    return { events: detail.events as { name: string; ok: number }[], text: JSON.stringify(detail) };
  };
  return { call, targetUrl, stored };
}

// A wallet with 10 USDC. The balance check and the debit are apart (the await), so two withdrawals can both pass the check.
function withdrawals(): Handler {
  let balance = 10;
  const done = new Map<string, unknown>();
  return async (req, res) => {
    const key = req.headers['idempotency-key'] as string | undefined;
    if (req.url?.startsWith('/safe')) {
      // Idempotent: the first request with a key runs, later ones get 409 (or, on /replay, the stored answer).
      if (key && done.has(key)) return req.url === '/safe/replay' ? json(res, 200, done.get(key)) : json(res, 409, { error: 'duplicate' });
      const out = { withdrawn: 8 };
      if (key) done.set(key, out);
      return json(res, 200, out);
    }
    if (balance < 8) return json(res, 422, { error: 'insufficient funds' });
    await sleep(30);
    balance -= 8;
    json(res, 200, { balance });
  };
}

test('race flags a withdrawal endpoint that lets two copies through, and passes an idempotent one', async (t) => {
  const { call, targetUrl, stored } = await setup(t, withdrawals());
  const buggy = (await call('race', { name: 'two withdrawals', request: { method: 'POST', url: `${targetUrl}/withdraw`, body: { amount: 8 } } })).data;
  assert.equal(buggy.ok, false);
  assert.equal(buggy.successes, 2);
  assert.deepEqual(buggy.statuses, [200, 200]);
  assert.match(buggy.reason, /2 of 2 copies succeeded/);
  assert.equal(buggy.responses.length, 2);
  assert.equal(typeof buggy.responses[0].duration_ms, 'number');

  const safe = (await call('race', { name: 'idempotent', copies: 5, request: { method: 'POST', url: `${targetUrl}/safe`, headers: { 'idempotency-key': 'k1' } } })).data;
  assert.equal(safe.ok, true);
  assert.equal(safe.successes, 1);
  assert.equal(safe.statuses.length, 5);
  assert.equal(safe.reason, undefined);

  assert.deepEqual((await stored()).events.filter((e) => e.name === 'race').map((e) => e.ok).sort(), [0, 1], 'a failed race is a failed event');
});

test('race fires every copy at the same moment', async (t) => {
  let open = 0;
  let peak = 0;
  const { call, targetUrl } = await setup(t, async (_req, res) => {
    peak = Math.max(peak, ++open);
    await sleep(100);
    open--;
    json(res, 200, {});
  });
  await call('race', { name: 'parallel', copies: 10, request: { url: targetUrl } });
  assert.equal(peak, 10, 'all ten were in flight together');
});

test('race all_same compares status and body of every copy', async (t) => {
  const { call, targetUrl } = await setup(t, withdrawals());
  const replay = (await call('race', { name: 'replay', copies: 3, expect: 'all_same', request: { method: 'POST', url: `${targetUrl}/safe/replay`, headers: { 'idempotency-key': 'k2' } } })).data;
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.statuses, [200, 200, 200]);
  // The first copy runs, the others are rejected: a one_success endpoint is not an all_same one.
  const differs = (await call('race', { name: 'not a replay', expect: 'all_same', request: { method: 'POST', url: `${targetUrl}/safe`, headers: { 'idempotency-key': 'k3' } } })).data;
  assert.equal(differs.ok, false);
  assert.match(differs.reason, /different responses/);
});

test('race rejects bad input and unreachable apps', async (t) => {
  const { call, targetUrl } = await setup(t);
  assert.equal((await call('race', { name: 'x', copies: 1, request: { url: targetUrl } })).isError, true);
  assert.equal((await call('race', { name: 'x', copies: 21, request: { url: targetUrl } })).isError, true);
  assert.match((await call('race', { name: 'x', request: { url: 'http://127.0.0.1:1/' } })).data, /Request to .* failed/);
});

test('race stores masked secrets, and the caller still gets the real request', async (t) => {
  const { call, targetUrl, stored } = await setup(t);
  const out = (await call('race', { name: 'secret', request: { url: `${targetUrl}/pay?api_key=sk_url_secret&page=2`, headers: { authorization: 'Bearer sk_test_secret', 'idempotency-key': 'idem_1' } } })).data;
  assert.equal(out.request.headers.authorization, 'Bearer sk_test_secret');
  const { text } = await stored();
  for (const secret of ['sk_test_secret', 'sk_url_secret']) assert.ok(!text.includes(secret), `${secret} never reaches the database`);
  assert.ok(text.includes('idem_1') && text.includes('page=2'), 'harmless headers and parameters are kept');
});
