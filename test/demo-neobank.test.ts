import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDemo, sign } from '../examples/demo-neobank/server.ts';
import { openDb } from '../src/db.ts';
import { loadFlow } from '../src/flowfile.ts';
import { createInvoker, toolsByName } from '../src/invoke.ts';
import { runFlow } from '../src/runner.ts';
import { proposeOrder } from '../src/flow.ts';
import { kycIds } from '../src/kyc.ts';
import { loadSpec } from '../src/spec.ts';

// The demo app exists to be found buggy. If a refactor fixes a planted bug by accident, the demo stops working.
test('the demo neobank still has its planted bugs', async (t) => {
  const app = await startDemo(0);
  t.after(() => app.close());
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${app.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const minor = new Date(Date.now() - 17 * 365.25 * 864e5).toISOString().slice(0, 10);
  const address = { line1: '1 Main Road', city: 'Pune', postal_code: '411001', country: 'IN' };

  const c = await post('/customers', { full_name: 'Test Minor', email: 'm@example.com', phone: '+919812345678', date_of_birth: minor, address });
  assert.equal(c.status, 201, 'bug 1: a minor is onboarded');
  const badPan = kycIds({ country: 'IN', type: 'pan', seed: 4, invalid: 'pan_bad_format' }).value;
  assert.equal((await post(`/customers/${c.body.id}/kyc`, { pan: badPan })).status, 202, 'bug 2: the generated bad-format PAN passes');
  assert.equal((await post('/payin-accounts', { customer_id: c.body.id, rail: 'upi', payer_vpa: 'bad handle' })).status, 422, 'UPI is validated');

  const acct = await post('/payin-accounts', { customer_id: c.body.id, rail: 'upi', payer_vpa: 'minor@okhdfcbank' });
  const payin = await post('/payins', { customer_id: c.body.id, payin_account_id: acct.body.id, amount: '1000', destination: { network: 'base-sepolia', address: '0x0' } });
  assert.equal(payin.body.quote.amount_out, '12.000000');

  const event = { id: 'evt_1', type: 'payin.completed', data: { payin_id: payin.body.id, amount: '900.00' } };
  const raw = JSON.stringify(event);
  assert.equal((await post('/webhooks/partner', event, { 'x-partner-signature': 'wrong' })).status, 401, 'a wrong signature is refused');
  assert.equal((await post('/webhooks/partner', event)).status, 200, 'bug 3: no signature header is accepted');
  assert.equal((await post('/webhooks/partner', event, { 'x-partner-signature': sign(raw) })).status, 200);
  const balance = (await (await fetch(`${app.url}/customers/${c.body.id}/balance`)).json()) as { usdc: string };
  assert.equal(balance.usdc, '24.000000', 'bugs 4 and 5: credited twice, and in full although 900 of 1000 INR was paid');
});

test('the demo spec puts customers before KYC and pay-ins', async () => {
  const spec = await loadSpec(readFileSync(new URL('../examples/demo-neobank/openapi.yaml', import.meta.url), 'utf8'));
  const order = proposeOrder(spec).map((s) => s.operation);
  assert.ok(order.indexOf('POST /customers') < order.indexOf('POST /customers/{customer_id}/kyc'));
  assert.ok(order.indexOf('POST /payin-accounts') < order.indexOf('POST /payins'));
});

test('the saved Acme flow passes its happy path and finds bugs 1, 2 and 3', async (t) => {
  const app = await startDemo(0);
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-demo-flow-'));
  const db = openDb(dir);
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const flow = loadFlow(fileURLToPath(new URL('../examples/demo-neobank/.stagebank/flows/acme-payin.yaml', import.meta.url)), toolsByName);
  const results = await runFlow(flow, { db, invoke: createInvoker({ db, dataDir: dir, record: db.record }), vars: { base_url: app.url } });
  assert.deepEqual(
    results.map((r) => [r.scenario, r.ok, r.failure?.step, r.failure?.reason]),
    [
      ['happy', true, undefined, undefined],
      ['minor_rejected', false, 'create_customer', 'Expected status 422, got 201'],
      ['bad_pan_rejected', false, 'kyc', 'Expected status 422, got 202'],
      ['unsigned_webhook_rejected', false, 'unsigned_webhook', 'Expected status 401, got 200'],
    ],
  );
});
