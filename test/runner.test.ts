import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { parseFlow } from '../src/flowfile.ts';
import { createInvoker, toolsByName } from '../src/invoke.ts';
import { runFlow } from '../src/runner.ts';

/** A tiny app under test: POST /customers stores the body, GET /customers/:id returns it. */
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-runner-'));
  const db = openDb(dir);
  const invoke = createInvoker({ db, dataDir: dir, record: db.record });
  const customers = new Map<string, unknown>();
  const app = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/customers') {
        const id = `cus_${customers.size + 1}`;
        customers.set(id, { id, ...JSON.parse(body) });
        res.writeHead(201).end(JSON.stringify({ id }));
      } else {
        const c = customers.get(req.url!.split('/').pop()!);
        res.writeHead(c ? 200 : 404).end(JSON.stringify(c ?? { error: 'not found' }));
      }
    });
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  t.after(() => {
    app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, invoke, base: `http://127.0.0.1:${(app.address() as { port: number }).port}` };
}

const FLOW = `
flow: onboarding
seed: 42
vars: { base: http://placeholder }
steps:
  - id: customer
    tool: persona
    args: { country: IN }
  - id: create
    tool: record_step
    args:
      name: create customer
      request: { method: POST, url: '\${vars.base}/customers', body: { full_name: '\${customer.name.full}' } }
      expect_status: 201
  - id: read_back
    tool: record_step
    args:
      name: read customer
      request: { url: '\${vars.base}/customers/\${create.response.body.id}' }
      expect_status: 200
scenarios:
  happy: {}
  must_reject:
    description: A correct app refuses this customer.
    steps: { create: { args: { expect_status: 422 } } }
  no_read: { steps: { read_back: { skip: true } } }
`;

const load = (base: string) => parseFlow(FLOW.replace('http://placeholder', base), 'onboarding.yaml', toolsByName);

test('each scenario becomes a recorded run; a failing step stops its scenario with the reason', async (t) => {
  const { db, invoke, base } = await setup(t);
  const results = await runFlow(load(base), { db, invoke });
  assert.deepEqual(results.map((r) => [r.scenario, r.ok]), [['happy', true], ['must_reject', false], ['no_read', true]]);
  const [happy, reject, noRead] = results;
  assert.deepEqual(happy.steps.map((s) => s.id), ['customer', 'create', 'read_back']);
  assert.deepEqual(reject.failure, { step: 'create', reason: 'Expected status 422, got 201' });
  assert.deepEqual(reject.steps.map((s) => s.id), ['customer', 'create'], 'steps after the failure do not run');
  assert.deepEqual(noRead.steps.map((s) => s.id), ['customer', 'create'], 'skipped steps do not run');

  const runs = results.map((r) => db.run(r.run_id)!);
  assert.deepEqual(runs.map((r) => [r.flow, r.scenario, r.status]), [['onboarding', 'happy', 'passed'], ['onboarding', 'must_reject', 'failed'], ['onboarding', 'no_read', 'passed']]);
  assert.match(runs[1].summary!, /Failed at step create: Expected status 422, got 201/);
  const session = runs[0].session_id!;
  assert.equal((db.session(session) as { name: string }).name, 'stagebank run: onboarding');
  const events = db.events({ runId: happy.run_id }).reverse();
  assert.deepEqual(events.map((e) => e.name), ['persona', 'record_step', 'record_step']);
  const read = JSON.parse(events[2].output!);
  assert.equal(read.response.body.id, 'cus_1', 'the id from the create step was carried into the URL');
});

test('the same seed sends the same generated data; --seed changes it', async (t) => {
  const { db, invoke, base } = await setup(t);
  const nameOf = async (seed?: number) => {
    const [r] = await runFlow(load(base), { db, invoke, scenarios: ['happy'], seed });
    return JSON.parse(db.events({ runId: r.run_id }).at(-1)!.output!).name.full as string;
  };
  const first = await nameOf();
  assert.equal(await nameOf(), first);
  assert.equal(await nameOf(42), first, 'the file seed is 42');
  assert.notEqual(await nameOf(43), first);
});

test('bad references, bad args and unknown scenarios fail clearly', async (t) => {
  const { db, invoke, base } = await setup(t);
  await assert.rejects(runFlow(load(base), { db, invoke, scenarios: ['nope'] }), /onboarding has no scenario nope\. It has: happy, must_reject, no_read/);
  const flow = parseFlow(`flow: f\nsteps:\n  - { id: a, tool: record_step, args: { name: x, request: { url: '\${env.APP_URL}/x' } } }\n  - { id: b, tool: persona, args: { country: XX } }\n`, 'f.yaml', toolsByName);
  const [missingEnv] = await runFlow(flow, { db, invoke, env: {} });
  assert.deepEqual(missingEnv.failure, { step: 'a', reason: '${env.APP_URL}: environment variable APP_URL is not set' });
  const [badArgs] = await runFlow(flow, { db, invoke, env: { APP_URL: base } });
  assert.equal(badArgs.failure?.step, 'b');
  assert.match(badArgs.failure!.reason, /country/);
});

test('env values a step uses are masked in the stored record; a scenario that skips every step fails', async (t) => {
  const { db, invoke, base } = await setup(t);
  const flow = parseFlow(
    `flow: f\nsteps:\n  - { id: a, tool: record_step, args: { name: x, request: { method: POST, url: '${base}/customers', headers: { x-custom: '\${env.TOKEN}' }, body: { pass: 'pw \${env.TOKEN}' } }, expect_status: 201 } }\nscenarios:\n  happy: {}\n  nothing: { steps: { a: { skip: true } } }\n`,
    'f.yaml',
    toolsByName,
  );
  const [happy, nothing] = await runFlow(flow, { db, invoke, env: { TOKEN: 'tok_secret_value' } });
  assert.equal(happy.ok, true, JSON.stringify(happy));
  const stored = JSON.stringify(db.events({ runId: happy.run_id }));
  assert.ok(!stored.includes('tok_secret_value'), stored);
  assert.match(stored, /pw \*\*\*/);
  assert.deepEqual(nothing.failure, { step: '(none)', reason: 'Every step is skipped, so the scenario tested nothing.' });
});
