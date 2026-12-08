// Country packs: JSON data files under packs/<country>/ that drive every generator and validator.
// Each file is checked with a zod schema when it loads, so a community pack with a typo, a missing
// source or a rule that points nowhere fails fast. Only checksums are code (see algo.ts).
import { readdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { abaChecksumValid } from './algo.ts';
import { ToolError } from './tools/tool.ts';

const PACKS_DIR = new URL('../packs/', import.meta.url);

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const regex = z.string().refine((s) => {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
}, 'not a valid regular expression');
const code = z.string().regex(/^[A-Z]{2}$/, 'two capital letters, such as IN');

/** A rule and where it comes from. Every generated value lists the rules it used. */
const Rule = z.strictObject({ rule: z.string().min(1), source: z.string().min(1), url: z.url(), checked: date });
const Rules = z.record(z.string(), Rule);
/** An invalid case: why it is invalid, and which rule (id in `rules`) it breaks. */
const InvalidCase = z.strictObject({ reason: z.string().min(1), breaks: z.string().min(1) });
const InvalidCases = z.record(z.string(), InvalidCase);
const names = z.array(z.string().min(1)).min(3);

const People = z.strictObject({
  country: code,
  names: z.strictObject({ male: names, female: names, last: names }),
  streets: names,
  phone: z.strictObject({
    prefix: z.string().regex(/^\+\d+$/),
    pattern: regex,
    generate: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('in_mobile') }),
      z.strictObject({ kind: z.literal('nanp_fictional'), exchange: z.string().regex(/^\d{3}$/), line_min: z.number().int(), line_max: z.number().int() }),
    ]),
  }),
  email: z.strictObject({ domain: z.string().min(3) }),
  age: z.strictObject({ min_customer: z.number().int(), generate_min: z.number().int(), generate_max: z.number().int() }),
  invalid_cases: InvalidCases,
  rules: Rules,
});

const Places = z.strictObject({
  country: code,
  postal_code: z.strictObject({ label: z.string(), pattern: regex }),
  cities: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        state: z.string().min(1),
        state_code: z.string().min(2),
        area_code: z.string().regex(/^\d{3}$/).optional(),
        areas: z.array(z.strictObject({ postal_code: z.string(), locality: z.string().optional() })).min(1),
      }),
    )
    .min(2),
  rules: Rules,
});

const InIds = z.strictObject({
  country: code,
  pan: z.strictObject({ pattern: regex, entity_types: z.record(z.string().length(1), z.string()), invalid_entity_letters: z.array(z.string().length(1)) }),
  aadhaar: z.strictObject({ length: z.number().int(), first_digit_min: z.number().int(), first_digit_max: z.number().int() }),
  gstin: z.strictObject({ pattern: regex, state_codes: z.record(z.string().regex(/^\d{2}$/), z.string()), invalid_state_codes: z.array(z.string().regex(/^\d{2}$/)) }),
  invalid_cases: z.strictObject({ pan: InvalidCases, aadhaar: InvalidCases, gstin: InvalidCases }),
  rules: Rules,
});

const UsIds = z.strictObject({
  country: code,
  ssn: z.strictObject({ area_max: z.number().int(), never_issued_areas: z.array(z.string().regex(/^\d{3}$/)), never_issued_group: z.string(), never_issued_serial: z.string() }),
  itin: z.strictObject({ first_digit: z.string().length(1), group_ranges: z.array(z.tuple([z.number().int(), z.number().int()])).min(1), invalid_groups: z.array(z.string().regex(/^\d{2}$/)).min(1) }),
  ein: z.strictObject({ prefixes: z.array(z.string().regex(/^\d{2}$/)).min(10), invalid_prefixes: z.array(z.string().regex(/^\d{2}$/)).min(1) }),
  invalid_cases: z.strictObject({ ssn: InvalidCases, itin: InvalidCases, ein: InvalidCases }),
  rules: Rules,
});

const accountLength = z.strictObject({ min_length: z.number().int(), max_length: z.number().int(), default_length: z.tuple([z.number().int(), z.number().int()]) });

