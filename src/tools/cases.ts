import { z } from 'zod';
import { ALL_RAILS } from '../bank.ts';
import { cases, GENERATORS, MAX_COUNT } from '../cases.ts';
import { ALL_KYC_TYPES } from '../kyc.ts';
import { COUNTRIES } from '../packs.ts';
import { defineTool } from './tool.ts';

export default [
  defineTool({
    name: 'cases',
    title: 'Generate a mixed batch of valid and invalid data',
    description:
      'Returns an array with `count` valid items followed by one item for every invalid case of a generator, each marked `expect: valid` or `invalid` with its `invalid_case` and `reason`. ' +
      'Use it to run one request through the happy path and every rejection path in a single batch: send each item, then check the API accepted the valid ones and rejected each invalid one for the stated reason. ' +
      'Examples: {generator:"bank", country:"IN", rail:"account"}, {generator:"kyc_ids", country:"US", type:"ssn"}, {generator:"persona", country:"IN"}.',
    input: {
      generator: z.enum(GENERATORS).describe('persona, kyc_ids (needs `type`) or bank (needs `rail`).'),
      country: z.enum(COUNTRIES).describe('IN or US.'),
      rail: z.enum(ALL_RAILS).optional().describe('For bank: IN account or upi; US ach or wire.'),
      type: z.enum(ALL_KYC_TYPES).optional().describe('For kyc_ids: IN pan, aadhaar, gstin; US ssn, itin, ein.'),
      count: z.number().int().min(0).max(MAX_COUNT).default(3).describe('How many valid items to include. Default 3.'),
      seed: z.number().int().optional().describe('Same seed gives the same batch. Omit for a random one.'),
    },
    run(args, ctx) {
      const out = cases(args);
      ctx.entity('cases', `${args.generator} ${args.country} ${args.rail ?? args.type ?? ''}`.trim(), out);
      return out;
    },
  }),
];
