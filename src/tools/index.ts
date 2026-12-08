// Every MCP tool, in the order agents see them. Each group lives in its own file; add new groups here.
import flow from './flow.ts';
import persona from './persona.ts';
import wallets from './wallets.ts';
import runs from './runs.ts';

export const tools = [...flow, ...persona, ...wallets, ...runs];
