// Test personas whose fields agree with each other: name, email, phone, DOB, national ID and an address
// whose postal code belongs to its city. Every persona is synthetic and marked test: true.
// All data (names, cities, postal codes, rules) comes from the country pack in packs/<country>/.
import { makePan, makeSsn } from './kyc.ts';
import { getPack, sourcesFor, type InPack, type UsPack } from './packs.ts';
import { makeRng, randomSeed, type Rng } from './rng.ts';
import { ToolError } from './tools/tool.ts';

const iso = (d: Date) => d.toISOString().slice(0, 10);

export interface PersonaOptions {
  country?: string;
  city?: string;
  seed?: number;
  invalid?: string;
  today?: Date;
}

export function personaCities(country: string): string[] {
  return getPack(country).places.cities.map((c) => c.name);
}

export function personaInvalidCases(country: string) {
  return getPack(country).people.invalid_cases;
}

function phoneFor(r: Rng, pack: InPack | UsPack, areaCode: string): string {
  const gen = pack.people.phone.generate;
  if (gen.kind === 'in_mobile') return `${pack.people.phone.prefix}${r.int(6, 9)}${r.digits(9)}`;
  return `${pack.people.phone.prefix}${areaCode}${gen.exchange}${String(r.int(gen.line_min, gen.line_max)).padStart(4, '0')}`;
}

export function persona({ country = 'IN', city, seed, invalid, today = new Date() }: PersonaOptions = {}) {
  const pack = getPack(country);
  const cc = pack.country;
  const cities = pack.places.cities;
  const cityData = city ? cities.find((c) => c.name.toLowerCase() === city.toLowerCase()) : undefined;
  if (city && !cityData) throw new ToolError(`Unknown city ${city} for ${cc}. Supported: ${personaCities(cc).join(', ')}`);
  const cases = pack.people.invalid_cases;
  if (invalid && !cases[invalid]) throw new ToolError(`Unknown invalid case ${invalid} for ${cc}. Supported: ${Object.keys(cases).join(', ')}`);

  seed ??= randomSeed();
  const r = makeRng(seed);
  const gender: 'M' | 'F' = r.next() < 0.5 ? 'M' : 'F';
  const first = r.pick(gender === 'M' ? pack.people.names.male : pack.people.names.female);
  const last = r.pick(pack.people.names.last);
  const home = cityData ?? r.pick(cities);
  const area = r.pick(home.areas);

  const { generate_min, generate_max } = pack.people.age;
  const age = r.int(generate_min, generate_max);
  const dob = new Date(Date.UTC(today.getUTCFullYear() - age, r.int(0, 11), r.int(1, 28)));

  const ids: { pan?: string; ssn?: string } = cc === 'IN' ? { pan: makePan(r, { initial: last[0] }) } : { ssn: makeSsn(r) };
  const number = r.int(1, 300);
  const street = r.pick(pack.people.streets);
  const p = {
    test: true as const,
    country: cc,
    seed,
    expect: 'valid' as 'valid' | 'invalid',
    invalid_case: undefined as string | undefined,
    reason: undefined as string | undefined,
    name: { first, last, full: `${first} ${last}` },
    gender,
    dob: iso(dob),
    email: `${first}.${last}.${r.digits(4)}@${pack.people.email.domain}`.toLowerCase(),
    phone: phoneFor(r, pack, home.area_code ?? ''),
    address: {
      line1: `${number}, ${street}`,
      // India: the real locality of the pincode. US: an apartment number.
      line2: area.locality ?? `Apt ${r.int(1, 40)}`,
      city: home.name,
      // India: full state name. US: two-letter state code.
      state: cc === 'IN' ? home.state : home.state_code,
      postal_code: area.postal_code,
      country: cc,
    },
    ids,
    sources: [] as ReturnType<typeof sourcesFor>,
  };

  const ruleIds = ['synthetic_names', 'phone_format', 'email_domain', 'email_format', 'dob_format', 'adult_age'];
  ruleIds.push(...(cc === 'IN' ? ['pincode_format', 'pincode_matches_city', 'pan_format', 'pan_entity_type'] : ['zip_format', 'zip_matches_state', 'area_code_city', 'ssn_format', 'ssn_area', 'ssn_group', 'ssn_serial']));
  if (invalid) ruleIds.push(cases[invalid].breaks);
  p.sources = sourcesFor(pack, ruleIds);

  if (invalid) {
    p.expect = 'invalid';
    p.invalid_case = invalid;
    p.reason = cases[invalid].reason;
    switch (invalid) {
      case 'dob_under_18':
        p.dob = iso(new Date(Date.UTC(today.getUTCFullYear() - 17, today.getUTCMonth(), today.getUTCDate())));
        break;
      case 'pincode_city_mismatch':
      case 'zip_state_mismatch': {
        // A real postal code from a city in another state, so the code itself is real but does not belong here.
        const elsewhere = cities.filter((c) => c.state !== home.state);
        p.address.postal_code = r.pick(r.pick(elsewhere).areas).postal_code;
        break;
      }
      case 'phone_wrong_length':
        p.phone = p.phone.slice(0, -1);
        break;
      case 'pan_bad_format':
        p.ids.pan = p.ids.pan!.slice(0, 5) + p.ids.pan!.slice(6);
        break;
      case 'ssn_bad_format':
        p.ids.ssn = p.ids.ssn!.slice(0, -1);
        break;
      case 'email_no_tld':
        p.email = p.email.replace(`@${pack.people.email.domain}`, `@${pack.people.email.domain.split('.')[0]}`);
        break;
    }
  }
  return p;
}
