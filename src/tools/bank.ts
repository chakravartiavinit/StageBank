import { z } from 'zod';
import { bank } from '../bank.ts';
import { COUNTRIES } from '../packs.ts';
import { defineTool } from './tool.ts';

export default [
  defineTool({
    name: 'bank',
    title: 'Generate bank details',
    description:
      'Returns bank details for one payment rail. The routing part is real and the personal part is synthetic: ' +
      'IN `account` gives a real IFSC with its bank name and branch plus a made-up account number of the bank\'s usual length; ' +
      'IN `upi` gives a VPA on a real PSP handle such as @okhdfcbank, @ybl, @oksbi, @axl, @ibl, @pthdfc (`psp` is the handle, `app` the UPI app); ' +
      'US `ach` and `wire` give a real ABA routing number (checksum-valid, listed by the Federal Reserve) with a made-up account number, account_type and bank_name. ' +
      'Use it to fill payout, bank-link and beneficiary payloads. Pass `invalid` to get details that break exactly one rule, with a `reason`: ' +
      'IN account: ifsc_bad_format, ifsc_unknown_branch, account_too_short, account_too_long. IN upi: upi_bad_format, upi_unknown_handle. ' +
      'US ach/wire: aba_bad_format, aba_bad_checksum, aba_unknown, account_too_short, account_too_long. ' +
      'Details are not tied to a real account: no real money or person is behind them. Use `validate` to check any value.',
    input: {
      country: z.enum(COUNTRIES).describe('IN or US.'),
      rail: z.enum(['account', 'upi', 'ach', 'wire']).describe('IN: account (bank transfer, IFSC) or upi. US: ach or wire.'),
      seed: z.number().int().optional().describe('Same seed gives the same details. Omit for random ones.'),
      invalid: z.string().optional().describe('Name of the rule to break, for example ifsc_unknown_branch. An unknown name lists the choices for that rail.'),
    },
    run(args, ctx) {
      const out = bank(args);
      ctx.entity('bank', `${out.country} ${out.rail}`, out);
      return out;
    },
  }),
];
