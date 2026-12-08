// Check a value against the same pack rules the generators use. Each check carries the rule id, so
// "this value fails ifsc_format" matches the `invalid_case` that produced it.
import { abaChecksumValid, gstinCheckChar, verhoeffValid } from './algo.ts';
import { getPack, inPack, usPack, type InPack, type UsPack } from './packs.ts';
import { ToolError } from './tools/tool.ts';

export const KINDS = ['ifsc', 'upi', 'pan', 'aadhaar', 'gstin', 'pincode', 'aba', 'ssn', 'itin', 'ein', 'zip', 'phone', 'account_number'] as const;
export type Kind = (typeof KINDS)[number];

/** Kinds tied to one country. `phone` and `account_number` need a country (phone can be read from +91 or +1). */
const KIND_COUNTRY: Partial<Record<Kind, 'IN' | 'US'>> = {
  ifsc: 'IN', upi: 'IN', pan: 'IN', aadhaar: 'IN', gstin: 'IN', pincode: 'IN',
  aba: 'US', ssn: 'US', itin: 'US', ein: 'US', zip: 'US',
};

export interface Check {
  rule: string;
  ok: boolean;
  reason?: string;
  /** Set when the value could not be confirmed against the bundled sample (still ok). */
  note?: string;
  source: string;
  url: string;
  checked: string;
}

export interface ValidateResult {
  kind: Kind;
  country: string;
  value: string;
  valid: boolean;
  /** False when a lookup (IFSC branch, UPI handle, routing number) was not in the bundled sample, so only its format was checked. */
  confirmed: boolean;
  checks: Check[];
  /** What the pack knows about the value (city and state of a pincode, bank of an IFSC...). */
  info?: Record<string, string>;
}

type Pack = InPack | UsPack;

class Run {
  checks: Check[] = [];
  confirmed = true;
  info: Record<string, string> | undefined;
  pack: Pack;
  constructor(pack: Pack) {
    this.pack = pack;
  }
  add(rule: string, ok: boolean, reason?: string, note?: string): boolean {
    const r = this.pack.rules[rule];
    if (!r) throw new Error(`rule ${rule} missing from the ${this.pack.country} pack`);
    if (note) this.confirmed = false;
    this.checks.push({ rule, ok, ...(ok ? {} : { reason }), ...(note ? { note } : {}), source: r.source, url: r.url, checked: r.checked });
    return ok;
  }
}

const inRange = (n: number, ranges: readonly (readonly [number, number])[]) => ranges.some(([lo, hi]) => n >= lo && n <= hi);

function ifsc(run: Run, v: string, pack: InPack) {
  const b = pack.bank;
  if (!run.add('ifsc_format', new RegExp(b.ifsc_pattern).test(v), 'IFSC must be 4 capital letters, the digit 0, then 6 letters or digits')) return;
  const branch = b.branches.find((x) => x.ifsc === v);
  if (branch) {
    run.add('ifsc_known_branch', true);
    run.info = { bank: b.banks.find((x) => x.code === branch.bank_code)!.name, branch: branch.branch, city: branch.city, state: branch.state };
  } else if (b.unassigned_ifsc.includes(v)) run.add('ifsc_known_branch', false, 'No branch has this IFSC in the RBI NEFT/RTGS lists');
  else run.add('ifsc_known_branch', true, undefined, 'Not in the bundled sample of branches, so only the format was checked');
}

function upi(run: Run, v: string, pack: InPack) {
  const u = pack.bank.upi;
  if (!run.add('upi_format', new RegExp(u.pattern).test(v), 'A UPI ID looks like name@handle: letters, digits, dot, hyphen or underscore, one @, then the PSP handle')) return;
  const handle = v.split('@')[1].toLowerCase();
  const known = u.handles.find((h) => h.handle === handle);
  if (known) {
    run.add('upi_known_handle', true);
    run.info = { handle: known.handle, app: known.psp, psp_bank: known.bank };
  } else if (u.fake_handles.includes(handle)) run.add('upi_known_handle', false, `@${handle} is not a UPI PSP handle`);
  else run.add('upi_known_handle', true, undefined, `@${handle} is not in the bundled list of handles, so only the format was checked`);
}

