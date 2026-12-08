import { z } from 'zod';
import { COUNTRIES } from '../packs.ts';
import { KINDS, validate } from '../validate.ts';
import { defineTool } from './tool.ts';

export default [
  defineTool({
    name: 'validate',
    title: 'Check an identifier against the rules',
    description:
      'Checks one value (an IFSC, UPI ID, PAN, Aadhaar, GSTIN, pincode, ABA routing number, SSN, ITIN, EIN, ZIP, phone number or bank account number) against the same rules the generators use. ' +
      'Returns `valid` and a list of `checks`, each with the rule that was tested, whether it passed, a `reason` when it failed, and the source (name, URL, date checked). ' +
      'Use it to check data from your own app or from an API response, or to learn why a rejected value is invalid. ' +
      '`confirmed` is true when lookups (IFSC branch, UPI handle, ABA number) matched the bundled sample of real data; when false, the value passed the format checks but is not in the sample, so it could still be unassigned. ' +
      'Pass `country` for phone and account_number (phone also works from a +91 or +1 prefix).',
    input: {
      kind: z.enum(KINDS).describe('What the value is. IN: ifsc, upi, pan, aadhaar, gstin, pincode. US: aba, ssn, itin, ein, zip. Either: phone, account_number.'),
      value: z.string().describe('The value to check, for example "HDFC0000001" or "123-45-6789".'),
      country: z.enum(COUNTRIES).optional().describe('IN or US. Needed for phone (unless it starts with +91 or +1) and account_number; ignored for other kinds, which belong to one country.'),
    },
    run(args) {
      return validate(args);
    },
  }),
];
