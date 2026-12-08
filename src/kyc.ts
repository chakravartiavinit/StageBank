// National ID numbers. Valid values follow every rule in the pack; each invalid case breaks exactly one.
// Generated numbers are well formed, not reserved: a valid-looking PAN, Aadhaar or SSN may belong to a real person.
import { GSTIN_ALPHABET, gstinCheckChar, verhoeffCheckDigit } from './algo.ts';
import { getPack, inPack, sourcesFor, usPack, type InIdsPack, type UsIdsPack } from './packs.ts';
import { makeRng, randomSeed, type Rng } from './rng.ts';
import { ToolError } from './tools/tool.ts';

export const KYC_TYPES = { IN: ['pan', 'aadhaar', 'gstin'], US: ['ssn', 'itin', 'ein'] } as const;
export const ALL_KYC_TYPES = [...KYC_TYPES.IN, ...KYC_TYPES.US] as const;
export type KycType = (typeof ALL_KYC_TYPES)[number];

// Rule ids (from the pack) each type is checked against. They become `sources`.
export const KYC_RULES: Record<KycType, string[]> = {
  pan: ['pan_format', 'pan_entity_type'],
  aadhaar: ['aadhaar_format', 'aadhaar_first_digit', 'aadhaar_checksum'],
  gstin: ['gstin_format', 'gstin_state_code', 'gstin_embedded_pan', 'gstin_checksum'],
  ssn: ['ssn_format', 'ssn_area', 'ssn_group', 'ssn_serial'],
  itin: ['itin_format', 'itin_group'],
  ein: ['ein_format', 'ein_prefix'],
};

const pad = (n: number, len: number) => String(n).padStart(len, '0');
const other = (r: Rng, pool: readonly string[], not: string) => r.pick(pool.filter((x) => x !== not));

// ---- India ----

/** PAN of an individual (entity P) unless `entity` is given. `initial` is the fifth letter (surname initial for people). */
export function makePan(r: Rng, opts: { entity?: string; initial?: string } = {}): string {
  const entity = opts.entity ?? 'P';
  return r.letters(3) + entity + (opts.initial ?? r.letters(1)) + pad(r.int(1, 9999), 4) + r.letters(1);
}

export function makeAadhaar(r: Rng): string {
  const body = String(r.int(2, 9)) + r.digits(10);
  return body + verhoeffCheckDigit(body);
}

export function makeGstin(r: Rng, pack: InIdsPack): string {
  const states = Object.keys(pack.gstin.state_codes).filter((c) => c !== '97' && c !== '99');
  const entity = r.pick(['C', 'F', 'P', 'H', 'A', 'T']);
  const body = r.pick(states) + makePan(r, { entity }) + r.pick([...GSTIN_ALPHABET.slice(1)]) + 'Z';
  return body + gstinCheckChar(body);
}

function inKyc(r: Rng, type: KycType, invalid?: string): string {
  const ids = inPack().ids;
  switch (type) {
    case 'pan': {
      const pan = makePan(r);
      if (invalid === 'pan_bad_format') return breakPanFormat(pan);
      if (invalid === 'pan_bad_entity_type') return pan.slice(0, 3) + r.pick(ids.pan.invalid_entity_letters) + pan.slice(4);
      return pan;
    }
    case 'aadhaar': {
      const a = makeAadhaar(r);
      if (invalid === 'aadhaar_wrong_length') return a.slice(0, 11);
      if (invalid === 'aadhaar_bad_first_digit') {
        const body = String(r.int(0, 1)) + a.slice(1, 11);
        return body + verhoeffCheckDigit(body); // checksum stays valid, so only the first digit is wrong
      }
      if (invalid === 'aadhaar_bad_checksum') return a.slice(0, 11) + ((+a[11] + r.int(1, 9)) % 10);
      return a;
    }
    default: {
      const g = makeGstin(r, ids);
      if (invalid === 'gstin_bad_format') return g.slice(0, 14);
      if (invalid === 'gstin_bad_state_code') {
        const body = r.pick(ids.gstin.invalid_state_codes) + g.slice(2, 14);
        return body + gstinCheckChar(body);
      }
      if (invalid === 'gstin_bad_pan') {
        const letter = r.pick(ids.pan.invalid_entity_letters);
        const body = g.slice(0, 5) + letter + g.slice(6, 14);
        return body + gstinCheckChar(body);
      }
      if (invalid === 'gstin_bad_checksum') {
        return g.slice(0, 14) + other(r, [...GSTIN_ALPHABET], g[14]);
      }
      return g;
    }
  }
}

