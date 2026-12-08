// Propose an order for the operations of a spec, and describe StageBank's building blocks for flows without a spec.
import { snake } from './mapper.ts';
import type { Field, Operation, ParsedSpec } from './spec.ts';

export interface Need {
  field: string;
  /** Operation whose response returns it, or null when no operation in the spec does. */
  from: string | null;
  from_field?: string;
}

export interface Step {
  step: number;
  operation: string;
  operationId?: string;
  reasons: string[];
  needs: Need[];
}

const singular = (w: string) => (/ies$/.test(w) ? w.replace(/ies$/, 'y') : /(ss|us)$/.test(w) ? w : /(s|x|z|ch|sh)es$/.test(w) ? w.replace(/es$/, '') : w.replace(/s$/, ''));
const staticSegments = (path: string) => path.split('/').filter((s) => s && !s.startsWith('{')).map(snake);
const lastStatic = (op: Operation) => staticSegments(op.path).at(-1) ?? '';
const textOf = (op: Operation) => `${op.path} ${op.operationId ?? ''}`.toLowerCase();

const isAuth = (op: Operation) => op.method === 'POST' && /(login|auth|token|oauth|session)/.test(textOf(op));
const isKyc = (op: Operation) => /(kyc|verif|compliance)/.test(textOf(op));

/** Lower runs earlier when nothing else decides. */
function rank(op: Operation): { rank: number; reason: string } {
  if (isAuth(op)) return { rank: 0, reason: 'authentication: other calls usually need its token' };
  if (isKyc(op) && op.method !== 'GET') return { rank: 0.9, reason: 'KYC normally happens before money-related calls' };
  const hasPathParam = op.path_params.length > 0;
  if (op.method === 'DELETE') return { rank: 5, reason: 'deletes: run last as cleanup' };
  if (op.method === 'GET') {
    return hasPathParam
      ? { rank: 3, reason: 'reads one resource: run after it has been created' }
      : { rank: 4, reason: 'lists resources: run after creates so the list is not empty' };
  }
  if (op.method === 'PATCH' || (op.method === 'PUT' && hasPathParam)) return { rank: 3, reason: 'updates an existing resource' };
  if (!hasPathParam) return { rank: 1, reason: 'creates a top-level resource' };
  // /customers/{id}/addresses adds a child; /payins/{id}/cancel triggers an action, which usually follows reads of the state.
  return /s$/.test(lastStatic(op))
    ? { rank: 2, reason: 'creates a child of an existing resource' }
    : { rank: 3.5, reason: 'triggers an action on an existing resource: run after it has been created and read' };
}

const leaf = (name: string) => name.replace(/\[\]/g, '').split('.').at(-1) ?? name;

/** Names an operation consumes that look like references to another resource: path params, and required `*_id` body or query fields. */
function idNeeds(op: Operation): string[] {
  const names = new Set<string>();
  for (const p of op.path_params) names.add(p.name);
  for (const f of [...(op.request?.fields ?? []), ...op.query_params.filter((q) => q.required)]) {
    if (f.required && /(^|[a-z0-9])(_id|Id)$/.test(leaf(f.name))) names.add(leaf(f.name));
  }
  return [...names];
}

function neededBase(op: Operation, name: string): string {
  const n = snake(name);
  if (n !== 'id') return n.replace(/_id$/, '');
  // `{id}` in /customers/{id}: the resource is the segment before it.
  const segs = op.path.split('/').filter(Boolean);
  const i = segs.findIndex((s) => s.replace(/[{}]/g, '') === name);
  return singular(snake(segs[i - 1] ?? ''));
}

const returnsId = (op: Operation, name: string): Field | undefined => {
  const fields = op.response?.fields ?? [];
  const exact = fields.find((f) => leaf(f.name) === name);
  if (exact) return exact;
  const ids = fields.filter((f) => leaf(f.name) === 'id');
  return ids.sort((a, b) => a.name.split('.').length - b.name.split('.').length)[0];
};

