import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { defineTool } from './tool.ts';
import { hostUrl } from '../net.ts';
import { maskStep, requestSchema, sendRequest } from '../http.ts';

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
];
