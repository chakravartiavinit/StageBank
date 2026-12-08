import { existsSync } from 'node:fs';
import { z } from 'zod';
import { defineTool, ToolError, type ToolContext } from './tool.ts';

const MAX_BODY = 64 * 1024;
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token)$|secret|token|signature/i;

// Inside a container, localhost is the container. Send to the host instead, as docs/PLAN.md describes.
const inDocker = process.env.STAGEBANK_IN_DOCKER === '1' || existsSync('/.dockerenv');

function needSession(ctx: ToolContext) {
  if (!ctx.sessionId) throw new ToolError('Runs belong to an MCP session. Call this tool from an MCP client.');
  return ctx.sessionId;
}

const maskHeaders = (h: Record<string, string> = {}) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SECRET_HEADER.test(k) ? '***' : v]));

const clip = (text: string) => (text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}… [${text.length - MAX_BODY} more bytes]` : text);

function parseBody(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return clip(text);
  }
}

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
      'Every later tool call in this session is filed under the run until finish_run. Starting a run closes any open run as "aborted".',
    input: {
      flow: z.string().min(1).describe('Flow name, kebab-case, such as payin-inr-usdc.'),
      scenario: z.string().optional().describe('Scenario name, such as happy or duplicate_webhook.'),
    },
    run({ flow, scenario }, ctx) {
      const sessionId = needSession(ctx);
      const open = ctx.db.openRun(sessionId);
      if (open) ctx.db.finishRun(open.id, 'aborted', 'A new run started before finish_run.');
      return ctx.db.startRun(sessionId, flow, scenario);
    },
  }),
  defineTool({
    name: 'record_step',
    title: 'Record or execute an API step',
    description:
      "Record one call to the app under test as a step of the open run. Pass `request` only and Stagebank sends it and records the response (timeout 30 s). " +
      'Pass `request` and `response` to record a call you already made. Secret headers are masked in the record but sent unchanged. ' +
      'Set `expect_status` to mark the step failed when the status differs.',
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
      let url = req.url;
      let note: string | undefined;
      if (inDocker && /^https?:\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(url)) {
        url = url.replace(/\/\/(localhost|127\.0\.0\.1)/, '//host.docker.internal');
        note = 'localhost was rewritten to host.docker.internal because Stagebank runs in Docker.';
      }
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
          throw new ToolError(`Request to ${url} failed: ${(err as Error).cause ?? (err as Error).message}`);
        }
        ms = Math.round(performance.now() - started);
        res = { status: r.status, headers: Object.fromEntries(r.headers), body: parseBody(await r.text()) };
      }
      const ok = expect_status === undefined || res.status === expect_status;
      const step = {
        step: name,
        ok,
        ...(expect_status !== undefined && !ok ? { reason: `Expected status ${expect_status}, got ${res.status}` } : {}),
        ...(note ? { note } : {}),
        request: { method: req.method, url, headers: maskHeaders(req.headers), body: req.body },
        response: { status: res.status, headers: maskHeaders(res.headers), body: res.body },
        ...(ms !== undefined ? { duration_ms: ms } : {}),
      };
      return step;
    },
    redact: (args) => ({ ...args, request: { ...args.request, headers: maskHeaders(args.request.headers) } }),
  }),
  defineTool({
    name: 'finish_run',
    title: 'Finish the run',
    description: 'Close the open run with its result and a one-paragraph summary of what happened and any bug found.',
    input: {
      status: z.enum(['passed', 'failed']),
      summary: z.string().optional().describe('What was tested, what happened, and any bug found.'),
    },
    run({ status, summary }, ctx) {
      const open = ctx.db.openRun(needSession(ctx));
      if (!open) throw new ToolError('No open run. Call start_run first.');
      return ctx.db.finishRun(open.id, status, summary);
    },
  }),
];
