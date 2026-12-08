// Property-style checks over many seeds: every valid value validates, every invalid one fails on exactly the rule it names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bank, bankInvalidCases, RAILS } from '../src/bank.ts';
import { cases } from '../src/cases.ts';
import { CATALOG } from '../src/catalog.ts';
import { invalidCasesFor, kycIds, KYC_TYPES } from '../src/kyc.ts';
import { getPack } from '../src/packs.ts';
import { persona } from '../src/persona.ts';
import { validate } from '../src/validate.ts';

const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1);
const today = new Date('2026-12-09T00:00:00Z');
const failed = (r: { checks: { rule: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.rule);
const get = (o: unknown, path: string) => path.split('.').reduce<any>((v, k) => v?.[k], o);

test('kyc_ids: valid values validate, invalid values fail on exactly the named rule', () => {
  for (const country of ['IN', 'US'] as const) {
    for (const type of KYC_TYPES[country]) {
      const cases = invalidCasesFor(country, type);
      assert.ok(Object.keys(cases).length >= 2, `${type} has invalid cases`);
      for (const seed of SEEDS) {
        const ok = kycIds({ country, type, seed });
        assert.equal(ok.expect, 'valid');
        const v = validate({ kind: type, value: ok.value });
        assert.equal(v.valid, true, `${type} seed ${seed} ${ok.value}: ${failed(v)}`);
        assert.equal(v.confirmed, true);
        for (const [name, c] of Object.entries(cases)) {
          const bad = kycIds({ country, type, seed, invalid: name });
          assert.equal(bad.expect, 'invalid');
          assert.equal(bad.invalid_case, name);
          assert.ok(bad.reason);
          assert.notEqual(bad.value, ok.value);
          const r = validate({ kind: type, value: bad.value });
          assert.equal(r.valid, false, `${name} seed ${seed} ${bad.value} should fail`);
          assert.deepEqual(failed(r), [c.breaks], `${name} seed ${seed} ${bad.value}`);
        }
      }
    }
  }
});

test('kyc_ids values have the documented shapes', () => {
  const r = (country: string, type: string, seed: number) => kycIds({ country, type, seed }).value;
  assert.match(r('IN', 'pan', 1), /^[A-Z]{3}P[A-Z]\d{4}[A-Z]$/);
  assert.match(r('IN', 'aadhaar', 1), /^[2-9]\d{11}$/);
  assert.match(r('IN', 'gstin', 1), /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/);
  assert.match(r('US', 'ssn', 1), /^\d{3}-\d{2}-\d{4}$/);
  assert.match(r('US', 'itin', 1), /^9\d{2}-\d{2}-\d{4}$/);
  assert.match(r('US', 'ein', 1), /^\d{2}-\d{7}$/);
  for (const seed of SEEDS) {
    const ssn = r('US', 'ssn', seed);
    assert.ok(!/^(000|666|9)/.test(ssn) && !/-00-|-0000$/.test(ssn), ssn);
  }
});

test('kyc_ids rejects unknown types and cases with the choices', () => {
  assert.throws(() => kycIds({ country: 'IN', type: 'ssn' }), /not available for IN. Supported: pan, aadhaar, gstin/);
  assert.throws(() => kycIds({ country: 'US', type: 'ssn', invalid: 'nope' }), /Unknown invalid case nope.*ssn_bad_format/);
  assert.throws(() => kycIds({ country: 'FR', type: 'pan' }), /not supported/);
});

test('bank: valid details validate, invalid ones fail on exactly the named rule', () => {
  const kindOf = { account: 'ifsc', upi: 'upi', ach: 'aba', wire: 'aba' } as const;
  const fieldOf = { account: 'ifsc', upi: 'vpa', ach: 'routing_number', wire: 'routing_number' } as const;
  for (const country of ['IN', 'US'] as const) {
    for (const rail of RAILS[country]) {
      const invalidCases = bankInvalidCases(country, rail);
      assert.ok(Object.keys(invalidCases).length >= 2);
      for (const seed of SEEDS) {
        const ok = bank({ country, rail, seed });
        assert.equal(ok.expect, 'valid');
        const main = validate({ kind: kindOf[rail], value: ok.details[fieldOf[rail]]! });
        assert.equal(main.valid, true, `${rail} seed ${seed}: ${failed(main)}`);
        assert.equal(main.confirmed, true, `${rail} ${ok.details[fieldOf[rail]]} is in the sample`);
        if (rail !== 'upi') {
          const acct = validate({ kind: 'account_number', value: ok.details.account_number!, country });
          assert.equal(acct.valid, true, `account ${ok.details.account_number}`);
        }
        for (const [name, c] of Object.entries(invalidCases)) {
          const bad = bank({ country, rail, seed, invalid: name });
          assert.equal(bad.expect, 'invalid');
          assert.equal(bad.invalid_case, name);
          assert.ok(bad.reason);
          const rules = new Set<string>();
          const m = validate({ kind: kindOf[rail], value: bad.details[fieldOf[rail]]! });
          failed(m).forEach((x) => rules.add(x));
          if (rail !== 'upi') failed(validate({ kind: 'account_number', value: bad.details.account_number!, country })).forEach((x) => rules.add(x));
          assert.deepEqual([...rules], [c.breaks], `${name} seed ${seed} ${JSON.stringify(bad.details)}`);
        }
      }
    }
  }
});

test('bank: real identifiers and the shapes other tools rely on', () => {
  const acct = bank({ country: 'IN', rail: 'account', seed: 5 });
  assert.deepEqual(Object.keys(acct.details), ['account_number', 'ifsc', 'bank_name', 'branch', 'account_holder']);
  assert.match(acct.details.ifsc!, /^[A-Z]{4}0[A-Z0-9]{6}$/);
  const info = validate({ kind: 'ifsc', value: acct.details.ifsc! }).info!;
  assert.equal(info.bank, acct.details.bank_name);
  assert.equal(info.branch, acct.details.branch);
  const upi = bank({ country: 'IN', rail: 'upi', seed: 5 });
  assert.deepEqual(Object.keys(upi.details).slice(0, 2), ['vpa', 'psp']);
  assert.ok(upi.details.vpa!.endsWith(`@${upi.details.psp}`));
  for (const rail of ['ach', 'wire'] as const) {
    const us = bank({ country: 'US', rail, seed: 5 });
    assert.deepEqual(Object.keys(us.details), ['routing_number', 'account_number', 'account_type', 'bank_name', 'account_holder']);
    assert.match(us.details.routing_number!, /^\d{9}$/);
  }
  assert.throws(() => bank({ country: 'IN', rail: 'ach' }), /Rail ach is not available for IN. Supported: account, upi/);
});

test('persona: every country and city gives agreeing fields that validate', () => {
  for (const country of ['IN', 'US'] as const) {
    const pack = getPack(country);
    for (const city of pack.places.cities) {
      for (const seed of [1, 2, 3, 4, 5]) {
        const p = persona({ country, city: city.name, seed, today });
        assert.equal(p.test, true);
        assert.equal(p.expect, 'valid');
        assert.equal(p.address.city, city.name);
        assert.equal(p.address.country, country);
        assert.match(p.email, /^[a-z.]+\.[a-z]+\.\d{4}@example\.com$/);
        assert.ok(city.areas.some((a) => a.postal_code === p.address.postal_code));
        assert.equal(validate({ kind: 'phone', value: p.phone }).valid, true, p.phone);
        const age = today.getUTCFullYear() - Number(p.dob.slice(0, 4));
        assert.ok(age >= 21 && age <= 61, p.dob);
        assert.ok(p.sources.length >= 8 && p.sources.every((s) => s.url && s.checked));
        if (country === 'IN') {
          assert.equal(p.address.state, city.state);
          assert.equal(validate({ kind: 'pincode', value: p.address.postal_code }).valid, true);
          assert.equal(validate({ kind: 'pan', value: p.ids.pan! }).valid, true);
          assert.equal(p.ids.pan![4], p.name.last[0], 'PAN 5th letter is the surname initial');
          assert.equal(p.ids.ssn, undefined);
        } else {
          assert.equal(p.address.state, city.state_code);
          assert.equal(validate({ kind: 'zip', value: p.address.postal_code }).valid, true);
          assert.equal(validate({ kind: 'ssn', value: p.ids.ssn! }).valid, true);
          assert.equal(p.phone.slice(2, 5), city.area_code);
          assert.match(p.phone, /^\+1\d{3}5550[1]\d{2}$/);
          assert.equal(p.ids.pan, undefined);
        }
      }
    }
  }
  assert.deepEqual(persona({ country: 'US', seed: 9, today }), persona({ country: 'US', seed: 9, today }));
  assert.notDeepEqual(persona({ country: 'US', seed: 9, today }), persona({ country: 'US', seed: 10, today }));
});

test('persona: each invalid case breaks only the named field', () => {
  for (const country of ['IN', 'US'] as const) {
    const pack = getPack(country);
    for (const seed of SEEDS.slice(0, 60)) {
      const base = persona({ country, seed, today });
      for (const [name, c] of Object.entries(pack.people.invalid_cases)) {
        const bad = persona({ country, seed, today, invalid: name });
        assert.equal(bad.expect, 'invalid');
        assert.equal(bad.invalid_case, name);
        assert.equal(bad.reason, c.reason);
        assert.ok(bad.sources.some((s) => s.id === c.breaks), `${name} cites ${c.breaks}`);
        const changed = (['name', 'gender', 'dob', 'email', 'phone', 'address', 'ids'] as const).filter((k) => JSON.stringify(bad[k]) !== JSON.stringify(base[k]));
        const expected: Record<string, string[]> = {
          dob_under_18: ['dob'], pincode_city_mismatch: ['address'], zip_state_mismatch: ['address'], phone_wrong_length: ['phone'],
          pan_bad_format: ['ids'], ssn_bad_format: ['ids'], email_no_tld: ['email'],
        };
        assert.deepEqual(changed, expected[name], `${country} ${name} seed ${seed}`);
        // Field-level checks agree with the case.
        if (name === 'phone_wrong_length') assert.deepEqual(failed(validate({ kind: 'phone', value: bad.phone })), ['phone_format']);
        if (name === 'pan_bad_format') assert.deepEqual(failed(validate({ kind: 'pan', value: bad.ids.pan! })), ['pan_format']);
        if (name === 'ssn_bad_format') assert.deepEqual(failed(validate({ kind: 'ssn', value: bad.ids.ssn! })), ['ssn_format']);
        if (name === 'email_no_tld') assert.match(bad.email, /@example$/);
        if (name === 'dob_under_18') assert.equal(bad.dob, `${today.getUTCFullYear() - 17}-12-09`);
        if (name === 'pincode_city_mismatch' || name === 'zip_state_mismatch') {
          const owner = pack.places.cities.find((x) => x.areas.some((a) => a.postal_code === bad.address.postal_code))!;
          assert.ok(owner, 'the wrong postal code is still a real one');
          assert.notEqual(owner.name, bad.address.city);
          assert.notEqual(owner.state, pack.places.cities.find((x) => x.name === bad.address.city)!.state, 'and it belongs to another state');
        }
      }
    }
  }
  assert.throws(() => persona({ country: 'IN', invalid: 'ssn_bad_format' }), /Unknown invalid case.*dob_under_18/);
  assert.throws(() => persona({ country: 'US', city: 'Mumbai' }), /Unknown city Mumbai for US/);
});

test('cases: count valid items plus one per invalid case, reproducible', () => {
  const sets: [Parameters<typeof cases>[0], number][] = [
    [{ generator: 'bank', country: 'IN', rail: 'account', count: 2, seed: 1 }, 4],
    [{ generator: 'bank', country: 'IN', rail: 'upi', count: 3, seed: 1 }, 2],
    [{ generator: 'bank', country: 'US', rail: 'ach', count: 1, seed: 1 }, 5],
    [{ generator: 'bank', country: 'US', rail: 'wire', count: 0, seed: 1 }, 5],
    [{ generator: 'kyc_ids', country: 'IN', type: 'gstin', seed: 1 }, 4],
    [{ generator: 'kyc_ids', country: 'US', type: 'ssn', seed: 1 }, 6],
    [{ generator: 'persona', country: 'US', seed: 1, today }, 5],
    [{ generator: 'persona', country: 'IN', seed: 1, today }, 5],
  ];
  for (const [opts, invalidCount] of sets) {
    const out = cases(opts) as { expect: string; invalid_case?: string; reason?: string }[];
    const count = opts.count ?? 3;
    assert.equal(out.length, count + invalidCount, JSON.stringify(opts));
    assert.deepEqual(out.slice(0, count).map((x) => x.expect), Array(count).fill('valid'));
    const bad = out.slice(count);
    assert.ok(bad.every((x) => x.expect === 'invalid' && x.invalid_case && x.reason));
    assert.equal(new Set(bad.map((x) => x.invalid_case)).size, invalidCount, 'one item per invalid case');
    assert.deepEqual(cases(opts), out, 'same seed, same batch');
  }
  assert.throws(() => cases({ generator: 'kyc_ids', country: 'IN' }), /needs type/);
  assert.throws(() => cases({ generator: 'bank', country: 'IN' }), /needs rail/);
  assert.throws(() => cases({ generator: 'bank', country: 'IN', rail: 'ach' }), /not available for IN/);
  assert.throws(() => cases({ generator: 'wallet', country: 'IN' }), /Unknown generator/);
  assert.throws(() => cases({ generator: 'persona', country: 'IN', count: 51 }), /count must be/);
});

test('validate: reports rule, reason and source; handles unknown values honestly', () => {
  const r = validate({ kind: 'ifsc', value: 'HDFC0000001' });
  assert.equal(r.valid, true);
  assert.equal(r.confirmed, true);
  assert.deepEqual(r.checks.map((c) => c.rule), ['ifsc_format', 'ifsc_known_branch']);
  assert.ok(r.checks.every((c) => c.ok && c.url.startsWith('https://') && c.checked && c.source));
  assert.equal(r.info?.bank, 'HDFC Bank');

  const unknown = validate({ kind: 'ifsc', value: 'HDFC0000002' }); // well formed, not in the bundled sample
  assert.equal(unknown.valid, true);
  assert.equal(unknown.confirmed, false);
  assert.ok(unknown.checks[1].note);

  const bad = validate({ kind: 'ifsc', value: 'HDFC1000001' });
  assert.equal(bad.valid, false);
  assert.deepEqual(failed(bad), ['ifsc_format']);
  assert.ok(bad.checks[0].reason);

  assert.equal(validate({ kind: 'ifsc', value: 'ICIC0999999' }).valid, false);
  assert.equal(validate({ kind: 'aba', value: '021000021' }).valid, true);
  assert.deepEqual(failed(validate({ kind: 'aba', value: '021000022' })), ['aba_checksum']);
  assert.equal(validate({ kind: 'phone', value: '+14155550123' }).country, 'US');
  assert.equal(validate({ kind: 'phone', value: '+919876543210' }).valid, true);
  assert.equal(validate({ kind: 'aadhaar', value: '2341 2341 2346' }).valid, true);
  assert.equal(validate({ kind: 'zip', value: '90210-1234' }).valid, true);
  assert.equal(validate({ kind: 'pincode', value: '411038' }).info?.city, 'Pune');
  assert.equal(validate({ kind: 'upi', value: 'someone@okhdfcbank' }).info?.app, 'Google Pay');
  assert.equal(validate({ kind: 'upi', value: 'someone@ybl' }).confirmed, true);
  assert.equal(validate({ kind: 'upi', value: 'someone@nosuchpsp' }).valid, false);
  assert.throws(() => validate({ kind: 'phone', value: '12345' }), /Pass country/);
  assert.throws(() => validate({ kind: 'ssn', value: '1', country: 'IN' }), /US identifier/);
  assert.throws(() => validate({ kind: 'iban', value: '1' }), /Unknown kind iban/);
});

test('catalog output paths exist in the real generator output', () => {
  const countries = ['IN', 'US'] as const;
  for (const entry of CATALOG) {
    if (entry.tool === 'wallet_create') continue;
    for (const country of entry.countries.length ? entry.countries : countries) {
      for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]) {
        const out =
          entry.tool === 'persona'
            ? persona({ country, seed, today })
            : entry.tool === 'kyc_ids'
              ? kycIds({ country, type: entry.args!.type, seed })
              : bank({ country, rail: entry.args!.rail, seed });
        const value = get(out, entry.output);
        assert.equal(typeof value, 'string', `${entry.id} (${country}) -> ${entry.output}`);
        assert.ok(value.length > 0, entry.id);
        // The catalog's example patterns describe the real output, so the mapper recognises it from a sample value.
        for (const ex of (entry.examples ?? []).filter((e) => !e.args && e.confidence! >= 0.85)) {
          assert.match(value, new RegExp(ex.pattern), `${entry.id} pattern ${ex.pattern} vs ${value}`);
        }
      }
    }
  }
});
