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
  const down = (await call('race', { name: 'x', request: { url: 'http://127.0.0.1:1/' } })).data;
  assert.deepEqual(down.statuses, [0, 0], 'copies that got no response are status 0');
  assert.match(down.responses[0].error, /Request to .* failed/);
});

test('race stores masked secrets, and the caller still gets the real request', async (t) => {
  const { call, targetUrl, stored } = await setup(t);
  const out = (await call('race', { name: 'secret', request: { url: `${targetUrl}/pay?api_key=sk_url_secret&page=2`, headers: { authorization: 'Bearer sk_test_secret', 'idempotency-key': 'idem_1' } } })).data;
  assert.equal(out.request.headers.authorization, 'Bearer sk_test_secret');
  const { text } = await stored();
  for (const secret of ['sk_test_secret', 'sk_url_secret']) assert.ok(!text.includes(secret), `${secret} never reaches the database`);
  assert.ok(text.includes('idem_1') && text.includes('page=2'), 'harmless headers and parameters are kept');
});

const check = (path: string, op: string, expected?: unknown) => ({ path, op, expected });
// Runs one check and returns whether it passed.
async function passes(call: Awaited<ReturnType<typeof setup>>['call'], value: unknown, ...c: [string, string, unknown?]) {
  const out = (await call('assert', { name: 'x', value, checks: [check(...c)] })).data;
  return out.ok as boolean;
}

test('assert compares decimal strings and numbers exactly', async (t) => {
  const { call } = await setup(t);
  const v = { a: '10.10', b: 10.1, c: '0.30', d: '12345678901234567890.123456789', e: '-0.05', zip: '02134' };
  assert.ok(await passes(call, v, 'a', 'eq', 10.1), 'string vs number');
  assert.ok(await passes(call, v, 'a', 'eq', '10.1'), 'two decimal strings');
  assert.ok(await passes(call, v, 'b', 'eq', '10.10'));
  assert.ok(await passes(call, v, 'c', 'eq', 0.3));
  assert.ok(await passes(call, { sum: 0.1 + 0.2 }, 'sum', 'ne', '0.3'), 'a float sum that drifted is not 0.3');
  assert.ok(await passes(call, v, 'd', 'gt', '12345678901234567890.123456788'), 'more digits than a float holds');
  assert.ok(!(await passes(call, v, 'd', 'eq', '12345678901234567890.12345679')));
  assert.ok(await passes(call, v, 'e', 'lt', 0));
  assert.ok(await passes(call, v, 'a', 'gte', '10.1') && await passes(call, v, 'a', 'lte', 10.1));
  assert.ok(!(await passes(call, v, 'a', 'gt', 10.1)) && !(await passes(call, v, 'a', 'lt', 10.1)));
  assert.ok(await passes(call, { n: 1e-7 }, 'n', 'eq', '0.0000001'));
  assert.ok(!(await passes(call, v, 'zip', 'eq', '2134')), 'a leading zero keeps a string a string');
  assert.ok(!(await passes(call, { s: 'abc' }, 's', 'gt', 1)), 'not a number: the check fails, it does not throw');
});

