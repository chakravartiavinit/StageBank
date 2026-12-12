import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { defineTool, ToolError } from './tool.ts';
import { hostUrl } from '../net.ts';
import { addDec, cmpDec, fmtDec, parseDec, type Dec } from '../decimal.ts';
import { maskStep, requestSchema, sendRequest } from '../http.ts';

// Dot and bracket path ("body.items[0].id") into a value. An empty path is the value itself.
function lookup(subject: unknown, path: string): { found: boolean; value?: unknown } {
  let cur = subject;
  for (const [, key, index] of path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)) {
    const k = key ?? index;
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, k)) return { found: false };
    cur = (cur as Record<string, unknown>)[k];
  }
  return { found: true, value: cur };
}

// Equal as exact decimals when both sides are numbers ("10.10" eq 10.1), otherwise deeply equal. A string with a leading zero ("02134") stays text.
function same(a: unknown, b: unknown): boolean {
  const x = parseDec(a);
  const y = parseDec(b);
  const text = [a, b].some((v) => typeof v === 'string' && /^-?0\d/.test(v));
  return x && y && !text ? cmpDec(x, y) === 0 : isDeepStrictEqual(a, b);
}

const OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'exists', 'missing', 'contains', 'matches', 'length'] as const;
type Check = { path: string; op: (typeof OPS)[number]; expected?: unknown };

function evaluate({ op, expected }: Check, { found, value }: { found: boolean; value?: unknown }): boolean {
  if (op === 'exists') return found;
  if (op === 'missing') return !found;
  if (!found) return false;
  switch (op) {
    case 'eq':
      return same(value, expected);
    case 'ne':
      return !same(value, expected);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = parseDec(value);
      const b = parseDec(expected);
      if (!a || !b) return false;
      const c = cmpDec(a, b);
      return op === 'gt' ? c > 0 : op === 'gte' ? c >= 0 : op === 'lt' ? c < 0 : c <= 0;
    }
    case 'contains':
      return typeof value === 'string' ? typeof expected === 'string' && value.includes(expected) : Array.isArray(value) && value.some((v) => same(v, expected));
    case 'matches':
      return (typeof value === 'string' || typeof value === 'number') && new RegExp(String(expected)).test(String(value));
    case 'length':
      return (typeof value === 'string' || Array.isArray(value)) && value.length === expected;
  }
}

const show = (v: unknown) => JSON.stringify(v) ?? 'undefined';
const maskIfRequest = (o: any) => (o.request ? maskStep(o) : o);

const amount = z.union([z.string(), z.number()]).describe('Decimal string or number, such as "10.50".');
const RULES = ['balanced', 'no_negative', 'balances_match', 'unique_ids'] as const;
const ZERO: Dec = { n: 0n, s: 0 };
function dec(v: string | number, where: string): Dec {
  const d = parseDec(v);
  if (!d) throw new ToolError(`${where} is not a decimal number: ${show(v)}`);
  return d;
}

