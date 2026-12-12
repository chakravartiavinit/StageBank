import { isDeepStrictEqual } from 'node:util';
import { runInNewContext } from 'node:vm';
import { z } from 'zod';
import { defineTool, ToolError } from './tool.ts';
import { hostUrl } from '../net.ts';
import { addDec, cmpDec, fmtDec, parseDec, type Dec } from '../decimal.ts';
import { lookup } from '../path.ts';
import { maskHeaders, maskStep, requestSchema, sendRequest } from '../http.ts';

// Equal as exact decimals when both sides are numbers ("10.10" eq 10.1), otherwise deeply equal. A string with a leading zero ("02134") stays text.
function same(a: unknown, b: unknown): boolean {
  const x = parseDec(a);
  const y = parseDec(b);
  const text = [a, b].some((v) => typeof v === 'string' && /^-?0\d/.test(v));
  return x && y && !text ? cmpDec(x, y) === 0 : isDeepStrictEqual(a, b);
}

const MAX_PATTERN = 500;
class SlowRegex extends Error {}
// The pattern comes from the agent and the text from the app, so a catastrophic pattern must not freeze the server: stop it after 100 ms.
function regexTest(re: RegExp, text: string) {
  try {
    return runInNewContext('re.test(text)', { re, text }, { timeout: 100 }) as boolean;
  } catch {
    throw new SlowRegex('regular expression took longer than 100 ms (catastrophic backtracking?)');
  }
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
      return (typeof value === 'string' || typeof value === 'number') && regexTest(new RegExp(String(expected)), String(value));
    case 'length':
      return (typeof value === 'string' || Array.isArray(value)) && value.length === expected;
  }
}

const show = (v: unknown) => JSON.stringify(v) ?? 'undefined';

type Result = { path: string; op: string; expected: unknown; actual: unknown; ok: boolean; error?: string };
// An actual value of undefined means the path was not found: JSON has no undefined.
const why = (r: Result) => `${r.path || '(whole value)'} ${r.op} ${r.expected === undefined ? '' : `${show(r.expected)} `}failed: ${r.error ?? (r.actual === undefined ? 'path not found' : `actual ${show(r.actual)}`)}`;
const summarize = (results: Result[]) => {
  const failed = results.filter((r) => !r.ok);
  return failed.length ? `${failed.length} of ${results.length} checks failed. ${failed.slice(0, 3).map(why).join('; ')}` : undefined;
};