test('assert supports every op and array paths', async (t) => {
  const { call } = await setup(t);
  const v = { balance: { usdc: '2.5' }, items: [{ id: 'a1', tags: ['x', 'y'] }, { id: 'b2' }], name: 'Payout done', nothing: null };
  const cases: [string, string, unknown, boolean][] = [
    ['balance.usdc', 'eq', '2.50', true],
    ['balance.usdc', 'ne', '2.5', false],
    ['balance.usdc', 'ne', '3', true],
    ['items[0].id', 'eq', 'a1', true],
    ['items[1].id', 'eq', 'a1', false],
    ['items[0].tags[1]', 'eq', 'y', true],
    ['items[5]', 'missing', undefined, true],
    ['items[0].id', 'exists', undefined, true],
    ['nothing', 'exists', undefined, true],
    ['balance.eur', 'exists', undefined, false],
    ['balance.eur', 'missing', undefined, true],
    ['balance.eur', 'eq', 1, false],
    ['name', 'contains', 'done', true],
    ['name', 'contains', 'gone', false],
    ['items[0].tags', 'contains', 'y', true],
    ['items[0].tags', 'contains', 'z', false],
    ['name', 'matches', '^Payout \\w+$', true],
    ['name', 'matches', '^done', false],
    ['items', 'length', 2, true],
    ['items', 'length', 3, false],
    ['name', 'length', 11, true],
    ['', 'exists', undefined, true],
    ['', 'length', 3, false],
  ];
  for (const [path, op, expected, ok] of cases) assert.equal(await passes(call, v, path, op, expected), ok, `${path} ${op} ${expected}`);
  const whole = (await call('assert', { name: 'x', value: [1, 2, 3], checks: [check('', 'length', 3), check('[2]', 'eq', 3)] })).data;
  assert.ok(whole.ok, 'an empty path is the whole value; a path can start with an index');
});

test('assert reports every check and says which ones failed', async (t) => {
  const { call, stored } = await setup(t);
  const out = (await call('assert', { name: 'final state', value: { balance: '8', payouts: [1, 2] }, checks: [check('balance', 'eq', '2'), check('payouts', 'length', 1), check('balance', 'gt', 1), check('missing.path', 'eq', 1)] })).data;
  assert.equal(out.ok, false);
  assert.equal(out.step, 'final state');
  assert.deepEqual(out.results.map((r: { ok: boolean }) => r.ok), [false, false, true, false]);
  assert.deepEqual(out.results[0], { path: 'balance', op: 'eq', expected: '2', actual: '8', ok: false });
  assert.match(out.reason, /3 of 4 checks failed/);
  assert.match(out.reason, /balance eq "2" failed: actual "8"/);
  assert.match(out.reason, /missing\.path eq 1 failed: path not found/);
  assert.equal((await stored()).events[0].ok, 0, 'a failed assert is a failed event');
});

test('assert rejects a bad call', async (t) => {
  const { call, targetUrl } = await setup(t);
  assert.match((await call('assert', { name: 'x', checks: [check('a', 'exists')] })).data, /either `value` or `request`/);
  assert.match((await call('assert', { name: 'x', value: 1, request: { url: targetUrl }, checks: [check('', 'exists')] })).data, /either `value` or `request`/);
  assert.match((await call('assert', { name: 'x', value: {}, checks: [check('a', 'eq')] })).data, /needs `expected`/);
  assert.match((await call('assert', { name: 'x', value: {}, checks: [check('a', 'matches', '(')] })).data, /not a valid regular expression/);
  assert.match((await call('assert', { name: 'x', value: [1], checks: [check('', 'length', '1')] })).data, /length: `expected` must be an integer/);
  assert.match((await call('assert', { name: 'x', value: [1], checks: [check('', 'length', 1.5)] })).data, /must be an integer/);
  assert.equal((await call('assert', { name: 'x', value: {}, checks: [check('a', 'nope', 1)] })).isError, true);
  assert.equal((await call('assert', { name: 'x', value: {}, checks: [] })).isError, true);
});

test('assert fetches a request and checks status, headers and body, with secrets masked in the stored copy', async (t) => {
  const { call, targetUrl, stored } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req_9', 'set-cookie': 'sid=cookie_secret' });
    res.end(JSON.stringify({ balance: { usdc: '2.00' }, items: [{ id: 'p1' }] }));
  });
  const out = (
    await call('assert', {
      name: 'balance after payout',
      request: { url: `${targetUrl}/balance?api_key=sk_url_secret`, headers: { authorization: 'Bearer sk_test_secret' } },
      checks: [check('status', 'eq', 200), check('body.balance.usdc', 'eq', 2), check('body.items[0].id', 'eq', 'p1'), check('headers.x-request-id', 'eq', 'req_9')],
    })
  ).data;
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.request.headers.authorization, 'Bearer sk_test_secret', 'the caller gets the real request back');
  const { text } = await stored();
  for (const secret of ['sk_test_secret', 'sk_url_secret', 'cookie_secret']) assert.ok(!text.includes(secret), `${secret} never reaches the database`);
});

