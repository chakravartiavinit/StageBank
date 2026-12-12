import { lstatSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { stepsFromRun, type RecordedCall } from '../flow-from-run.ts';
import { flowToYaml, parseFlow, type FlowFile } from '../flowfile.ts';
import { tools } from './index.ts';
import { defineTool, ToolError } from './tool.ts';

const parse = (text: string | null) => (text === null ? null : JSON.parse(text));
/** Tool calls read from one run. A longer run is refused rather than saved without its first steps. */
const MAX_CALLS = 5000;

/** Refuse a symlink anywhere on the way to the flow file, so a cloned repo cannot point the write at another file. */
function refuseSymlinks(paths: string[]) {
  for (const p of paths) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw new ToolError(`${p} is a symbolic link. Stagebank writes flow files only into real folders.`);
  }
}

export default [
  defineTool({
    name: 'save_flow',
    title: 'Save a run as a flow file for CI',
    description:
      'Save what you tested as a flow file, so `npx stagebank run` can repeat it in CI without an agent. ' +
      'By default it turns the last run of this session (or `run_id`) into steps: your tool calls in order, minus start_run, finish_run, describe_flow and map_fields. ' +
      'Values that came out of an earlier step (ids, tokens, generated names) become references such as ${create_customer.response.body.id}; secret headers masked in the record become ${env.NAME}, which CI must set; a shared URL origin becomes ${vars.base_url}. ' +
      'Or pass `steps` yourself: [{ id, tool, args }], where args strings may use ${vars.x}, ${env.NAME}, ${seed}, ${uuid} and ${<step id>.<path>}. ' +
      'Add failure scenarios with `scenarios`: each one may replace vars and, per step id, merge args or skip the step, for example { "under_18": { "steps": { "customer": { "args": { "invalid": "dob_under_18" } }, "create_customer": { "args": { "expect_status": 422 } } } } }. ' +
      'Write each scenario as what a correct app does, so a failing scenario means a bug. Generator steps get a fixed seed, so every CI run sends the same data. ' +
      'A header that depends on the body, such as a webhook HMAC signature, is saved as a fixed ${env.NAME} and will not match a new body in CI; leave such steps out or keep their body fixed until Stagebank can sign webhooks. ' +
      'The file goes to <dir>/.stagebank/flows/<name>.yaml (inside the container when Stagebank runs in Docker). ' +
      'Returns { path, flow, steps, scenarios, env, yaml, command }.',
    input: {
      name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).describe('Flow name, kebab-case, such as payin-inr-usdc. Also the file name.'),
      dir: z.string().describe('Absolute path of the project folder (the repo root of the app under test).'),
      run_id: z.number().int().optional().describe('Run to save. Default: the last run of this session. Ignored when `steps` is given.'),
      steps: z
        .array(z.object({ id: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()).optional() }))
        .optional()
        .describe('Write the steps yourself instead of saving a run.'),
      vars: z.record(z.string(), z.unknown()).optional().describe('Flow vars, merged over the ones found in the run.'),
      scenarios: z.record(z.string(), z.record(z.string(), z.unknown())).optional().describe('Scenarios by name. Default: one scenario named after the run (or happy).'),
      seed: z.number().int().min(0).optional().describe('Seed for every generator step. Default 1.'),
      description: z.string().optional(),
      overwrite: z.boolean().default(false).describe('Replace an existing file with the same name.'),
    },
    run(args, ctx) {
      if (!isAbsolute(args.dir) || !statSync(args.dir, { throwIfNoEntry: false })?.isDirectory()) {
        throw new ToolError(`dir must be the absolute path of an existing folder, got ${args.dir}`);
      }
      const folder = join(args.dir, '.stagebank', 'flows');
      const path = join(folder, `${args.name}.yaml`);
      refuseSymlinks([join(args.dir, '.stagebank'), folder, path]);

      let derived: ReturnType<typeof stepsFromRun> = { steps: [], vars: {}, env: [] };
      let scenarioName = 'happy';
      if (!args.steps) {
        const run = args.run_id !== undefined ? ctx.db.run(args.run_id) : ctx.sessionId ? ctx.db.runs(ctx.sessionId).at(-1) : undefined;
        if (!run) throw new ToolError(args.run_id !== undefined ? `No run ${args.run_id}.` : 'No run in this session to save. Pass run_id, or pass steps.');
        scenarioName = run.scenario ?? 'happy';
        const events = ctx.db.events({ runId: run.id, limit: MAX_CALLS + 1 });
        if (events.length > MAX_CALLS) throw new ToolError(`Run ${run.id} has more than ${MAX_CALLS} events. Pass the steps yourself.`);
        const calls: RecordedCall[] = events
          .reverse()
          .filter((e) => (e.kind === 'tool' || e.kind === 'api') && !(e.ok === 0 && (parse(e.output) as { error?: unknown } | null)?.error !== undefined))
          .map((e) => ({ tool: e.name, input: parse(e.input), output: parse(e.output) }));
        derived = stepsFromRun(calls);
        if (!derived.steps.length) throw new ToolError(`Run ${run.id} has no tool calls to save.`);
      }

      const flow = {
        flow: args.name,
        ...(args.description ? { description: args.description } : {}),
        seed: args.seed ?? 1,
        vars: { ...derived.vars, ...args.vars },
        steps: args.steps ? args.steps.map((s) => ({ ...s, args: s.args ?? {} })) : derived.steps,
        scenarios: args.scenarios ?? { [scenarioName]: {} },
      };
      const yaml = flowToYaml(flow as FlowFile);
      // Throws a ToolError naming the field, before anything is written.
      parseFlow(yaml, `${args.name}.yaml`, new Set(tools.map((t) => t.name)));
      mkdirSync(folder, { recursive: true });
      refuseSymlinks([join(args.dir, '.stagebank'), folder]);
      try {
        writeFileSync(path, yaml, { flag: args.overwrite ? 'w' : 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new ToolError(`${path} already exists. Pass overwrite: true to replace it, or pick another name.`);
        throw err;
      }
      return {
        path,
        flow: flow.flow,
        steps: flow.steps.map((s) => s.id),
        scenarios: Object.keys(flow.scenarios),
        env: [...new Set([...yaml.matchAll(/\$\{env\.([^}\s]+)\}/g)].map((m) => m[1]))].sort(),
        yaml,
        command: `npx stagebank run ${join('.stagebank', 'flows', `${args.name}.yaml`)}`,
      };
    },
  }),
];
