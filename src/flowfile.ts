// Saved flow files: what an agent learned about one flow, in a form CI can run again without an agent.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { lookup as readPath } from './path.ts';
import { ToolError } from './tools/tool.ts';

/** Run bookkeeping that a flow file never contains: the runner opens and closes the run itself. */
export const NOT_A_STEP = new Set(['name_session', 'start_run', 'finish_run', 'save_flow']);

const args = z.record(z.string(), z.unknown());
/** Reference names with their own meaning in ${...}; a step with one of these ids could never be referred to. */
const RESERVED = ['seed', 'uuid', 'env', 'vars'];
const stepId = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/, 'Use lower case letters, digits and _, starting with a letter.')
  .refine((id) => !RESERVED.includes(id), { message: `${RESERVED.join(', ')} are reserved reference names` });

const step = z
  .object({
    id: stepId.describe('Name later steps use to refer to this output, such as create_customer.'),
    tool: z.string().describe('Stagebank tool to call, such as persona, record_step or assert.'),
    args: args.default({}).describe('Tool arguments. Strings may hold ${...} references.'),
  })
  .strict();

const scenario = z
  .object({
    description: z.string().optional(),
    vars: args.optional().describe('Replaces flow vars for this scenario.'),
    steps: z
      .record(stepId, z.object({ args: args.optional(), skip: z.boolean().optional() }).strict())
      .optional()
      .describe('Per step id: args merged over the step args, or skip.'),
  })
  .strict();

export const flowSchema = z
  .object({
    flow: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use a kebab-case name, such as payin-inr-usdc.'),
    description: z.string().optional(),
    seed: z.number().int().min(0).default(1).describe('Seeds every generator step, so each run sends the same data.'),
    vars: args.default({}),
    steps: z.array(step).min(1),
    scenarios: z
      .record(z.string().min(1), scenario)
      .default({ happy: {} })
      .refine((sc) => Object.keys(sc).length > 0, { message: 'Add at least one scenario, such as happy: {}' }),
  })
  .strict()
  .superRefine((f, ctx) => {
    const ids = new Set<string>();
    f.steps.forEach((s, i) => {
      if (ids.has(s.id)) ctx.addIssue({ code: 'custom', path: ['steps', i, 'id'], message: `Duplicate step id ${s.id}` });
      ids.add(s.id);
      if (NOT_A_STEP.has(s.tool)) ctx.addIssue({ code: 'custom', path: ['steps', i, 'tool'], message: `${s.tool} is not a step: the runner opens and closes runs` });
    });
    for (const [name, sc] of Object.entries(f.scenarios)) {
      for (const id of Object.keys(sc.steps ?? {})) {
        if (!ids.has(id)) ctx.addIssue({ code: 'custom', path: ['scenarios', name, 'steps', id], message: `No step with id ${id}. Step ids: ${[...ids].join(', ')}` });
      }
    }
  });

export type FlowFile = z.infer<typeof flowSchema>;
export type FlowStep = FlowFile['steps'][number];

/** A flow file that cannot run. A ToolError, so save_flow shows it to the agent as-is. */
export class FlowFileError extends ToolError {}

/** Tool names a flow may use. */
export type ToolNames = { has(name: string): boolean };

/** Parse and check a flow file, including its tool names. Errors name the file and the field. */
export function parseFlow(text: string, source: string, tools: ToolNames): FlowFile {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new FlowFileError(`${source}: not valid YAML: ${(err as Error).message}`);
  }
  const parsed = flowSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new FlowFileError(`${source}: ${issues.join('; ')}`);
  }
  const unknown = parsed.data.steps.filter((s) => !tools.has(s.tool));
  if (unknown.length) throw new FlowFileError(`${source}: ${unknown.map((s) => `steps.${s.id}: unknown tool ${s.tool}`).join('; ')}`);
  return parsed.data;
}

export const flowToYaml = (flow: FlowFile) => stringifyYaml(flow, { lineWidth: 0 });

const isFlowFile = (p: string) => ['.yaml', '.yml'].includes(extname(p));

/** The flow files at these paths: files as given, folders searched one level deep. */
export function findFlowFiles(paths: string[]): string[] {
  return paths.flatMap((p) => {
    if (!statSync(p, { throwIfNoEntry: false })) throw new FlowFileError(`${p}: no such file or folder`);
    if (!statSync(p).isDirectory()) return [p];
    return readdirSync(p).filter(isFlowFile).sort().map((f) => join(p, f));
  });
}

export const loadFlow = (path: string, tools: ToolNames) => parseFlow(readFileSync(path, 'utf8'), path, tools);

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `over` merged into `base`: objects merge key by key, anything else (arrays too) replaces. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

export interface Scope {
  vars: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  seed: number;
  /** Output of each finished step, by step id. */
  steps: Record<string, unknown>;
}

const REF = /\$\{([^}]+)\}/g;

function lookup(expr: string, scope: Scope): unknown {
  const e = expr.trim();
  if (e === 'seed') return scope.seed;
  if (e === 'uuid') return randomUUID();
  const [head, ...rest] = e.split('.');
  const path = rest.join('.');
  const missing = (what: string) => new FlowFileError(`\${${e}}: ${what}`);
  if (head === 'env') {
    const v = scope.env[path];
    if (v === undefined) throw missing(`environment variable ${path} is not set`);
    return v;
  }
  if (head === 'vars') {
    const v = readPath(scope.vars, path).value;
    if (v === undefined) throw missing(`no var ${path}`);
    return v;
  }
  if (!Object.hasOwn(scope.steps, head)) throw missing(`no earlier step with id ${head}`);
  const v = readPath(scope.steps[head], path).value;
  if (v === undefined) throw missing(`step ${head} has no ${path}`);
  return v;
}

/**
 * Replace ${...} references: `vars.x`, `env.NAME`, `seed`, `uuid` (new each run) or `<step id>.<path>`.
 * A string that is one reference keeps the value's type (number, object); otherwise values are joined as text.
 * Write $${ for a literal ${.
 */
export function resolve(value: unknown, scope: Scope): unknown {
  if (typeof value === 'string') {
    const whole = value.match(/^\$\{([^}]+)\}$/);
    if (whole) return lookup(whole[1], scope);
    return value
      .split('$${')
      .map((part) => part.replace(REF, (_m, expr: string) => {
        const v = lookup(expr, scope);
        return typeof v === 'string' ? v : JSON.stringify(v);
      }))
      .join('${');
  }
  if (Array.isArray(value)) return value.map((v) => resolve(v, scope));
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, scope)]));
  return value;
}

/** Seed for one generator step: fixed by the flow seed and the step id, different for each step. */
export function stepSeed(flowSeed: number, id: string): number {
  let h = flowSeed >>> 0;
  for (const c of id) h = (Math.imul(h ^ c.charCodeAt(0), 16777619) + 1) >>> 0;
  return h % 2_147_483_647;
}