const clean = [
  { id: 'e1', account: 'external', amount: '-100.10', currency: 'USDC' },
  { id: 'e2', account: 'wallet:ana', amount: '100.10', currency: 'USDC' },
  { id: 'e3', account: 'wallet:ana', amount: '-30', currency: 'USDC' },
  { id: 'e4', account: 'payouts', amount: 30, currency: 'USDC' },
];
const rulesOf = (out: { violations: { rule: string }[] }) => out.violations.map((v) => v.rule);

test('ledger_check passes a clean ledger and returns exact totals', async (t) => {
  const { call } = await setup(t);
  const out = (await call('ledger_check', { entries: clean, allow_negative: ['external'], balances: [{ account: 'wallet:ana', currency: 'USDC', amount: '70.1' }] })).data;
  assert.deepEqual(out, { ok: true, violations: [], totals: { USDC: { external: '-100.1', 'wallet:ana': '70.1', payouts: '30' } } });
  // Amounts that floats get wrong: the sum is exactly zero.
  const sum = (await call('ledger_check', { entries: [{ account: 'a', amount: '0.1' }, { account: 'b', amount: 0.2 }, { account: 'c', amount: '-0.3' }], allow_negative: ['c'] })).data;
  assert.equal(sum.ok, true, JSON.stringify(sum));
  assert.deepEqual((await call('ledger_check', { entries: [] })).data, { ok: true, violations: [], totals: {} });
});

test('ledger_check catches an unbalanced ledger, per currency', async (t) => {
  const { call } = await setup(t);
  const out = (
    await call('ledger_check', { allow_negative: ['external'], entries: [...clean, { account: 'wallet:ana', amount: '0.01', currency: 'USDC' }, { account: 'x', amount: '5', currency: 'INR' }, { account: 'y', amount: '-5', currency: 'INR' }] })
  ).data;
  assert.equal(out.ok, false);
  assert.deepEqual(rulesOf(out), ['balanced', 'no_negative']);
  assert.deepEqual(out.violations[0], { rule: 'balanced', currency: 'USDC', detail: 'Entries in USDC sum to 0.01, not 0.' });
  assert.equal(out.violations[1].account, 'y', 'INR is balanced; only y is below zero');
});

test('ledger_check catches a negative balance unless the account is allowed', async (t) => {
  const { call } = await setup(t);
  const out = (await call('ledger_check', { entries: clean })).data;
  assert.deepEqual(out.violations, [{ rule: 'no_negative', account: 'external', currency: 'USDC', detail: 'external ends at -100.1 USDC, below zero.' }]);
  assert.equal((await call('ledger_check', { entries: clean, allow_negative: ['external'] })).data.ok, true);
  assert.equal((await call('ledger_check', { entries: clean, rules: ['balanced'] })).data.ok, true, 'a rule that is not listed does not run');
});

test('ledger_check catches a reported balance that differs from its entries', async (t) => {
  const { call } = await setup(t);
  const out = (await call('ledger_check', { entries: clean, allow_negative: ['external'], balances: [{ account: 'wallet:ana', currency: 'USDC', amount: '100.10' }, { account: 'payouts', currency: 'USDC', amount: 30 }, { account: 'ghost', currency: 'USDC', amount: '1' }] })).data;
  assert.deepEqual(rulesOf(out), ['balances_match', 'balances_match']);
  assert.match(out.violations[0].detail, /wallet:ana reports 100\.1 USDC but its entries sum to 70\.1/);
  assert.equal(out.violations[1].account, 'ghost');
  assert.match((await call('ledger_check', { entries: clean, rules: ['balances_match'] })).data, /needs `balances`/);
});