// ---- United States ----

const dash = (area: string, group: string, serial: string) => `${area}-${group}-${serial}`;

export function makeSsn(r: Rng): string {
  let area = r.int(1, 899);
  if (area === 666) area = 667;
  return dash(pad(area, 3), pad(r.int(1, 99), 2), pad(r.int(1, 9999), 4));
}

function itinGroup(r: Rng, ids: UsIdsPack): string {
  const [lo, hi] = r.pick(ids.itin.group_ranges);
  return pad(r.int(lo, hi), 2);
}

function usKyc(r: Rng, type: KycType, invalid?: string): string {
  const ids = usPack().ids;
  switch (type) {
    case 'ssn': {
      const [area, group, serial] = makeSsn(r).split('-');
      switch (invalid) {
        case 'ssn_bad_format': return dash(area, group, serial.slice(0, 3));
        case 'ssn_area_000': return dash('000', group, serial);
        case 'ssn_area_666': return dash('666', group, serial);
        case 'ssn_area_9xx': return dash(String(r.int(900, 999)), group, serial);
        case 'ssn_group_00': return dash(area, '00', serial);
        case 'ssn_serial_0000': return dash(area, group, '0000');
        default: return dash(area, group, serial);
      }
    }
    case 'itin': {
      const area = '9' + r.digits(2);
      const group = itinGroup(r, ids);
      const serial = pad(r.int(0, 9999), 4);
      if (invalid === 'itin_bad_format') return dash(area, group, serial.slice(0, 3));
      if (invalid === 'itin_not_9xx') return dash(String(r.int(1, 8)) + r.digits(2), group, serial);
      if (invalid === 'itin_bad_group') return dash(area, r.pick(ids.itin.invalid_groups), serial);
      return dash(area, group, serial);
    }
    default: {
      const serial = r.digits(7);
      if (invalid === 'ein_bad_format') return `${r.pick(ids.ein.prefixes)}-${serial.slice(0, 6)}`;
      if (invalid === 'ein_bad_prefix') return `${r.pick(ids.ein.invalid_prefixes)}-${serial}`;
      return `${r.pick(ids.ein.prefixes)}-${serial}`;
    }
  }
}

// ---- public API ----

export interface KycOptions {
  country: string;
  type: string;
  seed?: number;
  invalid?: string;
}

export function invalidCasesFor(country: string, type: string): Record<string, { reason: string; breaks: string }> {
  const pack = getPack(country);
  const ids = pack.ids.invalid_cases as Record<string, Record<string, { reason: string; breaks: string }>>;
  return ids[type] ?? {};
}

export function kycIds({ country, type, seed, invalid }: KycOptions) {
  const pack = getPack(country);
  const supported: readonly string[] = KYC_TYPES[pack.country];
  if (!supported.includes(type)) throw new ToolError(`Type ${type} is not available for ${pack.country}. Supported: ${supported.join(', ')}`);
  const cases = invalidCasesFor(pack.country, type);
  if (invalid && !cases[invalid]) throw new ToolError(`Unknown invalid case ${invalid} for ${pack.country} ${type}. Supported: ${Object.keys(cases).join(', ')}`);

  seed ??= randomSeed();
  const r = makeRng(seed);
  const t = type as KycType;
  const value = pack.country === 'IN' ? inKyc(r, t, invalid) : usKyc(r, t, invalid);
  return {
    test: true,
    country: pack.country,
    type,
    seed,
    value,
    expect: invalid ? ('invalid' as const) : ('valid' as const),
    ...(invalid ? { invalid_case: invalid, reason: cases[invalid].reason } : {}),
    sources: sourcesFor(pack, KYC_RULES[t]),
  };
}

/** Letter O where the first digit belongs: still 10 characters, so only a real format check catches it (a common typo). */
export const breakPanFormat = (pan: string) => `${pan.slice(0, 5)}O${pan.slice(6)}`;
