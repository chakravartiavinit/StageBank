import { test } from 'node:test';
import assert from 'node:assert/strict';
import { abaChecksumValid, gstinCheckChar, verhoeffCheckDigit, verhoeffValid } from '../src/algo.ts';
import { COUNTRIES, getPack, inPack, loadPack, packCountries, usPack } from '../src/packs.ts';
import { ToolError } from '../src/tools/tool.ts';

test('every pack under packs/ loads and passes its schema and cross-checks', () => {
  const countries = packCountries();
  assert.deepEqual(countries, ['IN', 'US']);
  for (const c of countries) {
    const pack = loadPack(c);
    assert.equal(pack.country, c);
    assert.ok(Object.keys(pack.rules).length > 10);
  }
});

test('every rule has a source, an https URL and a real past check date', () => {
  const now = Date.now();
  for (const c of packCountries()) {
    for (const [id, r] of Object.entries(getPack(c).rules)) {
      assert.match(r.url, /^https:\/\//, `${c} ${id} url`);
      assert.ok(r.source.length > 3, `${c} ${id} source`);
      const t = Date.parse(r.checked);
      assert.ok(t > Date.parse('2026-01-01') && t <= now + 864e5, `${c} ${id} checked ${r.checked}`);
    }
  }
});

test('a country without a schema or folder fails with a clear message', () => {
  assert.throws(() => loadPack('FR'), /no schema for country FR/);
  assert.throws(() => getPack('FR'), /not supported yet. Supported: IN, US/);
  assert.throws(() => getPack('FR'), ToolError, 'an unknown country is a caller mistake (REST 400), not a crash');
  assert.deepEqual([...COUNTRIES], ['IN', 'US'], 'supported countries come from the schemas, not from folders under packs/');
});

test('real routing numbers pass the ABA checksum and unassigned ones are checksum-valid decoys', () => {
  const us = usPack();
  assert.ok(us.bank.banks.length >= 15);
  for (const b of us.bank.banks) assert.ok(abaChecksumValid(b.ach_routing), b.name);
  for (const u of us.bank.unassigned_routing) assert.ok(abaChecksumValid(u), u);
  assert.equal(abaChecksumValid('021000022'), false);
});

test('Verhoeff matches published vectors', () => {
  assert.ok(verhoeffValid('234123412346')); // python-stdnum doctest
  assert.equal(verhoeffValid('234123412347'), false);
  assert.equal(verhoeffCheckDigit('236'), 3); // Wikipedia example: 2363
  assert.ok(verhoeffValid('2363'));
});

test('GSTIN check character matches a published GSTIN', () => {
  assert.equal(gstinCheckChar('27AAPFU0939F1Z'), 'V'); // 27AAPFU0939F1ZV, python-stdnum doctest
});

test('India pack covers many cities with real pincodes and about 50 real IFSC codes', () => {
  const india = inPack();
  assert.ok(india.places.cities.length >= 20);
  assert.ok(india.bank.branches.length >= 45);
  assert.ok(new Set(india.bank.banks.map((b) => b.code)).size >= 12);
});