test('ledger_check catches an entry id that is credited twice', async (t) => {
  const { call } = await setup(t);
  const out = (await call('ledger_check', { allow_negative: ['external'], entries: [...clean, { id: 'e2', account: 'wallet:ana', amount: '100.10', currency: 'USDC' }, { id: 'e1', account: 'external', amount: '-100.10', currency: 'USDC' }] })).data;
  assert.deepEqual(rulesOf(out), ['unique_ids', 'unique_ids'], 'the pair is balanced, so only the repeated ids show');
  assert.match(out.violations[0].detail, /"e1" appears 2 times/);
  const noIds = (await call('ledger_check', { entries: clean.map(({ id, ...e }) => e), allow_negative: ['external'] })).data;
  assert.equal(noIds.ok, true, 'without ids the rule does not apply');
});

test('ledger_check rejects an amount that is not a decimal number and an empty rules list', async (t) => {
  const { call } = await setup(t);
  assert.equal((await call('ledger_check', { entries: [], rules: [] })).isError, true);
  assert.match((await call('ledger_check', { entries: [{ account: 'a', amount: '1e3' }] })).data, /entries\[0\]\.amount is not a decimal number/);
});

test('assert paths do not reach inherited properties', async (t) => {
  const { call } = await setup(t);
  assert.ok(await passes(call, { a: {} }, 'a.constructor', 'missing'));
  assert.ok(await passes(call, { a: {} }, '__proto__', 'missing'));
});

test('ledger_check treats names like __proto__ and constructor as plain names', async (t) => {
  const { call } = await setup(t);
  const out = (
    await call('ledger_check', {
      entries: [
        { account: '__proto__', amount: '-5', currency: '__proto__' },
        { account: 'constructor', amount: '5', currency: '__proto__' },
        { account: 'toString', amount: '2', currency: 'constructor' },
        { account: 'hasOwnProperty', amount: '-2', currency: 'constructor' },
      ],
      allow_negative: ['__proto__', 'hasOwnProperty'],
      balances: [{ account: 'constructor', currency: '__proto__', amount: '5' }, { account: 'toString', currency: 'constructor', amount: '3' }],
    })
  ).data;
  assert.deepEqual(rulesOf(out), ['balances_match']);
  assert.equal(out.violations[0].account, 'toString');
  assert.equal(Object.hasOwn(out.totals, '__proto__'), true);
  assert.deepEqual(Object.entries(out.totals.constructor), [['toString', '2'], ['hasOwnProperty', '-2']]);
  assert.equal(Object.hasOwn(out.totals.__proto__, 'constructor'), true);
  assert.equal(({} as Record<string, unknown>).constructor, Object, 'Object.prototype is untouched');
  assert.deepEqual(Object.keys(Object.prototype), []);
  assert.equal(Object.hasOwn(Object.prototype, 'constructor'), true);
});

test('assert stores no secret response header, in results or in the reason', async (t) => {
  const { call, targetUrl, stored } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=cookie_secret', 'x-api-key': 'key_secret', 'x-request-id': 'req_9' });
    res.end('{}');
  });
  const out = (
    await call('assert', {
      name: 'headers',
      request: { url: `${targetUrl}/me` },
      checks: [
        check('', 'exists'),
        check('headers.set-cookie', 'exists'),
        check('headers', 'missing'),
        check('headers.x-api-key', 'eq', 'wrong_key_secret'),
        check('headers.set-cookie', 'eq', 'sid=guess_secret'),
        check('headers.x-request-id', 'eq', 'req_0'),
      ],
    })
  ).data;
  assert.equal(out.ok, false);
  assert.equal(out.results[1].actual, 'sid=cookie_secret', 'the caller gets the real value');
  assert.match(out.reason, /key_secret/, 'and the real reason');
  const { text, events } = await stored();
  for (const secret of ['cookie_secret', 'key_secret', 'guess_secret']) assert.ok(!text.includes(secret), `${secret} never reaches the database`);
  assert.ok(text.includes('req_9') && text.includes('req_0'), 'harmless headers stay');
  assert.equal(events[0].ok, 0);
});

