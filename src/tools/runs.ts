import { z } from 'zod';
import { defineTool, ToolError, type ToolContext } from './tool.ts';
import type { RunRow } from '../db.ts';
import { hostUrl } from '../net.ts';
import { maskStep, requestSchema, sendRequest } from '../http.ts';

function needSession(ctx: ToolContext) {
  if (!ctx.sessionId) throw new ToolError('Runs belong to an MCP session. Call this tool from an MCP client.');
  return ctx.sessionId;
}

// What run tools return: a named run_id instead of a raw database row.
const runView = (r: RunRow | undefined) =>
  r && { run_id: r.id, flow: r.flow, scenario: r.scenario, status: r.status, summary: r.summary, started_at: r.started_at, finished_at: r.finished_at };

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
      request: requestSchema,
      response: z
        .object({ status: z.number().int(), headers: z.record(z.string(), z.string()).optional(), body: z.unknown().optional() })
        .optional()
        .describe('Omit to let Stagebank send the request.'),
      expect_status: z.number().int().optional(),
    },
    async run({ name, request: req, response, expect_status }, ctx) {
      const { url, note } = hostUrl(req.url);
      const sent = response ? undefined : await sendRequest(req, url);
      const res = response ?? sent!;
      const ok = expect_status === undefined || res.status === expect_status;
      const step = {
        step: name,
        ok,
        ...(expect_status !== undefined && !ok ? { reason: `Expected status ${expect_status}, got ${res.status}` } : {}),
        ...(note ? { note } : {}),
        request: { method: req.method, url, headers: req.headers ?? {}, body: req.body },
        response: { status: res.status, headers: res.headers ?? {}, body: res.body },
        ...(sent ? { duration_ms: sent.duration_ms } : {}),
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
