import { z } from 'zod';
import type { Db, EventInput, EventRow } from './db.ts';
import { tools } from './tools/index.ts';
import type { Tool, ToolContext } from './tools/tool.ts';

export const toolsByName = new Map(tools.map((t) => [t.name, t]));

/** Check arguments against the tool's input schema and fill in defaults, as MCP and REST calls get. */
export const parseArgs = (tool: Tool, args: unknown) => z.object(tool.input).strict().safeParse(args ?? {});

/**
 * Runs tools and records each call (MCP, REST and saved flows alike): the event, its run and the generated data.
 * `record` stores an event; the server also pushes it to open dashboards.
 */
export function createInvoker({ db, dataDir, record }: { db: Db; dataDir: string; record: (event: EventInput) => EventRow }) {
  return async function invoke(tool: Tool, args: Record<string, unknown>, sessionId: string | undefined, kind: 'tool' | 'api') {
    const runId = db.openRun(sessionId)?.id;
    const entities: [string, string, unknown][] = [];
    const ctx: ToolContext = {
      sessionId,
      runId,
      db,
      dataDir,
      entity: (k, label, data) => entities.push([k, label, data]),
      record: (e) => record({ ...e, sessionId, runId }),
    };
    const input = tool.redact ? tool.redact(args) : args;
    try {
      const output = await tool.run(args, ctx);
      // start_run opens a run and finish_run closes one; both calls belong to that run.
      // A tool reports a failed step or check with `ok: false` in its output.
      const ok = (output as { ok?: unknown } | null)?.ok !== false;
      const row = record({ sessionId, runId: db.openRun(sessionId)?.id ?? runId, kind, name: tool.name, input, output: tool.redactOutput ? tool.redactOutput(output) : output, ok });
      for (const [k, label, data] of entities) db.addEntity(row, k, label, data);
      return output;
    } catch (err) {
      record({ sessionId, runId, kind, name: tool.name, input, output: { error: (err as Error).message }, ok: false });
      throw err;
    }
  };
}

export type Invoke = ReturnType<typeof createInvoker>;
