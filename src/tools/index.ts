// Every MCP tool, in the order agents see them. Each group lives in its own file; add new groups here.
import flow from './flow.ts';
import persona from './persona.ts';
import kyc from './kyc.ts';
import bank from './bank.ts';
import cases from './cases.ts';
import validate from './validate.ts';
import wallets from './wallets.ts';
import checks from './checks.ts';
import runs from './runs.ts';
import flows from './flows.ts';

export const tools = [...flow, ...persona, ...kyc, ...bank, ...cases, ...validate, ...wallets, ...checks, ...runs, ...flows];