export default [
  defineTool({
    name: 'race',
    title: 'Race identical requests',
    description:
      'Send `copies` identical copies of one HTTP request at the same moment and report how many succeeded. Use it to catch double-spend and duplicate-request bugs: ' +
      'two withdrawals that each pass the balance check, or a retried "create payout" with the same idempotency key that creates two payouts. ' +
      'Set `expect` to "one_success" (default: at most one copy gets a 2xx, which an idempotent endpoint or a balance guard must do) ' +
      'or "all_same" (every copy gets the same status and the same body, as idempotency-key replays should). Each copy times out after 30 s. ' +
      'In the stored record secret headers and secret URL query parameters are masked. ' +
      'Returns { step, ok, reason?, successes, statuses: number[], responses: [{ status, body, duration_ms }], request }. ok is false when the expectation fails: that is the bug.',
    input: {
      name: z.string().min(1).describe('Step name, such as "two withdrawals of 8 USDC".'),
      request: requestSchema,
      copies: z.number().int().min(2).max(20).default(2),
      expect: z.enum(['one_success', 'all_same']).default('one_success'),
    },
    async run({ name, request: req, copies, expect }) {
      const { url, note } = hostUrl(req.url);
      // All copies start in the same tick; none waits for another.
      const responses = await Promise.all(Array.from({ length: copies }, () => sendRequest(req, url)));
      const statuses = responses.map((r) => r.status);
      const successes = statuses.filter((s) => s >= 200 && s < 300).length;
      let reason: string | undefined;
      if (expect === 'one_success' && successes > 1) reason = `${successes} of ${copies} copies succeeded (statuses ${statuses.join(', ')}); expected at most one.`;
      if (expect === 'all_same' && !responses.every((r) => r.status === responses[0].status && isDeepStrictEqual(r.body, responses[0].body)))
        reason = `The copies got different responses (statuses ${statuses.join(', ')}); expected all the same.`;
      return {
        step: name,
        ok: !reason,
        ...(reason ? { reason } : {}),
        successes,
        statuses,
        responses: responses.map((r) => ({ status: r.status, body: r.body, duration_ms: r.duration_ms })),
        ...(note ? { note } : {}),
        request: { method: req.method, url, headers: req.headers ?? {}, body: req.body },
      };
    },
    redact: maskStep,
    redactOutput: maskStep,
  }),
  defineTool({
    name: 'assert',
    title: 'Assert the final state',
    description:
      'Check the final state of the app under test, such as "the balance is 2 USDC and there is one payout". Give the data as `value` (any JSON you already have) ' +
      'or as `request` (Stagebank sends it, and the subject becomes { status, headers, body }; header names are lower case). ' +
      '`checks` is a list of { path, op, expected }. `path` is a dot and bracket path into the subject, such as "body.balance.usdc" or "body.items[0].id"; an empty path is the whole subject. ' +
      'Ops: eq, ne, gt, gte, lt, lte, exists, missing, contains (substring or array element), matches (regex string in `expected`), length (of an array or string, equals `expected`). ' +
      'Numbers and decimal strings are compared exactly, with no floating point: "10.10" eq 10.1 is true and "0.30" eq "0.3" is true. A string with a leading zero, such as "02134", is compared as text. ' +
      'The call is failed (ok false) when any check fails; `reason` names the first failures. In the stored record secret headers and secret URL query parameters of `request` are masked. ' +
      'Returns { step, ok, reason?, results: [{ path, op, expected, actual, ok }] }, plus `request` when you passed one.',
    input: {
      name: z.string().min(1).describe('Step name, such as "final balance".'),
      value: z.unknown().optional().describe('JSON to check. Pass this or `request`.'),
      request: requestSchema.optional().describe('Request to send. Pass this or `value`.'),
      checks: z
        .array(z.object({ path: z.string(), op: z.enum(OPS), expected: z.unknown().optional() }))
        .min(1),
    },
    async run({ name, value, request: req, checks }) {
      if ((value === undefined) === (req === undefined)) throw new ToolError('Pass either `value` or `request`, not both and not neither.');
      for (const c of checks) {
        if (c.op !== 'exists' && c.op !== 'missing' && c.expected === undefined) throw new ToolError(`Check "${c.path}" ${c.op} needs \`expected\`.`);
        if (c.op === 'matches') {
          try {
            new RegExp(String(c.expected));
          } catch {
            throw new ToolError(`Check "${c.path}" matches: ${show(c.expected)} is not a valid regular expression.`);
          }
        }
      }
      const sent = req && hostUrl(req.url);
      const res = req && sent && (await sendRequest(req, sent.url));
      const subject = res ? { status: res.status, headers: res.headers, body: res.body } : value;
      const results = checks.map((c) => {
        const found = lookup(subject, c.path);
        return { path: c.path, op: c.op, expected: c.expected, actual: found.value, ok: evaluate(c, found), found: found.found };
      });
      const failed = results.filter((r) => !r.ok);
      const why = (r: (typeof results)[number]) => `${r.path || '(whole value)'} ${r.op} ${r.expected === undefined ? '' : `${show(r.expected)} `}failed: ${r.found ? `actual ${show(r.actual)}` : 'path not found'}`;
      return {
        step: name,
        ok: !failed.length,
        ...(failed.length ? { reason: `${failed.length} of ${results.length} checks failed. ${failed.slice(0, 3).map(why).join('; ')}` } : {}),
        results: results.map(({ found, ...r }) => r),
        ...(req && sent ? { ...(sent.note ? { note: sent.note } : {}), request: { method: req.method, url: sent.url, headers: req.headers ?? {}, body: req.body } } : {}),
      };
    },
    redact: maskIfRequest,
    redactOutput: maskIfRequest,
  }),
  defineTool({
    name: 'ledger_check',
    title: 'Check ledger invariants',
    description:
      'Check the invariants of a double-entry ledger with exact decimal math (no floating point). Pass the ledger `entries` you read from the app: { id?, account, amount, currency? }, ' +
      'where amount is signed (positive = credit to that account, negative = debit). Without `currency` an entry is in currency "default". Rules, all of which apply by default (or pick some with `rules`): ' +
      '"balanced" (the signed sum of all entries is zero in each currency), ' +
      '"no_negative" (no account ends below zero, except the accounts named in `allow_negative`, such as "external" or "funding"), ' +
      '"balances_match" (needs `balances`: { account, currency?, amount } as the app reports them; each must equal the sum of that account\'s entries), ' +
      '"unique_ids" (no entry id appears twice: a webhook that was credited twice). Rules that need data you did not pass (`balances`, entry ids) are skipped unless you list them. ' +
      'Returns { ok, violations: [{ rule, account?, currency?, detail }], totals: { [currency]: { [account]: amount } } }. ok is false when any rule is violated.',
    input: {
      entries: z.array(z.object({ id: z.union([z.string(), z.number()]).optional(), account: z.string().min(1), amount, currency: z.string().optional() })),
      balances: z.array(z.object({ account: z.string().min(1), currency: z.string().optional(), amount })).optional(),
      allow_negative: z.array(z.string()).optional().describe('Accounts that may go below zero, such as "external".'),
      rules: z.array(z.enum(RULES)).optional().describe('Default: every rule that applies.'),
    },
    run({ entries, balances, allow_negative = [], rules }) {
      const run = new Set(rules ?? RULES.filter((r) => (r === 'balances_match' ? balances : r === 'unique_ids' ? entries.some((e) => e.id !== undefined) : true)));
      if (run.has('balances_match') && !balances) throw new ToolError('Rule balances_match needs `balances`.');
      const sums: Record<string, Record<string, Dec>> = {};
      entries.forEach((e, i) => {
        const cur = (sums[e.currency ?? 'default'] ??= {});
        cur[e.account] = addDec(cur[e.account] ?? ZERO, dec(e.amount, `entries[${i}].amount`));
      });
      const violations: { rule: string; account?: string; currency?: string; detail: string }[] = [];
      for (const [currency, accounts] of Object.entries(sums)) {
        const net = Object.values(accounts).reduce(addDec, ZERO);
        if (run.has('balanced') && cmpDec(net, ZERO) !== 0) violations.push({ rule: 'balanced', currency, detail: `Entries in ${currency} sum to ${fmtDec(net)}, not 0.` });
        for (const [account, total] of Object.entries(accounts))
          if (run.has('no_negative') && cmpDec(total, ZERO) < 0 && !allow_negative.includes(account))
            violations.push({ rule: 'no_negative', account, currency, detail: `${account} ends at ${fmtDec(total)} ${currency}, below zero.` });
      }
      if (run.has('balances_match'))
        balances?.forEach((b, i) => {
          const currency = b.currency ?? 'default';
          const entered = sums[currency]?.[b.account] ?? ZERO;
          const reported = dec(b.amount, `balances[${i}].amount`);
          if (cmpDec(entered, reported) !== 0)
            violations.push({ rule: 'balances_match', account: b.account, currency, detail: `${b.account} reports ${fmtDec(reported)} ${currency} but its entries sum to ${fmtDec(entered)}.` });
        });
      if (run.has('unique_ids')) {
        const seen = new Map<string, number>();
        for (const e of entries) if (e.id !== undefined) seen.set(String(e.id), (seen.get(String(e.id)) ?? 0) + 1);
        for (const [id, n] of seen) if (n > 1) violations.push({ rule: 'unique_ids', detail: `Entry id ${show(id)} appears ${n} times.` });
      }
      const totals = Object.fromEntries(Object.entries(sums).map(([c, accounts]) => [c, Object.fromEntries(Object.entries(accounts).map(([a, d]) => [a, fmtDec(d)]))]));
      return { ok: !violations.length, violations, totals };
    },
  }),
];