const InBank = z.strictObject({
  country: code,
  banks: z.array(z.strictObject({ code: z.string().regex(/^[A-Z]{4}$/), name: z.string(), account_length: z.number().int().optional() })).min(1),
  branches: z.array(z.strictObject({ ifsc: z.string(), bank_code: z.string(), branch: z.string(), city: z.string(), state: z.string() })).min(1),
  unassigned_ifsc: z.array(z.string()).min(1),
  ifsc_pattern: regex,
  account: accountLength,
  upi: z.strictObject({
    pattern: regex,
    handles: z.array(z.strictObject({ handle: z.string().regex(/^[a-z]+$/), psp: z.string(), bank: z.string(), rule: z.string() })).min(1),
    fake_handles: z.array(z.string().regex(/^[a-z]+$/)).min(1),
  }),
  rails: z.strictObject({ account: z.strictObject({ invalid_cases: InvalidCases }), upi: z.strictObject({ invalid_cases: InvalidCases }) }),
  rules: Rules,
});

const UsBank = z.strictObject({
  country: code,
  banks: z.array(z.strictObject({ name: z.string(), ach_routing: z.string().regex(/^\d{9}$/), wire_routing: z.string().regex(/^\d{9}$/) })).min(1),
  routing_prefix_ranges: z.array(z.tuple([z.number().int(), z.number().int()])).min(1),
  unassigned_routing: z.array(z.string().regex(/^\d{9}$/)).min(1),
  account: accountLength,
  rails: z.strictObject({ ach: z.strictObject({ invalid_cases: InvalidCases }), wire: z.strictObject({ invalid_cases: InvalidCases }) }),
  rules: Rules,
});

export type Rule = z.infer<typeof Rule>;
export type InvalidCase = z.infer<typeof InvalidCase>;
export type PeoplePack = z.infer<typeof People>;
export type PlacesPack = z.infer<typeof Places>;
export type InIdsPack = z.infer<typeof InIds>;
export type UsIdsPack = z.infer<typeof UsIds>;
export type InBankPack = z.infer<typeof InBank>;
export type UsBankPack = z.infer<typeof UsBank>;

/** The generators know how to use these two countries. A new country needs schemas and generator code before it can load. */
const SCHEMAS = {
  IN: { ids: InIds, bank: InBank },
  US: { ids: UsIds, bank: UsBank },
} as const;
export type CountryCode = keyof typeof SCHEMAS;
/** The countries StageBank supports: the ones with a schema above, not every folder that happens to sit under packs/. */
export const COUNTRIES = Object.keys(SCHEMAS) as [CountryCode, ...CountryCode[]];

export interface Pack<Ids, Bank> {
  country: CountryCode;
  people: PeoplePack;
  places: PlacesPack;
  ids: Ids;
  bank: Bank;
  /** Every rule from every file of the pack, by id. */
  rules: Record<string, Rule>;
}
export type InPack = Pack<InIdsPack, InBankPack>;
export type UsPack = Pack<UsIdsPack, UsBankPack>;

function readJson(country: string, file: string): unknown {
  return JSON.parse(readFileSync(new URL(`${country.toLowerCase()}/${file}.json`, PACKS_DIR), 'utf8'));
}

function parse<T extends z.ZodType>(schema: T, country: string, file: string): z.infer<T> {
  const result = schema.safeParse(readJson(country, file));
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new Error(`packs/${country.toLowerCase()}/${file}.json is not valid: ${issues}`);
  }
  return result.data;
}

/** Load and fully check the pack in packs/<country>/. Throws with the file and field when something is wrong. */
export function loadPack(country: string): InPack | UsPack {
  const cc = country.toUpperCase();
  if (!(cc in SCHEMAS)) throw new Error(`packs/${country.toLowerCase()}: no schema for country ${cc}. Add one in src/packs.ts together with its generators.`);
  const c = cc as CountryCode;
  const people = parse(People, c, 'people');
  const places = parse(Places, c, 'places');
  const ids = parse(SCHEMAS[c].ids, c, 'ids');
  const bank = parse(SCHEMAS[c].bank, c, 'bank');

  const rules: Record<string, Rule> = {};
  for (const [file, data] of Object.entries({ people, places, ids, bank })) {
    if (data.country !== c) throw new Error(`packs/${c.toLowerCase()}/${file}.json: country is ${data.country}, expected ${c}`);
    for (const [id, rule] of Object.entries(data.rules)) {
      if (rules[id]) throw new Error(`packs/${c.toLowerCase()}/${file}.json: rule ${id} is defined twice`);
      rules[id] = rule;
    }
  }
  crossCheck(c, { people, places, ids, bank } as Pack<never, never>, rules);
  return { country: c, people, places, ids, bank, rules } as InPack | UsPack;
}

