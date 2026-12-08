// Bank details. The routing parts (IFSC, UPI handle, ABA routing number) are real and come from the pack;
// account numbers and holder names are synthetic.
import { getPack, sourcesFor, type InPack, type UsPack } from './packs.ts';
import { makeRng, randomSeed, type Rng } from './rng.ts';
import { ToolError } from './tools/tool.ts';

export const RAILS = { IN: ['account', 'upi'], US: ['ach', 'wire'] } as const;
export const ALL_RAILS = [...RAILS.IN, ...RAILS.US] as const;

const RAIL_RULES: Record<string, string[]> = {
  account: ['ifsc_format', 'ifsc_known_branch', 'account_number_length', 'account_length_bank'],
  upi: ['upi_format', 'upi_known_handle'],
  ach: ['aba_format', 'aba_checksum', 'aba_assigned', 'aba_assigned_ach', 'account_number_length'],
  wire: ['aba_format', 'aba_checksum', 'aba_assigned', 'aba_assigned_wire', 'account_number_length'],
};

export function bankInvalidCases(country: string, rail: string) {
  const pack = getPack(country);
  const rails = pack.bank.rails as Record<string, { invalid_cases: Record<string, { reason: string; breaks: string }> }>;
  return rails[rail]?.invalid_cases ?? {};
}

const digitsNoLeadingZero = (r: Rng, n: number) => String(r.int(1, 9)) + r.digits(n - 1);
const holder = (r: Rng, pack: InPack | UsPack) => `${r.pick(r.next() < 0.5 ? pack.people.names.male : pack.people.names.female)} ${r.pick(pack.people.names.last)}`;

export interface BankOptions {
  country: string;
  rail: string;
  seed?: number;
  invalid?: string;
}

type Details = Record<string, string | null>;

function indiaAccount(r: Rng, pack: InPack, invalid?: string): Details {
  const bank = pack.bank;
  const branch = r.pick(bank.branches);
  const info = bank.banks.find((b) => b.code === branch.bank_code)!;
  const len = info.account_length ?? r.int(...bank.account.default_length);
  let ifsc = branch.ifsc;
  let branchName: string | null = branch.branch;
  let bankName = info.name;
  let account = digitsNoLeadingZero(r, len);

  if (invalid === 'ifsc_bad_format') ifsc = ifsc.slice(0, 4) + '1' + ifsc.slice(5);
  if (invalid === 'ifsc_unknown_branch') {
    ifsc = r.pick(bank.unassigned_ifsc);
    bankName = bank.banks.find((b) => b.code === ifsc.slice(0, 4))!.name;
    branchName = null;
  }
  if (invalid === 'account_too_short') account = digitsNoLeadingZero(r, r.int(5, bank.account.min_length - 1));
  if (invalid === 'account_too_long') account = digitsNoLeadingZero(r, r.int(bank.account.max_length + 1, bank.account.max_length + 4));
  return { account_number: account, ifsc, bank_name: bankName, branch: branchName, account_holder: holder(r, pack) };
}

function indiaUpi(r: Rng, pack: InPack, invalid?: string): Details {
  const upi = pack.bank.upi;
  const handle = r.pick(upi.handles);
  const first = r.pick(pack.people.names.male.concat(pack.people.names.female)).toLowerCase();
  const last = r.pick(pack.people.names.last).toLowerCase();
  const user = `${first}.${last}${r.int(1, 99)}`;
  let vpa = `${user}@${handle.handle}`;
  let psp = handle.handle;
  let app: string | null = handle.psp;
  if (invalid === 'upi_bad_format') vpa = `${user}${handle.handle}`; // no @
  if (invalid === 'upi_unknown_handle') {
    psp = r.pick(upi.fake_handles);
    vpa = `${user}@${psp}`;
    app = null;
  }
  return { vpa, psp, app, account_holder: `${first[0].toUpperCase()}${first.slice(1)} ${last[0].toUpperCase()}${last.slice(1)}` };
}

function usAccount(r: Rng, pack: UsPack, rail: 'ach' | 'wire', invalid?: string): Details {
  const bank = pack.bank;
  const b = r.pick(bank.banks);
  let routing = rail === 'ach' ? b.ach_routing : b.wire_routing;
  let bankName: string | null = b.name;
  let account = digitsNoLeadingZero(r, r.int(...bank.account.default_length));

  if (invalid === 'aba_bad_format') routing = routing.slice(0, 8);
  if (invalid === 'aba_bad_checksum') routing = routing.slice(0, 8) + ((+routing[8] + r.int(1, 9)) % 10);
  if (invalid === 'aba_unknown') {
    routing = r.pick(bank.unassigned_routing);
    bankName = null;
  }
  if (invalid === 'account_too_short') account = digitsNoLeadingZero(r, r.int(1, bank.account.min_length - 1));
  if (invalid === 'account_too_long') account = digitsNoLeadingZero(r, r.int(bank.account.max_length + 1, bank.account.max_length + 3));
  return { routing_number: routing, account_number: account, account_type: r.next() < 0.7 ? 'checking' : 'savings', bank_name: bankName, account_holder: holder(r, pack) };
}

export function bank({ country, rail, seed, invalid }: BankOptions) {
  const pack = getPack(country);
  const supported: readonly string[] = RAILS[pack.country];
  if (!supported.includes(rail)) throw new ToolError(`Rail ${rail} is not available for ${pack.country}. Supported: ${supported.join(', ')}`);
  const cases = bankInvalidCases(pack.country, rail);
  if (invalid && !cases[invalid]) throw new ToolError(`Unknown invalid case ${invalid} for ${pack.country} ${rail}. Supported: ${Object.keys(cases).join(', ')}`);

  seed ??= randomSeed();
  const r = makeRng(seed);
  let details: Details;
  if (pack.country === 'IN') details = rail === 'account' ? indiaAccount(r, pack as InPack, invalid) : indiaUpi(r, pack as InPack, invalid);
  else details = usAccount(r, pack as UsPack, rail as 'ach' | 'wire', invalid);

  const handleRule = pack.country === 'IN' && rail === 'upi' ? (pack as InPack).bank.upi.handles.find((h) => h.handle === details.psp)?.rule : undefined;
  const ruleIds = [...RAIL_RULES[rail], ...(handleRule ? [handleRule] : []), ...(invalid ? [cases[invalid].breaks] : [])];
  return {
    test: true,
    country: pack.country,
    rail,
    seed,
    expect: invalid ? ('invalid' as const) : ('valid' as const),
    ...(invalid ? { invalid_case: invalid, reason: cases[invalid].reason } : {}),
    details,
    sources: sourcesFor(pack, ruleIds),
  };
}
