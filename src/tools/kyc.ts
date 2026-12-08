import { z } from 'zod';
import { kycIds } from '../kyc.ts';
import { COUNTRIES } from '../packs.ts';
import { defineTool } from './tool.ts';

export default [
  defineTool({
    name: 'kyc_ids',
    title: 'Generate a national ID number',
    description:
      'Returns one national ID number with a correct format and check digits: IN pan, aadhaar (Verhoeff check digit), gstin (state code, PAN, check character); US ssn (never-issued areas excluded), itin (valid group ranges), ein (IRS prefixes). ' +
      'Use it for KYC and KYB payloads when you need an ID on its own; use `persona` instead when the PAN or SSN must belong to a customer. ' +
      'Pass `invalid` to get a number that breaks exactly one rule, with a `reason`. ' +
      'Invalid cases: pan: pan_bad_format, pan_bad_entity_type. aadhaar: aadhaar_wrong_length, aadhaar_bad_first_digit, aadhaar_bad_checksum. gstin: gstin_bad_format, gstin_bad_state_code, gstin_bad_pan, gstin_bad_checksum. ' +
      'ssn: ssn_bad_format, ssn_area_000, ssn_area_666, ssn_area_9xx, ssn_group_00, ssn_serial_0000. itin: itin_bad_format, itin_not_9xx, itin_bad_group. ein: ein_bad_format, ein_bad_prefix. ' +
      'Valid numbers are well formed but not reserved, so one may belong to a real person; they are for test systems only. Use `validate` to check any value.',
    input: {
      country: z.enum(COUNTRIES).describe('IN or US.'),
      type: z.enum(['pan', 'aadhaar', 'gstin', 'ssn', 'itin', 'ein']).describe('IN: pan, aadhaar, gstin. US: ssn, itin, ein.'),
      seed: z.number().int().optional().describe('Same seed gives the same number. Omit for a random one.'),
      invalid: z.string().optional().describe('Name of the rule to break, for example aadhaar_bad_checksum. An unknown name lists the choices for that type.'),
    },
    run(args, ctx) {
      const out = kycIds(args);
      ctx.entity('kyc_id', `${out.country} ${out.type} ${out.value}`, out);
      return out;
    },
  }),
];
