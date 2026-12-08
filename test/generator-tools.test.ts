import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server.ts';
import { tools } from '../src/tools/index.ts';

test('generator tools are registered in order and described for an agent', () => {
  const names = tools.map((t) => t.name);
  for (const n of ['persona', 'kyc_ids', 'bank', 'cases', 'validate']) assert.ok(names.includes(n), n);
  assert.ok(names.indexOf('describe_flow') < names.indexOf('persona'));
  assert.ok(names.indexOf('persona') < names.indexOf('wallet_create'));
  assert.ok(names.indexOf('wallet_create') < names.indexOf('start_run'));
  for (const t of tools.filter((x) => ['persona', 'kyc_ids', 'bank', 'cases', 'validate'].includes(x.name))) {
    assert.ok(t.description.length > 150 && /Use /.test(t.description), `${t.name} description says what it returns and when to use it`);
  }
});

test('generator tools work over REST, are recorded, and report caller mistakes as 400', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-gen-'));
  const app = await startServer({ port: 0, dataDir: dir });
  const call = async (name: string, body: object) => {
    const res = await fetch(`${app.url}/api/tools/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  try {
    const us = await call('persona', { country: 'US', city: 'Austin', seed: 4, invalid: 'zip_state_mismatch' });
    assert.equal(us.status, 200);
    assert.equal(us.json.expect, 'invalid');
    assert.equal(us.json.address.country, 'US');
    assert.match(us.json.ids.ssn, /^\d{3}-\d{2}-\d{4}$/);

    const kyc = await call('kyc_ids', { country: 'IN', type: 'aadhaar', seed: 2 });
    assert.equal(kyc.json.value.length, 12);
    const check = await call('validate', { kind: 'aadhaar', value: kyc.json.value });
    assert.equal(check.json.valid, true);

    const bank = await call('bank', { country: 'US', rail: 'wire', seed: 2, invalid: 'aba_unknown' });
    assert.equal(bank.json.invalid_case, 'aba_unknown');
    assert.equal((await call('validate', { kind: 'aba', value: bank.json.details.routing_number })).json.checks.at(-1).rule, 'aba_assigned');

    const batch = await call('cases', { generator: 'bank', country: 'IN', rail: 'upi', count: 2, seed: 1 });
    assert.equal(batch.json.length, 4);

    assert.equal((await call('persona', { country: 'US', city: 'Mumbai' })).status, 400);
    assert.equal((await call('bank', { country: 'IN', rail: 'ach' })).status, 400);
    assert.equal((await call('kyc_ids', { country: 'IN', type: 'ssn' })).status, 400);
    assert.equal((await call('kyc_ids', { country: 'FR', type: 'pan' })).status, 400);
    assert.equal((await call('validate', { kind: 'phone', value: '12345' })).status, 400);

    const events = (await (await fetch(`${app.url}/api/events`)).json()) as any[];
    assert.ok(events.some((e) => e.kind === 'api' && e.name === 'cases'));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