function pan(run: Run, v: string, pack: InPack) {
  if (!run.add('pan_format', new RegExp(pack.ids.pan.pattern).test(v), 'PAN must be 5 capital letters, 4 digits, 1 capital letter')) return;
  const type = pack.ids.pan.entity_types[v[3]];
  run.add('pan_entity_type', !!type, `4th character ${v[3]} is not a holder type (${Object.keys(pack.ids.pan.entity_types).join(', ')})`);
  if (type) run.info = { holder_type: type };
}

function aadhaar(run: Run, raw: string) {
  const v = raw.replace(/\s/g, '');
  if (!run.add('aadhaar_format', /^\d{12}$/.test(v), 'Aadhaar must be exactly 12 digits')) return;
  const ids = inPack().ids.aadhaar;
  run.add('aadhaar_first_digit', +v[0] >= ids.first_digit_min && +v[0] <= ids.first_digit_max, `Aadhaar never starts with ${v[0]}`);
  run.add('aadhaar_checksum', verhoeffValid(v), 'The last digit is not the Verhoeff check digit of the first 11');
}

function gstin(run: Run, v: string, pack: InPack) {
  if (!run.add('gstin_format', new RegExp(pack.ids.gstin.pattern).test(v), 'GSTIN must be 15 characters: 2 digits, PAN, entity number, Z, check character')) return;
  const state = pack.ids.gstin.state_codes[v.slice(0, 2)];
  run.add('gstin_state_code', !!state, `${v.slice(0, 2)} is not a GST state code`);
  const holder = pack.ids.pan.entity_types[v[5]];
  run.add('gstin_embedded_pan', !!holder, `The PAN inside the GSTIN has holder type ${v[5]}, which does not exist`);
  run.add('gstin_checksum', gstinCheckChar(v.slice(0, 14)) === v[14], `The check character should be ${gstinCheckChar(v.slice(0, 14))}`);
  if (state) run.info = { state };
}

function pincode(run: Run, v: string, pack: InPack) {
  if (!run.add('pincode_format', new RegExp(pack.places.postal_code.pattern).test(v), 'Pincode must be 6 digits and not start with 0')) return;
  postalInfo(run, v, pack);
}

function postalInfo(run: Run, v: string, pack: Pack) {
  for (const c of pack.places.cities) {
    const area = c.areas.find((a) => a.postal_code === v);
    if (area) run.info = { city: c.name, state: c.state, ...(area.locality ? { locality: area.locality } : {}) };
  }
}

function aba(run: Run, v: string, pack: UsPack) {
  const b = pack.bank;
  const formatOk = /^\d{9}$/.test(v) && inRange(+v.slice(0, 2), b.routing_prefix_ranges);
  if (!run.add('aba_format', formatOk, 'A routing number is 9 digits and starts with 00-12, 21-32, 61-72 or 80')) return;
  run.add('aba_checksum', abaChecksumValid(v), 'Fails the 3-7-1 checksum');
  const bank = b.banks.find((x) => x.ach_routing === v || x.wire_routing === v);
  if (bank) {
    run.add('aba_assigned', true);
    run.info = { bank: bank.name };
  } else if (b.unassigned_routing.includes(v)) run.add('aba_assigned', false, 'Not listed in the Federal Reserve FedACH or Fedwire directories');
  else run.add('aba_assigned', true, undefined, 'Not in the bundled sample of banks, so only the format and checksum were checked');
}

function ssn(run: Run, v: string) {
  if (!run.add('ssn_format', /^\d{3}-?\d{2}-?\d{4}$/.test(v), 'SSN must be 9 digits, written 123-45-6789')) return;
  const d = v.replace(/-/g, '');
  const ids = usPack().ids.ssn;
  run.add('ssn_area', !ids.never_issued_areas.includes(d.slice(0, 3)) && +d.slice(0, 3) <= ids.area_max, `Area number ${d.slice(0, 3)} is never issued`);
  run.add('ssn_group', d.slice(3, 5) !== ids.never_issued_group, 'Group number 00 is never issued');
  run.add('ssn_serial', d.slice(5) !== ids.never_issued_serial, 'Serial number 0000 is never issued');
}