function findProducer(spec: ParsedSpec, consumer: Operation, name: string): { op: Operation; field: Field } | undefined {
  const base = neededBase(consumer, name);
  if (!base) return undefined;
  const creators = spec.operations.filter((o) => o !== consumer && (o.method === 'POST' || o.method === 'PUT') && !isAuth(o));
  const sameName = (o: Operation) => singular(lastStatic(o)) === base;
  const endsWith = (o: Operation) => singular(lastStatic(o)).endsWith(`_${base}`) || base.endsWith(`_${singular(lastStatic(o))}`);
  const exact = creators.filter(sameName);
  const loose = exact.length ? exact : creators.filter(endsWith);
  // Prefer the shallowest path (POST /customers over POST /x/{id}/customers).
  loose.sort((a, b) => a.path_params.length - b.path_params.length);
  for (const op of loose) {
    const field = returnsId(op, name);
    if (field) return { op, field };
  }
  return undefined;
}

export function proposeOrder(spec: ParsedSpec): Step[] {
  const ops = spec.operations;
  const needs = new Map<Operation, Need[]>();
  const deps = new Map<Operation, Set<Operation>>();
  const reasons = new Map<Operation, string[]>();
  for (const op of ops) {
    needs.set(op, []);
    deps.set(op, new Set());
    reasons.set(op, []);
    for (const name of idNeeds(op)) {
      const hit = findProducer(spec, op, name);
      if (!hit) {
        // Path params with nothing to produce them are inputs the caller must supply.
        if (op.path_params.some((p) => p.name === name)) needs.get(op)!.push({ field: name, from: null });
        continue;
      }
      needs.get(op)!.push({ field: name, from: hit.op.id, from_field: hit.field.name });
      deps.get(op)!.add(hit.op);
      reasons.get(op)!.push(`needs \`${name}\`, returned as \`${hit.field.name}\` by ${hit.op.id}`);
    }
  }

  const order: Operation[] = [];
  const done = new Set<Operation>();
  const base = new Map(ops.map((o) => [o, rank(o)] as const));
  const index = new Map(ops.map((o, i) => [o, i] as const));
  while (order.length < ops.length) {
    const left = ops.filter((o) => !done.has(o));
    let ready = left.filter((o) => [...deps.get(o)!].every((d) => done.has(d)));
    if (!ready.length) {
      // A dependency cycle: keep the spec order for what is left.
      ready = [left[0]];
      reasons.get(left[0])!.push('dependency cycle in the spec: kept in spec order');
    }
    ready.sort((a, b) => base.get(a)!.rank - base.get(b)!.rank || index.get(a)! - index.get(b)!);
    const next = ready[0];
    done.add(next);
    order.push(next);
  }

  return order.map((op, i) => {
    const r = reasons.get(op)!;
    r.push(base.get(op)!.reason);
    return { step: i + 1, operation: op.id, ...(op.operationId ? { operationId: op.operationId } : {}), reasons: r, needs: needs.get(op)! };
  });
}

// ---------- no-spec guidance ----------

export const BUILDING_BLOCKS = [
  { block: 'Customer', tools: ['persona'], provides: 'Personas per country whose fields agree, plus invalid variants with reasons.' },
  { block: 'KYC and KYB', tools: ['kyc_ids'], provides: 'National ID numbers with correct formats and check digits (PAN, Aadhaar, GSTIN, SSN, ITIN, EIN).' },
  { block: 'Bank details', tools: ['bank', 'cases', 'validate'], provides: 'Real-identifier bank details per rail (IN account/UPI, US ACH/wire), plus invalid variants with a reason.' },
  { block: 'Devnet wallet', tools: ['wallet_create'], provides: 'New test wallets on base-sepolia, ethereum-sepolia and solana-devnet.' },
  { block: 'Testnet funds', tools: ['fund', 'faucet', 'balance', 'wait_for_deposit'], provides: 'USDC sent from the team test wallet, faucet helpers and deposit watching.' },
  { block: 'Webhooks', tools: ['send_webhook', 'send_sequence', 'chaos'], provides: 'Partner events with signatures and faults. Planned for phase 2.' },
  { block: 'Checks', tools: ['race', 'assert', 'ledger_check'], provides: 'Double-spend races, final-state assertions, ledger invariants. Planned for phase 2.' },
];

