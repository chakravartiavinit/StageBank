import { z } from 'zod';
import { persona, CITIES, INVALID_CASES } from '../persona.ts';
import { defineTool } from './tool.ts';

export default [
  defineTool({
    name: 'persona',
    title: 'Generate a test persona',
    description:
      'Generate a synthetic customer whose fields agree: name, email, phone, DOB, PAN and an address whose pincode belongs to its city. ' +
      'Use it for create-customer and KYC payloads. Pass `invalid` to get a persona that should be rejected, with the reason.',
    input: {
      country: z.enum(['IN']).default('IN').describe('ISO country code. Only IN in this version.'),
      city: z.enum(CITIES).optional().describe('City for the address; the pincode will belong to it.'),
      seed: z.number().int().optional().describe('Same seed gives the same persona. Omit for a random one.'),
      invalid: z.enum(Object.keys(INVALID_CASES)).optional().describe('Break one field on purpose to test rejection paths.'),
    },
    run(args, ctx) {
      const p = persona(args);
      ctx.entity('persona', p.name.full, p);
      return p;
    },
  }),
];
