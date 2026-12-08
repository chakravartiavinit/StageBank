// Test personas whose fields agree with each other: name, email, phone, DOB, PAN and an
// address whose pincode belongs to its city. Every persona is synthetic and marked test: true.
import { ToolError } from './tools/tool.ts';

const FIRST = {
  male: ['Aarav', 'Vihaan', 'Arjun', 'Rohan', 'Kabir', 'Ishaan', 'Aditya', 'Siddharth', 'Rahul', 'Karthik'],
  female: ['Ananya', 'Diya', 'Saanvi', 'Isha', 'Priya', 'Meera', 'Kavya', 'Nisha', 'Riya', 'Lakshmi'],
};
const LAST = ['Sharma', 'Iyer', 'Patel', 'Reddy', 'Nair', 'Gupta', 'Mehta', 'Rao', 'Banerjee', 'Kulkarni', 'Singh', 'Menon'];
const STREETS = ['Station Road', 'Temple Street', 'Lake View Road', 'Main Road', 'Church Street', 'Park Avenue'];

// Sample of real pincodes and localities. Source: India Post pincode directory.
// ponytail: hand-picked sample, replace with the full India Post dataset in v1.
const CITY_DATA: Record<string, { state: string; areas: [string, string][] }> = {
  Mumbai: { state: 'Maharashtra', areas: [['400001', 'Fort'], ['400050', 'Bandra West'], ['400076', 'Powai']] },
  Pune: { state: 'Maharashtra', areas: [['411001', 'Camp'], ['411038', 'Kothrud'], ['411014', 'Viman Nagar']] },
  Bengaluru: { state: 'Karnataka', areas: [['560001', 'MG Road'], ['560034', 'Koramangala'], ['560038', 'Indiranagar']] },
  Delhi: { state: 'Delhi', areas: [['110001', 'Connaught Place'], ['110017', 'Saket'], ['110024', 'Lajpat Nagar']] },
  Chennai: { state: 'Tamil Nadu', areas: [['600001', 'Parrys'], ['600017', 'T Nagar'], ['600020', 'Adyar']] },
  Hyderabad: { state: 'Telangana', areas: [['500001', 'Abids'], ['500034', 'Banjara Hills'], ['500081', 'Madhapur']] },
  Kolkata: { state: 'West Bengal', areas: [['700001', 'BBD Bagh'], ['700019', 'Ballygunge'], ['700091', 'Salt Lake']] },
};
export const CITIES = Object.keys(CITY_DATA) as [string, ...string[]];

export const INVALID_CASES: Record<string, string> = {
  dob_under_18: 'Customer is under 18 today',
  pincode_city_mismatch: 'Pincode belongs to a different city',
  phone_wrong_length: 'Indian mobile number has 9 digits instead of 10',
  pan_bad_format: 'PAN does not match AAAAA9999A',
  email_no_tld: 'Email domain has no top-level domain',
};

const SOURCES = [
  { rule: 'IN pincode belongs to city', source: 'India Post pincode directory', url: 'https://www.indiapost.gov.in' },
  { rule: 'IN mobile: +91 then 10 digits starting 6-9', source: 'National Numbering Plan, Department of Telecommunications', url: 'https://dot.gov.in' },
  { rule: 'PAN: 5 letters, 4 digits, 1 letter; 4th letter P for individuals; 5th letter is the surname initial', source: 'Income Tax Department', url: 'https://www.incometaxindia.gov.in' },
  { rule: 'Email uses example.com, reserved so it never reaches a real inbox', source: 'RFC 2606', url: 'https://www.rfc-editor.org/rfc/rfc2606' },
];

// mulberry32: small seeded PRNG so the same seed always gives the same persona.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

export interface PersonaOptions {
  country?: string;
  city?: string;
  seed?: number;
  invalid?: string;
  today?: Date;
}

export function persona({ country = 'IN', city, seed, invalid, today = new Date() }: PersonaOptions = {}) {
  if (country !== 'IN') throw new ToolError(`Country ${country} is not supported yet. Supported: IN`);
  if (city && !CITY_DATA[city]) throw new ToolError(`Unknown city ${city}. Supported: ${CITIES.join(', ')}`);
  if (invalid && !INVALID_CASES[invalid]) throw new ToolError(`Unknown invalid case ${invalid}. Supported: ${Object.keys(INVALID_CASES).join(', ')}`);

  seed ??= Math.floor(Math.random() * 2 ** 31);
  const r = rng(seed);
  const pick = <T>(list: T[]): T => list[Math.floor(r() * list.length)];
  const digits = (n: number) => Array.from({ length: n }, () => Math.floor(r() * 10)).join('');
  const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(65 + Math.floor(r() * 26))).join('');

  const gender: 'male' | 'female' = r() < 0.5 ? 'male' : 'female';
  const first = pick(FIRST[gender]);
  const last = pick(LAST);
  const cityName = city ?? pick(CITIES);
  const { state, areas } = CITY_DATA[cityName];
  const [pincode, locality] = pick(areas);

  const age = 21 + Math.floor(r() * 40);
  const dob = new Date(Date.UTC(today.getUTCFullYear() - age, Math.floor(r() * 12), 1 + Math.floor(r() * 28)));

  const p = {
    test: true,
    country: 'IN',
    seed,
    expect: 'valid' as 'valid' | 'invalid',
    invalid_case: undefined as string | undefined,
    reason: undefined as string | undefined,
    name: { first, last, full: `${first} ${last}` },
    gender,
    dob: iso(dob),
    email: `${first}.${last}.${digits(4)}@example.com`.toLowerCase(),
    phone: `+91${6 + Math.floor(r() * 4)}${digits(9)}`,
    // Format-valid only: the final check letter's algorithm is not published.
    pan: `${letters(3)}P${last[0]}${digits(4)}${letters(1)}`,
    address: {
      line1: `${1 + Math.floor(r() * 300)}, ${pick(STREETS)}`,
      line2: locality,
      city: cityName,
      state,
      pincode,
      country: 'IN',
    },
    sources: SOURCES,
  };

  if (invalid) {
    p.expect = 'invalid';
    p.invalid_case = invalid;
    p.reason = INVALID_CASES[invalid];
    if (invalid === 'dob_under_18') p.dob = iso(new Date(Date.UTC(today.getUTCFullYear() - 17, today.getUTCMonth(), today.getUTCDate())));
    if (invalid === 'pincode_city_mismatch') {
      const other = CITIES.find((c) => c !== cityName)!;
      p.address.pincode = CITY_DATA[other].areas[0][0];
    }
    if (invalid === 'phone_wrong_length') p.phone = p.phone.slice(0, -1);
    if (invalid === 'pan_bad_format') p.pan = p.pan.slice(0, 5) + p.pan.slice(6);
    if (invalid === 'email_no_tld') p.email = p.email.replace('@example.com', '@example');
  }
  return p;
}
