// A mixed batch: `count` valid items followed by one item for every invalid case, so one call covers
// the happy path and every rejection path of a generator.
import { bank, bankInvalidCases, RAILS } from './bank.ts';
import { kycIds, invalidCasesFor, KYC_TYPES } from './kyc.ts';
import { getPack } from './packs.ts';
import { persona } from './persona.ts';
import { randomSeed } from './rng.ts';
import { ToolError } from './tools/tool.ts';

export const GENERATORS = ['persona', 'kyc_ids', 'bank'] as const;
export const MAX_COUNT = 50;

export interface CasesOptions {
  generator: string;
  country: string;
  rail?: string;
  type?: string;
  count?: number;
  seed?: number;
  today?: Date;
}

export function cases({ generator, country, rail, type, count = 3, seed, today }: CasesOptions) {
  const pack = getPack(country);
  const cc = pack.country;
  if (!Number.isInteger(count) || count < 0 || count > MAX_COUNT) throw new ToolError(`count must be a whole number from 0 to ${MAX_COUNT}`);
  seed ??= randomSeed();
  // Each item gets its own seed, so every item is reproducible with the plain generator.
  const s = (i: number) => (seed! + i) >>> 0;

  let make: (seed: number, invalid?: string) => unknown;
  let invalidNames: string[];
  if (generator === 'persona') {
    make = (sd, invalid) => persona({ country: cc, seed: sd, invalid, today });
    invalidNames = Object.keys(pack.people.invalid_cases);
  } else if (generator === 'kyc_ids') {
    if (!type) throw new ToolError(`kyc_ids needs type. Supported for ${cc}: ${KYC_TYPES[cc].join(', ')}`);
    if (rail) throw new ToolError('kyc_ids takes type, not rail');
    invalidNames = Object.keys(invalidCasesFor(cc, type));
    if (!invalidNames.length) throw new ToolError(`Type ${type} is not available for ${cc}. Supported: ${KYC_TYPES[cc].join(', ')}`);
    make = (sd, invalid) => kycIds({ country: cc, type, seed: sd, invalid });
  } else if (generator === 'bank') {
    if (!rail) throw new ToolError(`bank needs rail. Supported for ${cc}: ${RAILS[cc].join(', ')}`);
    if (type) throw new ToolError('bank takes rail, not type');
    invalidNames = Object.keys(bankInvalidCases(cc, rail));
    if (!invalidNames.length) throw new ToolError(`Rail ${rail} is not available for ${cc}. Supported: ${RAILS[cc].join(', ')}`);
    make = (sd, invalid) => bank({ country: cc, rail, seed: sd, invalid });
  } else {
    throw new ToolError(`Unknown generator ${generator}. Supported: ${GENERATORS.join(', ')}`);
  }

  const out: unknown[] = [];
  for (let i = 0; i < count; i++) out.push(make(s(i)));
  invalidNames.forEach((name, i) => out.push(make(s(count + i), name)));
  return out;
}
