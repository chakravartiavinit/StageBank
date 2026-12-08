import { z } from 'zod';
import { persona } from '../persona.ts';
import { COUNTRIES } from '../packs.ts';
import { defineTool } from './tool.ts';

export default [
  defineTool({
    name: 'persona',
    title: 'Generate a test persona',
    description:
      'Returns one synthetic customer whose fields agree with each other: name, gender (M or F), date of birth (adult), email on example.com, phone in E.164, ' +
      'an address whose real postal code belongs to its city and state, and a national ID in `ids` (`ids.pan` for IN, `ids.ssn` for US). ' +
      'Use it to fill create-customer and KYC request payloads, and as the starting point for any flow. ' +
      'Pass `invalid` to get a persona with exactly one broken field and a `reason`, to test rejection paths: ' +
      'IN: dob_under_18, pincode_city_mismatch, phone_wrong_length, pan_bad_format, email_no_tld. ' +
      'US: dob_under_18, zip_state_mismatch, phone_wrong_length, ssn_bad_format, email_no_tld. ' +
      'Same `seed` gives the same persona. Each result lists the rules it follows in `sources`. ' +
      'For a bank account or UPI ID that matches the customer, call `bank`; for more IDs call `kyc_ids`.',
    input: {
      country: z.enum(COUNTRIES).default('IN').describe('ISO country code: IN or US.'),
      city: z.string().optional().describe('City for the address; its postal code belongs to it. IN: Mumbai, Pune, Bengaluru, Delhi, Chennai, Hyderabad, Kolkata and more. US: New York, Los Angeles, Chicago, Houston and more. An unknown city lists the choices.'),
      seed: z.number().int().optional().describe('Same seed gives the same persona. Omit for a random one.'),
      invalid: z.string().optional().describe('Break one field on purpose, for example dob_under_18 or email_no_tld. An unknown name lists the choices for the country.'),
    },
    run(args, ctx) {
      const p = persona(args);
      ctx.entity('persona', p.name.full, p);
      return p;
    },
  }),
];