export const RECIPE = [
  { step: 1, name: 'discover', tools: ['describe_flow'], do: 'Read the OpenAPI spec (or routes and code) to find the APIs and their order. Pass the spec to describe_flow, or use this catalog and read the code yourself.' },
  { step: 2, name: 'map', tools: ['map_fields'], do: 'Match each request field to a generator output (full_name -> persona.name.full, pan -> persona.ids.pan, ifsc -> bank ifsc).' },
  { step: 3, name: 'generate', tools: ['persona', 'kyc_ids', 'bank', 'wallet_create', 'cases'], do: 'Create the customer, KYC IDs, bank details and wallet for the country. Use `invalid` or `cases` for rejection paths.' },
  { step: 4, name: 'execute', tools: ['start_run', 'record_step'], do: "Start a run (flow + scenario), then call the team's APIs in order with record_step, carrying IDs from each response into the next request." },
  { step: 5, name: 'inject', tools: ['fund', 'send_webhook', 'chaos'], do: 'Send testnet funds, partner webhooks and faults into the system. Webhook tools are planned for phase 2.' },
  { step: 6, name: 'check', tools: ['wait_for_deposit', 'balance', 'race', 'assert'], do: 'Watch the chain and assert the final state. race and assert are planned for phase 2.' },
  { step: 7, name: 'report', tools: ['finish_run', 'save_flow'], do: 'Close the run with finish_run (passed or failed, with a summary). save_flow is planned for phase 2.' },
];

export const FLOWS = [
  { flow: 'Pay-in (INR to USDC)', blocks: ['Customer', 'KYC and KYB', 'Bank details', 'Devnet wallet', 'Webhooks', 'Checks'], keywords: ['payin', 'pay in', 'pay-in', 'deposit', 'inr', 'upi'] },
  { flow: 'Payout (USDC to local currency)', blocks: ['Customer', 'KYC and KYB', 'Bank details', 'Testnet funds', 'Webhooks', 'Checks'], keywords: ['payout', 'pay out', 'pay-out', 'withdraw', 'cash out', 'cashout'] },
  { flow: 'On-ramp', blocks: ['Customer', 'KYC and KYB', 'Devnet wallet', 'Webhooks', 'Checks'], keywords: ['onramp', 'on ramp', 'on-ramp'] },
  { flow: 'Off-ramp', blocks: ['Customer', 'KYC and KYB', 'Devnet wallet', 'Testnet funds', 'Bank details', 'Webhooks', 'Checks'], keywords: ['offramp', 'off ramp', 'off-ramp'] },
  { flow: 'Card issuing', blocks: ['Customer', 'KYC and KYB', 'Webhooks', 'Checks'], keywords: ['card', 'card issuing'] },
  { flow: 'Wallet transfer', blocks: ['Devnet wallet', 'Testnet funds', 'Webhooks', 'Checks'], keywords: ['transfer', 'send usdc', 'wallet'] },
];

/** Flows from the plan whose keywords appear in the goal, and the country the goal points to. */
export function readGoal(goal?: string) {
  const g = (goal ?? '').toLowerCase();
  // Whole words only, so "discard" is not a card flow.
  const has = (k: string) => new RegExp(`(^|[^a-z])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|es|al|als)?($|[^a-z])`).test(g);
  const flows = g ? FLOWS.filter((f) => f.keywords.some(has)) : [];
  // "US" must be upper case: lower-case "us" is the pronoun.
  const country = /\b(inr|india|indian|upi|ifsc|pan)\b/.test(g)
    ? 'IN'
    : /\b(usd|usa|united states|ach|wire|ssn)\b/.test(g) || /\bUS\b/.test(goal ?? '')
      ? 'US'
      : undefined;
  return { flows: flows.map(({ flow, blocks }) => ({ flow, blocks })), country };
}

/** Does an operation look related to the goal? Used to flag, never to filter. */
export function goalMatches(goal: string | undefined, op: Operation): boolean {
  if (!goal) return false;
  const stop = new Set(['the', 'and', 'flow', 'test', 'with', 'for', 'happy', 'path', 'failures', 'using', 'my', 'stagebank']);
  const words = goal.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !stop.has(w));
  const hay = `${op.path} ${op.operationId ?? ''} ${op.summary ?? ''} ${op.tags.join(' ')}`.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  return words.some((w) => hay.includes(w));
}
