import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG } from '../src/catalog.ts';
import { mapFields } from '../src/mapper.ts';

const gen = (r: ReturnType<typeof mapFields>, field: string) => r.mapped.find((m) => m.field === field)?.generator;

test('catalog entries are well formed', () => {
  const ids = new Set<string>();
  for (const e of CATALOG) {
    assert.ok(!ids.has(e.id), `duplicate id ${e.id}`);
    ids.add(e.id);
    for (const n of [...e.names, ...(e.weak ?? [])]) assert.match(n, /^[a-z0-9]+(_[a-z0-9]+)*$/, `${e.id}: "${n}" must be snake_case`);
    for (const x of e.examples ?? []) assert.doesNotThrow(() => new RegExp(x.pattern), `${e.id}: bad pattern`);
  }
});

test('maps Indian customer, KYC and bank fields and infers IN from ifsc', () => {
  const r = mapFields([
    { name: 'fullName' },
    { name: 'email', format: 'email' },
    { name: 'mobile' },
    { name: 'address.postalCode' },
    { name: 'pan_number' },
    { name: 'aadhaar' },
    { name: 'gstin' },
    { name: 'ifsc_code' },
    { name: 'account_number' },
    { name: 'payer_vpa' },
  ]);
  assert.equal(r.country, 'IN');
  assert.equal(r.country_source, 'inferred');
  assert.equal(gen(r, 'fullName'), 'persona.name.full');
  assert.equal(gen(r, 'email'), 'persona.email');
  assert.equal(gen(r, 'mobile'), 'persona.phone');
  assert.equal(gen(r, 'address.postalCode'), 'persona.address.postal_code');
  assert.equal(gen(r, 'pan_number'), 'persona.ids.pan');
  assert.equal(gen(r, 'aadhaar'), 'kyc_ids(type=aadhaar).value');
  assert.equal(gen(r, 'gstin'), 'kyc_ids(type=gstin).value');
  assert.equal(gen(r, 'ifsc_code'), 'bank(rail=account).details.ifsc');
  assert.equal(gen(r, 'account_number'), 'bank(rail=account).details.account_number');
  assert.equal(gen(r, 'payer_vpa'), 'bank(rail=upi).details.vpa');
  const ifsc = r.mapped.find((m) => m.field === 'ifsc_code')!;
  assert.deepEqual(ifsc.call, { tool: 'bank', args: { rail: 'account', country: 'IN' } });
  assert.equal(ifsc.level, 'high');
  // One persona call and one bank(account) call cover everything.
  assert.equal(r.calls.filter((c) => c.tool === 'persona').length, 1);
});

test('the same names map differently per country', () => {
  const fields = [{ name: 'account_number' }, { name: 'routing_number' }, { name: 'account_holder_name' }];
  const us = mapFields(fields, 'US');
  assert.equal(gen(us, 'account_number'), 'bank(rail=ach).details.account_number');
  assert.equal(gen(us, 'routing_number'), 'bank(rail=ach).details.routing_number');
  assert.equal(gen(us, 'account_holder_name'), 'bank(rail=ach).details.account_holder');
  const inr = mapFields(fields, 'IN');
  assert.equal(gen(inr, 'account_number'), 'bank(rail=account).details.account_number');
  assert.equal(inr.unmatched[0].field, 'routing_number', 'ABA routing numbers do not exist in IN');
});

test('infers US from a routing number or SSN', () => {
  assert.equal(mapFields([{ name: 'aba' }, { name: 'account_number' }]).country, 'US');
  assert.equal(mapFields([{ name: 'ssn' }]).country, 'US');
  assert.equal(mapFields([{ name: 'ifsc' }, { name: 'ssn' }]).country, null, 'conflicting hints are not guessed');
});

test('wire needs a hint in the path; ach is the default', () => {
  const r = mapFields([{ name: 'routing_number' }, { name: 'wire.routing_number' }], 'US');
  assert.equal(gen(r, 'routing_number'), 'bank(rail=ach).details.routing_number');
  assert.equal(gen(r, 'wire.routing_number'), 'bank(rail=wire).details.routing_number');
});

test('example values and formats identify fields whose names do not', () => {
  const r = mapFields([
    { name: 'value', example: 'ABCPE1234F' },
    { name: 'code', example: 'HDFC0001234' },
    { name: 'contact', format: 'email' },
    { name: 'recipient', example: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F' },
    { name: 'target', example: 'DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy' },
    { name: 'handle', example: 'asha.rao@okhdfcbank' },
  ]);
  assert.equal(gen(r, 'value'), 'persona.ids.pan');
  assert.equal(gen(r, 'code'), 'bank(rail=account).details.ifsc');
  assert.equal(gen(r, 'contact'), 'persona.email');
  assert.equal(gen(r, 'handle'), 'bank(rail=upi).details.vpa');
  const evm = r.mapped.find((m) => m.field === 'recipient')!;
  assert.equal(evm.generator, 'wallet_create.address');
  assert.equal(evm.call.args.network, 'base-sepolia');
  assert.equal(r.mapped.find((m) => m.field === 'target')!.call.args.network, 'solana-devnet');
});

test('a bare "address" is a wallet only when the path says so', () => {
  const r = mapFields([{ name: 'destination.address' }, { name: 'wallet.address' }, { name: 'address', type: 'object' }]);
  assert.equal(gen(r, 'destination.address'), 'wallet_create.address');
  assert.equal(gen(r, 'wallet.address'), 'wallet_create.address');
  assert.ok(r.unmatched.some((u) => u.field === 'address'), 'an object is not a string generator');
});

test('suffix names match, generic words do not', () => {
  const r = mapFields([{ name: 'payer_pan' }, { name: 'billing_email' }, { name: 'company_name' }, { name: 'bank_account_holder_name' }], 'IN');
  assert.equal(gen(r, 'payer_pan'), 'persona.ids.pan');
  assert.equal(gen(r, 'billing_email'), 'persona.email');
  assert.equal(gen(r, 'company_name'), undefined);
  assert.equal(gen(r, 'bank_account_holder_name'), 'bank(rail=account).details.account_holder');
});

test('unmatched fields come with hints; ids are marked as carried', () => {
  const r = mapFields([{ name: 'amount' }, { name: 'currency' }, { name: 'destination.network' }, { name: 'customer_id' }, { name: 'frobnicator' }], 'IN');
  assert.deepEqual(r.mapped, []);
  const by = Object.fromEntries(r.unmatched.map((u) => [u.field, u.hint]));
  assert.match(by.amount!, /amount/i);
  assert.match(by['destination.network']!, /base-sepolia/);
  assert.match(by.customer_id!, /earlier call/);
  assert.equal(by.frobnicator, undefined);
});

test('generic tax id falls back to the primary national ID of the country with low confidence', () => {
  const inr = mapFields([{ name: 'tax_id' }], 'IN').mapped[0];
  assert.equal(inr.generator, 'kyc_ids(type=pan).value');
  assert.equal(inr.level, 'low');
  assert.equal(mapFields([{ name: 'tax_id' }], 'US').mapped[0].generator, 'kyc_ids(type=ssn).value');
});

test('mapping is deterministic', () => {
  const f = [{ name: 'full_name' }, { name: 'ifsc' }, { name: 'zip' }];
  assert.deepEqual(mapFields(f), mapFields(f));
});