test('assert stops a catastrophic regex and fails that check', async (t) => {
  const { call } = await setup(t);
  const started = performance.now();
  const out = (await call('assert', { name: 'redos', value: { s: 'a'.repeat(40) + '!', n: 'ok' }, checks: [check('s', 'matches', '^(a+)+$'), check('n', 'matches', '^ok$')] })).data;
  assert.ok(performance.now() - started < 5000, 'the server did not hang');
  assert.equal(out.ok, false);
  assert.deepEqual(out.results.map((r: { ok: boolean }) => r.ok), [false, true], 'the other checks still run');
  assert.match(out.results[0].error, /took longer than 100 ms/);
  assert.match(out.reason, /s matches .* failed: regular expression took longer than 100 ms/);
  assert.match((await call('assert', { name: 'x', value: {}, checks: [check('a', 'matches', 'a'.repeat(501))] })).data, /longer than 500 characters/);
  assert.ok(await passes(call, { s: 'a'.repeat(500) }, 's', 'matches', 'a'.repeat(500)), 'a pattern of exactly 500 characters is fine');
});

test('assert keeps big numbers in a fetched body exact', async (t) => {
  const { call, targetUrl } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"wei": 1000000000000000001, "price": 12345678901.123456789, "small": 10.10, "count": 3}');
  });
  const request = { url: `${targetUrl}/balance` };
  const run = async (...c: [string, string, unknown]) => (await call('assert', { name: 'x', request, checks: [check(...c)] })).data;
  assert.equal((await run('body.wei', 'eq', '1000000000000000000')).ok, false, 'one wei off is not equal');
  assert.equal((await run('body.wei', 'eq', '1000000000000000001')).ok, true);
  assert.equal((await run('body.wei', 'gt', '1000000000000000000')).ok, true);
  assert.equal((await run('body.price', 'eq', '12345678901.123456789')).ok, true);
  assert.equal((await run('body.small', 'eq', '10.1')).ok, true);
  assert.equal((await run('body.count', 'eq', 3)).ok, true);
  const out = await run('body.wei', 'eq', 1);
  assert.equal(out.results[0].actual, '1000000000000000001');
});

test('race counts a copy that got no response as status 0 and judges by the others', async (t) => {
  let n = 0;
  const { call, targetUrl } = await setup(t, (req, res) => {
    if (n++ === 0) req.socket.destroy();
    else json(res, 200, { ok: true });
  });
  const out = (await call('race', { name: 'one dropped', request: { url: targetUrl } })).data;
  assert.deepEqual([...out.statuses].sort(), [0, 200]);
  assert.equal(out.successes, 1);
  assert.equal(out.ok, true);
  const dropped = out.responses.find((r: { status: number }) => r.status === 0);
  assert.match(dropped.error, /Request to .* failed/);
  assert.equal(dropped.body, undefined);
  assert.equal(out.responses.find((r: { status: number }) => r.status === 200).body.ok, true);
  // all_same compares only the copies that answered; a second answer that differs still fails it.
  n = 0;
  const same = (await call('race', { name: 'replay', expect: 'all_same', copies: 3, request: { url: targetUrl } })).data;
  assert.deepEqual([...same.statuses].sort(), [0, 200, 200]);
  assert.equal(same.ok, true);
});

test('race one_success fails when no copy succeeded', async (t) => {
  const { call, targetUrl } = await setup(t, (_req, res) => json(res, 422, { error: 'insufficient funds' }));
  const out = (await call('race', { name: 'all rejected', request: { url: targetUrl } })).data;
  assert.equal(out.ok, false);
  assert.equal(out.successes, 0);
  assert.equal(out.reason, 'No copy succeeded (statuses 422, 422), so the race proved nothing. Check the request first: auth, signature or body.');
  const down = (await call('race', { name: 'down', request: { url: 'http://127.0.0.1:1/' } })).data;
  assert.equal(down.ok, false, 'no response at all proves nothing either');
  assert.equal((await call('race', { name: 'rejected, same', expect: 'all_same', request: { url: targetUrl } })).data.ok, true, 'all_same only wants equal answers');
});
