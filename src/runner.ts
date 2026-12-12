// Runs saved flows without an agent: each scenario becomes a run, each step a recorded tool call.
import { randomUUID } from 'node:crypto';
import type { Db } from './db.ts';
import { deepMerge, resolve, stepSeed, type FlowFile, type Scope } from './flowfile.ts';
import { parseArgs, toolsByName, type Invoke } from './invoke.ts';

export interface StepResult {
  id: string;
  tool: string;
  ok: boolean;
  reason?: string;
  ms: number;
}

export interface ScenarioResult {
  flow: string;
  scenario: string;
  ok: boolean;
  run_id: number;
  steps: StepResult[];
  /** The step that failed and why, when the scenario failed. */
  failure?: { step: string; reason: string };
}

export interface RunOptions {
  db: Db;
  invoke: Invoke;
  /** Scenario names to run. Default: all of them. */
  scenarios?: string[];
  /** Replaces the seed in the file. */
  seed?: number;
  /** Replace flow and scenario vars, such as base_url for another host. */
  vars?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}

/** Why a tool call counts as failed: the tool threw, or it answered `ok: false` (with its `reason` when it gave one). */
function failureOf(output: unknown): string | undefined {
  const o = output as { ok?: unknown; reason?: unknown } | null;
  if (o?.ok !== false) return undefined;
  return typeof o.reason === 'string' ? o.reason : 'The tool reported ok: false';
}

export async function runFlow(flow: FlowFile, opts: RunOptions): Promise<ScenarioResult[]> {
  const { db, invoke, env = process.env } = opts;
  const names = opts.scenarios?.length ? opts.scenarios : Object.keys(flow.scenarios);
  const unknown = names.filter((n) => !(n in flow.scenarios));
  if (unknown.length) throw new Error(`${flow.flow} has no scenario ${unknown.join(', ')}. It has: ${Object.keys(flow.scenarios).join(', ')}`);
  const seed = opts.seed ?? flow.seed;

  const sessionId = `run-${randomUUID()}`;
  db.startSession(sessionId, 'stagebank run');
  db.nameSession(sessionId, `stagebank run: ${flow.flow}`);

  const results: ScenarioResult[] = [];
  for (const name of names) {
    const sc = flow.scenarios[name];
    const run = db.startRun(sessionId, flow.flow, name);
    const scope: Scope = { vars: deepMerge(deepMerge(flow.vars, sc.vars), opts.vars) as Record<string, unknown>, env, seed, steps: {} };
    const steps: StepResult[] = [];
    let failure: ScenarioResult['failure'];

    for (const step of flow.steps) {
      const override = sc.steps?.[step.id];
      if (override?.skip) continue;
      const tool = toolsByName.get(step.tool)!;
      const started = performance.now();
      let reason: string | undefined;
      try {
        const args = resolve(deepMerge(step.args, override?.args), scope) as Record<string, unknown>;
        // Generators get a seed from the flow, so each run sends the same data.
        if ('seed' in tool.input && args.seed === undefined) args.seed = stepSeed(seed, step.id);
        const parsed = parseArgs(tool, args);
        if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; '));
        const output = await invoke(tool, parsed.data, sessionId, 'tool', envValuesIn(step.args, override?.args, env));
        scope.steps[step.id] = output;
        reason = failureOf(output);
      } catch (err) {
        reason = (err as Error).message;
      }
      steps.push({ id: step.id, tool: step.tool, ok: !reason, ...(reason ? { reason } : {}), ms: Math.round(performance.now() - started) });
      if (reason) {
        // Later steps usually need this step's output, so the scenario stops here.
        failure = { step: step.id, reason };
        break;
      }
    }

    // A scenario that skips every step tested nothing.
    if (!failure && !steps.length) failure = { step: '(none)', reason: 'Every step is skipped, so the scenario tested nothing.' };
    const ok = !failure;
    const summary = ok ? `All ${steps.length} steps passed.` : `Failed at step ${failure!.step}: ${failure!.reason}`;
    db.finishRun(run.id, ok ? 'passed' : 'failed', summary);
    results.push({ flow: flow.flow, scenario: name, ok, run_id: run.id, steps, ...(failure ? { failure } : {}) });
  }
  return results;
}

/** Values of the env variables a step refers to. They are secrets (tokens, keys), so the stored record masks them. */
function envValuesIn(args: unknown, override: unknown, env: NodeJS.ProcessEnv): string[] {
  const names = JSON.stringify([args, override ?? null]).matchAll(/\$\{\s*env\.([^}\s]+)\s*\}/g);
  return [...new Set([...names].map((m) => env[m[1]]).filter((v): v is string => typeof v === 'string' && v.length >= 4))];
}
