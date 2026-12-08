// Every MCP tool, in the order agents see them. Each group lives in its own file; add new groups here.
import persona from './persona.ts';
import runs from './runs.ts';
import wallets from './wallets.ts';

export const tools = [...persona, ...runs, ...wallets];
