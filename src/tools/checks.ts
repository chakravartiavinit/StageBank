import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { defineTool, ToolError } from './tool.ts';
import { hostUrl } from '../net.ts';
import { cmpDec, parseDec } from '../decimal.ts';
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
];