// Checks that span fields and files: every rule reference resolves, every real identifier is well formed.
function crossCheck(c: CountryCode, pack: { people: PeoplePack; places: PlacesPack; ids: InIdsPack | UsIdsPack; bank: InBankPack | UsBankPack }, rules: Record<string, Rule>) {
  const fail = (m: string) => {
    throw new Error(`packs/${c.toLowerCase()}: ${m}`);
  };
  const needRule = (id: string, where: string) => {
    if (!rules[id]) fail(`${where} refers to rule ${id}, which is not defined`);
  };

  for (const [name, k] of Object.entries(pack.people.invalid_cases)) needRule(k.breaks, `people invalid case ${name}`);
  const nested = [...Object.values(pack.ids.invalid_cases), ...Object.values(pack.bank.rails).map((r) => r.invalid_cases)];
  for (const group of nested) for (const [name, k] of Object.entries(group)) needRule(k.breaks, `invalid case ${name}`);

  const postalPattern = new RegExp(pack.places.postal_code.pattern);
  const seen = new Set<string>();
  for (const city of pack.places.cities) {
    for (const { postal_code } of city.areas) {
      if (!postalPattern.test(postal_code)) fail(`${city.name}: ${postal_code} does not match the postal code pattern`);
      if (seen.has(postal_code)) fail(`${postal_code} is listed twice`);
      seen.add(postal_code);
    }
  }
  const cityNames = pack.places.cities.map((x) => x.name);
  if (new Set(cityNames).size !== cityNames.length) fail('a city is listed twice');
  if (pack.people.age.generate_min < pack.people.age.min_customer) fail('generated ages must be at least the minimum customer age');

  if (c === 'IN') {
    const bank = pack.bank as InBankPack;
    const ifscPattern = new RegExp(bank.ifsc_pattern);
    const bankCodes = new Set(bank.banks.map((b) => b.code));
    const listed = new Set<string>();
    for (const b of bank.branches) {
      if (!ifscPattern.test(b.ifsc)) fail(`IFSC ${b.ifsc} does not match the IFSC pattern`);
      if (!b.ifsc.startsWith(b.bank_code) || !bankCodes.has(b.bank_code)) fail(`IFSC ${b.ifsc} does not belong to a listed bank`);
      if (listed.has(b.ifsc)) fail(`IFSC ${b.ifsc} is listed twice`);
      listed.add(b.ifsc);
    }
    for (const u of bank.unassigned_ifsc) {
      if (!ifscPattern.test(u) || !bankCodes.has(u.slice(0, 4))) fail(`unassigned IFSC ${u} must have a valid format and a listed bank code`);
      if (listed.has(u)) fail(`IFSC ${u} is both listed and unassigned`);
    }
    for (const h of bank.upi.handles) needRule(h.rule, `UPI handle ${h.handle}`);
    for (const f of bank.upi.fake_handles) if (bank.upi.handles.some((h) => h.handle === f)) fail(`fake handle ${f} is also a real handle`);
  } else {
    const bank = pack.bank as UsBankPack;
    const real = new Set(bank.banks.flatMap((b) => [b.ach_routing, b.wire_routing]));
    for (const r of real) if (!abaChecksumValid(r)) fail(`routing number ${r} fails the ABA checksum`);
    for (const u of bank.unassigned_routing) {
      if (!abaChecksumValid(u)) fail(`unassigned routing number ${u} must pass the ABA checksum`);
      if (real.has(u)) fail(`routing number ${u} is both listed and unassigned`);
    }
  }
}

const cache = new Map<string, InPack | UsPack>();

/** Folders under packs/, such as ['IN', 'US']. The pack test checks that each one is a supported country that loads. */
export function packCountries(): string[] {
  return readdirSync(PACKS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name.toUpperCase())
    .sort();
}

export function getPack(country: string): InPack | UsPack {
  const cc = country.toUpperCase();
  if (!(COUNTRIES as readonly string[]).includes(cc)) throw new ToolError(`Country ${country} is not supported yet. Supported: ${COUNTRIES.join(', ')}`);
  let pack = cache.get(cc);
  if (!pack) cache.set(cc, (pack = loadPack(cc)));
  return pack;
}
export const inPack = () => getPack('IN') as InPack;
export const usPack = () => getPack('US') as UsPack;

/** The rule entries behind a list of rule ids, ready to attach to generated data as `sources`. */
export function sourcesFor(pack: { rules: Record<string, Rule> }, ids: string[]) {
  return [...new Set(ids)].map((id) => {
    const r = pack.rules[id];
    if (!r) throw new Error(`unknown rule ${id}`);
    return { id, ...r };
  });
}
