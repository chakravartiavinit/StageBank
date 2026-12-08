import { z } from 'zod';
import { defineTool, ToolError, type ToolContext } from './tool.ts';
import type { RunRow } from '../db.ts';
import { hostUrl, maskUrl } from '../net.ts';

const MAX_BODY = 256 * 1024; // bytes of a response body that are read and kept
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$|secret|token|signature|key|auth|password|session|credential/i;
// Kept visible: duplicate-request tests need to compare them, and they carry no credentials.
const PUBLIC_HEADER = /^(x-)?idempotency-key$|^www-authenticate$|^(x-)?(request|correlation|session)-id$/i;

function needSession(ctx: ToolContext) {
  if (!ctx.sessionId) throw new ToolError('Runs belong to an MCP session. Call this tool from an MCP client.');
  return ctx.sessionId;
}

const maskHeaders = (h: Record<string, string> = {}) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SECRET_HEADER.test(k) && !PUBLIC_HEADER.test(k) ? '***' : v]));

// Read at most MAX_BODY bytes, so a huge response cannot fill the database or the dashboard.
async function readBody(r: Response) {
  const reader = r.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > MAX_BODY) {
      cut = true;
      await reader.cancel();
      break;
    }
  }
  const text = Buffer.concat(chunks).subarray(0, MAX_BODY).toString('utf8');
  if (cut) return `${text}… [cut at ${MAX_BODY} bytes]`;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

type Step = { request: { url: string; headers?: Record<string, string> }; response?: { headers?: Record<string, string> } };
/** Copy that is safe to store: secret headers and URL secrets masked, in both the request and the response. */
const maskStep = <T extends Step>(s: T): T => ({
  ...s,
  request: { ...s.request, url: maskUrl(s.request.url), headers: maskHeaders(s.request.headers) },
  ...(s.response ? { response: { ...s.response, headers: maskHeaders(s.response.headers) } } : {}),
});

// What run tools return: a named run_id instead of a raw database row.
const runView = (r: RunRow | undefined) =>
  r && { run_id: r.id, flow: r.flow, scenario: r.scenario, status: r.status, summary: r.summary, started_at: r.started_at, finished_at: r.finished_at };

const request = z.object({
  method: z.string().default('GET'),
  url: z.url(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional().describe('JSON body. Strings are sent as-is.'),
});

export default [
  defineTool({
    name: 'name_session',
    title: 'Name this testing session',
    description: 'Give this testing session a readable name, such as "INR pay-in: happy path and failures". It is shown on the dashboard.',
    input: { name: z.string().min(1).max(120) },
    run({ name }, ctx) {
      ctx.db.nameSession(needSession(ctx), name);
      return { session_id: ctx.sessionId, name };
    },
  }),
  defineTool({
    name: 'start_run',
    title: 'Start a run',
    description:
      'Start a run: one flow plus one scenario, such as flow "payin-inr-usdc" and scenario "duplicate_webhook". ' +
      'Every later tool call in this session is filed under the run until finish_run. Starting a run closes any open run as "aborted". ' +
      'Returns { run_id, flow, scenario, status: "running", started_at }.',
    input: {
      flow: z.string().min(1).describe('Flow name, kebab-case, such as payin-inr-usdc.'),
      scenario: z.string().optional().describe('Scenario name, such as happy or duplicate_webhook.'),
    },
    run({ flow, scenario }, ctx) {
      const sessionId = needSession(ctx);
      const open = ctx.db.openRun(sessionId);
      if (open) ctx.db.finishRun(open.id, 'aborted', 'A new run started before finish_run.');
      return runView(ctx.db.startRun(sessionId, flow, scenario));
    },
  }),
  defineTool({
    name: 'record_step',
    title: 'Record or execute an API step',
    description:
      "Record one call to the app under test as a step of the open run. Pass `request` only and Stagebank sends it and records the response (timeout 30 s). " +
      'Pass `request` and `response` to record a call you already made. The result has the full response, so you can carry ids and tokens into the next step. ' +
      'In the stored record (database and dashboard) secret headers, cookies and secret URL query parameters are masked; bodies and URL paths are stored as sent, so keep real secrets out of them. Response bodies are kept up to 256 KB. ' +
      'Set `expect_status` to mark the step failed when the status differs. Returns { step, ok, reason?, request, response: { status, headers, body }, duration_ms? }.',
    input: {
      name: z.string().min(1).describe('Step name, such as "create customer".'),
      request,
      response: z
        .object({ status: z.number().int(), headers: z.record(z.string(), z.string()).optional(), body: z.unknown().optional() })
        .optional()
        .describe('Omit to let Stagebank send the request.'),
      expect_status: z.number().int().optional(),
    },
    async run({ name, request: req, response, expect_status }, ctx) {
      const { url, note } = hostUrl(req.url);
      let res = response;
      let ms: number | undefined;
      if (!res) {
        const started = performance.now();
        const body = req.body === undefined ? undefined : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
        const headers = { ...(body && typeof req.body !== 'string' ? { 'content-type': 'application/json' } : {}), ...req.headers };
        let r: Response;
        try {
          r = await fetch(url, { method: req.method, headers, body, signal: AbortSignal.timeout(30_000), redirect: 'manual' });
        } catch (err) {
          throw new ToolError(`Request to ${maskUrl(url)} failed: ${(err as Error).cause ?? (err as Error).message}`);
        }
        ms = Math.round(performance.now() - started);
        const got: Record<string, string> = Object.fromEntries(r.headers);
        // Headers objects fold repeated Set-Cookie headers; keep every cookie for the agent.
        if (r.headers.getSetCookie().length > 1) got['set-cookie'] = r.headers.getSetCookie().join('\n');
        res = { status: r.status, headers: got, body: await readBody(r) };
      }
      const ok = expect_status === undefined || res.status === expect_status;
      const step = {
        step: name,
        ok,
        ...(expect_status !== undefined && !ok ? { reason: `Expected status ${expect_status}, got ${res.status}` } : {}),
        ...(note ? { note } : {}),
        request: { method: req.method, url, headers: req.headers ?? {}, body: req.body },
        response: { status: res.status, headers: res.headers ?? {}, body: res.body },
        ...(ms !== undefined ? { duration_ms: ms } : {}),
      };
      return step;
    },
    redact: maskStep,
    redactOutput: maskStep,
  }),
  defineTool({
    name: 'finish_run',
    title: 'Finish the run',
    description:
      'Close the open run with its result and a one-paragraph summary of what happened and any bug found. Use "failed" when the app under test misbehaved. ' +
      'Returns { run_id, flow, scenario, status, summary, started_at, finished_at }.',
    input: {
      status: z.enum(['passed', 'failed']),
      summary: z.string().optional().describe('What was tested, what happened, and any bug found.'),
    },
    run({ status, summary }, ctx) {
      const open = ctx.db.openRun(needSession(ctx));
      if (!open) throw new ToolError('No open run. Call start_run first.');
      return runView(ctx.db.finishRun(open.id, status, summary));
    },
  }),
];