// A fetched response is checked as { status, headers, body }. Masks secret response headers in whatever a path read from `headers`.
function maskAt(path: string, v: any) {
  const [first, second, ...rest] = path.match(/[^.[\]]+/g) ?? [];
  if (first === undefined) return v?.headers ? { ...v, headers: maskHeaders(v.headers) } : v;
  if (first !== 'headers' || v === undefined) return v;
  if (second === undefined) return maskHeaders(v);
  return rest.length ? v : maskHeaders({ [second]: v })[second];
}
// The stored copy of a fetched-response assert: masked request, and masked actual and expected values.
const maskAssert = (o: any) => {
  if (!o.request) return o;
  const results = o.results.map((r: Result) => ({ ...r, expected: maskAt(r.path, r.expected), actual: maskAt(r.path, r.actual) }));
  return { ...maskStep(o), results, ...(o.reason ? { reason: summarize(results) } : {}) };
};
const maskAssertInput = (a: any) => (a.request ? { ...maskStep(a), checks: a.checks.map((c: Result) => ({ ...c, expected: maskAt(c.path, c.expected) })) } : a);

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
      'Set `expect` to "one_success" (default) when the copies carry no idempotency key or different keys, such as parallel withdrawals: a balance guard must let exactly one copy through and reject the rest, so zero or two or more 2xx fails. ' +
      'Set it to "all_same" when every copy carries the same idempotency key: replays must return the same status and the same body. ' +
      'An API that answers the first copy 200 and the replays 409 (Stripe style) fails all_same, so use one_success for it or read `statuses` yourself. Each copy times out after 30 s. ' +
      'In the stored record secret headers and secret URL query parameters are masked. ' +
      'Returns { step, ok, reason?, successes, statuses: number[], responses: [{ status, body, duration_ms } or { status: 0, error } for a copy that got no response], request }. ok is false when the expectation fails: that is the bug.',
    input: {
      name: z.string().min(1).describe('Step name, such as "two withdrawals of 8 USDC".'),
      request: requestSchema,
      copies: z.number().int().min(2).max(20).default(2),
      expect: z.enum(['one_success', 'all_same']).default('one_success'),
    },
    async run({ name, request: req, copies, expect }) {
      const { url, note } = hostUrl(req.url);
      // All copies start in the same tick; none waits for another. A copy that fails (connection reset, timeout) is status 0 and does not stop the others.
      const settled = await Promise.allSettled(Array.from({ length: copies }, () => sendRequest(req, url)));
      const responses: { status: number; body?: unknown; duration_ms?: number; error?: string }[] = settled.map((s) =>
        s.status === 'fulfilled' ? { status: s.value.status, body: s.value.body, duration_ms: s.value.duration_ms } : { status: 0, error: (s.reason as Error).message },
      );
      const statuses = responses.map((r) => r.status);
      const successes = statuses.filter((s) => s >= 200 && s < 300).length;
      const got = responses.filter((r) => r.status !== 0);
      let reason: string | undefined;
      if (expect === 'one_success' && successes === 0) reason = `No copy succeeded (statuses ${statuses.join(', ')}), so the race proved nothing. Check the request first: auth, signature or body.`;
      if (expect === 'one_success' && successes > 1) reason = `${successes} of ${copies} copies succeeded (statuses ${statuses.join(', ')}); expected at most one.`;
      if (expect === 'all_same' && !got.length) reason = 'No copy got a response.';
      else if (expect === 'all_same' && !got.every((r) => r.status === got[0].status && isDeepStrictEqual(r.body, got[0].body)))
        reason = `The copies got different responses (statuses ${statuses.join(', ')}); expected all the same.`;
      return {
        step: name,
        ok: !reason,
        ...(reason ? { reason } : {}),
        successes,
        statuses,
        responses,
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
      'or as `request` (Stagebank sends it, and the subject becomes { status, headers, body }; header names are lower case; a JSON number in the body with more than 15 significant digits is kept exact as a string). ' +
      '`checks` is a list of { path, op, expected }. `path` is a dot and bracket path into the subject, such as "body.balance.usdc" or "body.items[0].id"; an empty path is the whole subject. ' +
      'Ops: eq, ne, gt, gte, lt, lte, exists, missing, contains (substring or array element), matches (regex string in `expected`, up to 500 characters, stopped after 100 ms), length (of an array or string, equals `expected`). Every op except missing fails when the path is missing, ne too. ' +
      'Numbers and decimal strings are compared exactly, with no floating point: "10.10" eq 10.1 is true and "0.30" eq "0.3" is true. A string with a leading zero, such as "02134", is compared as text. Amounts with more than 15 significant digits (wei, for example) must be passed as strings in `value` and `expected`, because a JSON number loses digits before Stagebank sees it. ' +
      'The call is failed (ok false) when any check fails; `reason` names the first failures. In the stored record secret headers and secret URL query parameters of `request` are masked. ' +
      'Returns { step, ok, reason?, results: [{ path, op, expected, actual, ok, error? }] }, plus `request` when you passed one.',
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
        if (c.op === 'length' && !Number.isInteger(c.expected)) throw new ToolError(`Check "${c.path}" length: \`expected\` must be an integer, got ${show(c.expected)}.`);
        if (c.op === 'matches') {
          if (String(c.expected).length > MAX_PATTERN) throw new ToolError(`Check "${c.path}" matches: the pattern is longer than ${MAX_PATTERN} characters.`);
          try {
            new RegExp(String(c.expected));
          } catch {
            throw new ToolError(`Check "${c.path}" matches: ${show(c.expected)} is not a valid regular expression.`);
          }
        }
      }
      const sent = req && { req, ...hostUrl(req.url) };
      const res = sent && (await sendRequest(sent.req, sent.url, true));
      const subject = res ? { status: res.status, headers: res.headers, body: res.body } : value;
      const results = checks.map((c) => {
        const found = lookup(subject, c.path);
        const base = { path: c.path, op: c.op, expected: c.expected, actual: found.value };
        try {
          return { ...base, ok: evaluate(c, found) };
        } catch (err) {
          if (err instanceof SlowRegex) return { ...base, ok: false, error: err.message };
          throw err;
        }
      });
      const reason = summarize(results);
      return {
        step: name,
        ok: !reason,
        ...(reason ? { reason } : {}),
        results,
        ...(sent ? { ...(sent.note ? { note: sent.note } : {}), request: { method: sent.req.method, url: sent.url, headers: sent.req.headers ?? {}, body: sent.req.body } } : {}),
      };
    },
    redact: maskAssertInput,
    redactOutput: maskAssert,
  }),
  defineTool({
    name: 'ledger_check',
    title: 'Check ledger invariants',
    description:
      'Check the invariants of a double-entry ledger with exact decimal math (no floating point). Pass the ledger `entries` you read from the app: { id?, account, amount, currency? }, ' +
      'where amount is signed (positive adds to the account\'s balance, negative takes from it). Amounts with more than 15 significant digits must be passed as strings, because a JSON number loses digits before Stagebank sees it. Without `currency` an entry is in currency "default". Rules, all of which apply by default (or pick some with `rules`): ' +
      '"balanced" (the signed sum of all entries is zero in each currency), ' +
      '"no_negative" (no account ends below zero, except the accounts named in `allow_negative`, such as "external" or "funding"), ' +
      '"balances_match" (needs `balances`: { account, currency?, amount } as the app reports them; each must equal the sum of that account\'s entries), ' +
      '"unique_ids" (no entry id appears twice: a webhook that was credited twice). Rules that need data you did not pass (`balances`, entry ids) are skipped unless you list them. ' +
      'Returns { ok, violations: [{ rule, account?, currency?, detail }], totals: { [currency]: { [account]: amount } } }. ok is false when any rule is violated.',
    input: {
      entries: z.array(z.object({ id: z.union([z.string(), z.number()]).optional(), account: z.string().min(1), amount, currency: z.string().optional() })),
      balances: z.array(z.object({ account: z.string().min(1), currency: z.string().optional(), amount })).optional(),
      allow_negative: z.array(z.string()).optional().describe('Accounts that may go below zero, such as "external".'),
      rules: z.array(z.enum(RULES)).min(1).optional().describe('Default: every rule that applies.'),
    },
    run({ entries, balances, allow_negative = [], rules }) {
      const run = new Set(rules ?? RULES.filter((r) => (r === 'balances_match' ? balances : r === 'unique_ids' ? entries.some((e) => e.id !== undefined) : true)));
      if (run.has('balances_match') && !balances) throw new ToolError('Rule balances_match needs `balances`.');
      // Maps, because currency and account names come from the app under test: "__proto__" must be a name, not a prototype.
      const sums = new Map<string, Map<string, Dec>>();
      entries.forEach((e, i) => {
        const currency = e.currency ?? 'default';
        const accounts = sums.get(currency) ?? new Map<string, Dec>();
        accounts.set(e.account, addDec(accounts.get(e.account) ?? ZERO, dec(e.amount, `entries[${i}].amount`)));
        sums.set(currency, accounts);
      });
      const violations: { rule: string; account?: string; currency?: string; detail: string }[] = [];
      for (const [currency, accounts] of sums) {
        const net = [...accounts.values()].reduce(addDec, ZERO);
        if (run.has('balanced') && cmpDec(net, ZERO) !== 0) violations.push({ rule: 'balanced', currency, detail: `Entries in ${currency} sum to ${fmtDec(net)}, not 0.` });
        for (const [account, total] of accounts)
          if (run.has('no_negative') && cmpDec(total, ZERO) < 0 && !allow_negative.includes(account))
            violations.push({ rule: 'no_negative', account, currency, detail: `${account} ends at ${fmtDec(total)} ${currency}, below zero.` });
      }
      if (run.has('balances_match'))
        balances?.forEach((b, i) => {
          const currency = b.currency ?? 'default';
          const entered = sums.get(currency)?.get(b.account) ?? ZERO;
          const reported = dec(b.amount, `balances[${i}].amount`);
          if (cmpDec(entered, reported) !== 0)
            violations.push({ rule: 'balances_match', account: b.account, currency, detail: `${b.account} reports ${fmtDec(reported)} ${currency} but its entries sum to ${fmtDec(entered)}.` });
        });
      if (run.has('unique_ids')) {
        const seen = new Map<string, number>();
        for (const e of entries) if (e.id !== undefined) seen.set(String(e.id), (seen.get(String(e.id)) ?? 0) + 1);
        for (const [id, n] of seen) if (n > 1) violations.push({ rule: 'unique_ids', detail: `Entry id ${show(id)} appears ${n} times.` });
      }
      const totals = Object.fromEntries([...sums].map(([c, accounts]) => [c, Object.fromEntries([...accounts].map(([a, d]) => [a, fmtDec(d)]))]));
      return { ok: !violations.length, violations, totals };
    },
  }),
];