function itin(run: Run, v: string, pack: UsPack) {
  if (!run.add('itin_format', /^9\d{2}-?\d{2}-?\d{4}$/.test(v), 'ITIN must be 9 digits starting with 9, written 9XX-XX-XXXX')) return;
  const group = +v.replace(/-/g, '').slice(3, 5);
  run.add('itin_group', inRange(group, pack.ids.itin.group_ranges), `Fourth and fifth digits ${String(group).padStart(2, '0')} are outside 50-65, 70-88, 90-92, 94-99`);
}

function ein(run: Run, v: string, pack: UsPack) {
  if (!run.add('ein_format', /^\d{2}-?\d{7}$/.test(v), 'EIN must be 9 digits, written 12-3456789')) return;
  const prefix = v.slice(0, 2);
  run.add('ein_prefix', pack.ids.ein.prefixes.includes(prefix), `${prefix} is not a prefix the IRS assigns`);
}

function zip(run: Run, v: string, pack: UsPack) {
  if (!run.add('zip_format', new RegExp(pack.places.postal_code.pattern).test(v), 'ZIP must be 5 digits, or 5 digits, a hyphen and 4 digits')) return;
  postalInfo(run, v.slice(0, 5), pack);
}

function phone(run: Run, v: string, pack: Pack) {
  const nice = pack.country === 'IN' ? '+91 followed by 10 digits starting 6-9' : '+1, then area code, exchange and 4 digits (area code and exchange start with 2-9)';
  run.add('phone_format', new RegExp(pack.people.phone.pattern).test(v), `Phone must be E.164: ${nice}`);
}

function accountNumber(run: Run, v: string, pack: Pack) {
  const { min_length, max_length } = pack.bank.account;
  const ok = /^\d+$/.test(v) && v.length >= min_length && v.length <= max_length;
  run.add('account_number_length', ok, `Account number must be ${min_length} to ${max_length} digits`);
}

export function validate({ kind, value, country }: { kind: string; value: string; country?: string }): ValidateResult {
  if (!(KINDS as readonly string[]).includes(kind)) throw new ToolError(`Unknown kind ${kind}. Supported: ${KINDS.join(', ')}`);
  const k = kind as Kind;
  let cc = country?.toUpperCase();
  const home = KIND_COUNTRY[k];
  if (home && cc && cc !== home) throw new ToolError(`${kind} is a ${home} identifier; got country ${country}`);
  cc ??= home;
  if (!cc && k === 'phone') cc = value.startsWith('+91') ? 'IN' : value.startsWith('+1') ? 'US' : undefined;
  if (!cc) throw new ToolError(`Pass country (IN or US) to validate a ${kind}`);
  const pack = getPack(cc);
  const v = String(value).trim();
  const run = new Run(pack);

  switch (k) {
    case 'ifsc': ifsc(run, v, pack as InPack); break;
    case 'upi': upi(run, v, pack as InPack); break;
    case 'pan': pan(run, v, pack as InPack); break;
    case 'aadhaar': aadhaar(run, v); break;
    case 'gstin': gstin(run, v, pack as InPack); break;
    case 'pincode': pincode(run, v, pack as InPack); break;
    case 'aba': aba(run, v, pack as UsPack); break;
    case 'ssn': ssn(run, v); break;
    case 'itin': itin(run, v, pack as UsPack); break;
    case 'ein': ein(run, v, pack as UsPack); break;
    case 'zip': zip(run, v, pack as UsPack); break;
    case 'phone': phone(run, v, pack); break;
    case 'account_number': accountNumber(run, v, pack); break;
  }
  const valid = run.checks.every((c) => c.ok);
  return { kind: k, country: pack.country, value: v, valid, confirmed: valid && run.confirmed, checks: run.checks, ...(run.info ? { info: run.info } : {}) };
}
