// Turn a recorded run into flow steps: the agent's tool calls, with values carried between steps as references.
import { NOT_A_STEP, type FlowStep } from './flowfile.ts';

export interface RecordedCall {
  tool: string;
  input: unknown;
  output: unknown;
}

/** Calls that only explore the app: useful to the agent, not worth repeating in CI. */
const DISCOVERY = new Set(['describe_flow', 'map_fields']);
/** Tools whose output is test data. Any distinctive value they return (a name, an email) is worth carrying. */
const GENERATORS = new Set(['persona', 'kyc_ids', 'bank', 'cases', 'wallet_create']);
/** Output parts that echo the call itself or explain it; a value found only there did not come from the app. */
const NOT_A_SOURCE = new Set(['request', 'headers', 'sources', 'step', 'reason', 'note', 'rules', 'error']);
/** Arguments that state what a correct app does. Linking them to the app's own output would make the check pass always. */
const EXPECTATION = new Set(['expected', 'expect', 'expect_status']);
/** Body fields that hold credentials. They become `${env.NAME}` instead of being written to the file. */
const SECRET_FIELD = /secret|password|passwd|passphrase|token|api[_-]?key|private[_-]?key|credential|^pin$|^otp$/i;
/** Values shorter than this are too common (country codes, methods, flags) to carry from one step to another. */
const MIN_LINK = 6;
const ID_KEY = /(^|_)id$|Id$/;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';
const envName = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Reference names the flow format reserves; a step may not use them as its id. */
const RESERVED = new Set(['seed', 'uuid', 'env', 'vars']);

function slug(text: string) {
  const s = text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  const id = /^[a-z]/.test(s) ? s : `s_${s}`;
  return RESERVED.has(id) ? `${id}_step` : id;
}

/** An app value worth carrying: an id, a token, a reference. Plain words (pending, customer) are not. */
const idLike = (v: string) => v.length >= MIN_LINK && /\d/.test(v) && !/\s/.test(v);

/** Leaves of a tool output worth linking to, with their paths. Numbers count only when the key names an id. */
function sources(tool: string, value: unknown, path = '', out: [string, string][] = []): [string, string][] {
  const key = path.split(/[.[\]]/).filter(Boolean).at(-1) ?? '';
  if (typeof value === 'string') {
    if (GENERATORS.has(tool) ? value.length >= MIN_LINK : idLike(value)) out.push([path, value]);
  } else if (typeof value === 'number' && Number.isInteger(value) && ID_KEY.test(key)) {
    out.push([path, String(value)]);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => sources(tool, v, `${path}[${i}]`, out));
  } else if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) if (!NOT_A_SOURCE.has(k)) sources(tool, v, path ? `${path}.${k}` : k, out);
  }
  return out;
}

/** Every string and number in a value, so echoes of the agent's own input are not taken as app output. */
function allValues(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string' || typeof value === 'number') out.add(String(value));
  else if (Array.isArray(value)) value.forEach((v) => allValues(v, out));
  else if (isObject(value)) Object.values(value).forEach((v) => allValues(v, out));
  return out;
}

/**
 * Steps for a flow file from a run's tool calls, in order. Values that came out of an earlier step (an id, a token,
 * a generated name) become references to it; secrets masked in the record and credential fields in bodies become
 * `${env.NAME}`; a shared origin of the request URLs becomes `vars.base_url`. Expectations (`expected`,
 * `expect_status`) stay literal. Returns the env variables the flow needs.
 */
export function stepsFromRun(calls: RecordedCall[]) {
  const steps: FlowStep[] = [];
  const env = new Set<string>();
  /** Value seen in an earlier output, and the reference to it. The first step that produced a value wins. */
  const known = new Map<string, string>();
  /** Numeric ids among them. Inside text they are linked only as a whole URL path segment, such as /customers/123. */
  const numeric = new Set<string>();

  const toEnv = (name: string) => {
    env.add(envName(name));
    return `\${env.${envName(name)}}`;
  };

  for (const call of calls) {
    if (NOT_A_STEP.has(call.tool) || DISCOVERY.has(call.tool)) continue;
    const input = isObject(call.input) && !Array.isArray(call.input) ? call.input : {};
    const base = slug(typeof input.name === 'string' ? input.name : call.tool);
    let id = base;
    for (let n = 2; steps.some((s) => s.id === id); n++) id = `${base}_${n}`;

    // One pass over each string, longest values first, so text a replacement inserted is never scanned again.
    const linkable = [...known.keys()].filter((v) => v.length >= 8).sort((a, b) => b.length - a.length);
    const inText = linkable.length ? new RegExp(`(?<![A-Za-z0-9])(${linkable.map(escapeRe).join('|')})(?![A-Za-z0-9])`, 'g') : undefined;
    const ids = [...numeric].sort((a, b) => b.length - a.length);
    const inPath = ids.length ? new RegExp(`(?<=/)(${ids.join('|')})(?=[/?#]|$)`, 'g') : undefined;
    const link = (text: string) => {
      const out = inText ? text.replace(inText, (v) => `\${${known.get(v)}}`) : text;
      return inPath ? out.replace(inPath, (v) => `\${${known.get(v)}}`) : out;
    };

    const rewrite = (value: unknown, key: string | undefined, inBody: boolean): unknown => {
      if (key && EXPECTATION.has(key)) return value;
      if (typeof value === 'number') return known.has(String(value)) && ID_KEY.test(key ?? '') ? `\${${known.get(String(value))}}` : value;
      if (typeof value === 'string') {
        if (value === '***' && key) return toEnv(key);
        if (inBody && key && SECRET_FIELD.test(key) && value) return toEnv(key);
        if (known.has(value)) return `\${${known.get(value)}}`;
        // A literal ${ in a recorded value must stay literal in the flow file.
        const escaped = value.split('${').join('$${');
        const masked = escaped.replace(/([?&])([^=&#]+)=\*\*\*/g, (_m, sep: string, param: string) => `${sep}${param}=${toEnv(param)}`);
        return link(masked);
      }
      if (Array.isArray(value)) return value.map((v) => rewrite(v, key, inBody));
      if (isObject(value)) {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, k, inBody || k === 'body' || k === 'value')]));
      }
      return value;
    };
    const args = rewrite(input, undefined, false) as Record<string, unknown>;
    steps.push({ id, tool: call.tool, args });

    const echoed = allValues(input);
    for (const [path, value] of sources(call.tool, call.output)) {
      if (known.has(value) || echoed.has(value)) continue;
      known.set(value, path ? `${id}.${path}` : id);
      if (/^\d+$/.test(value)) numeric.add(value);
    }
  }

  const vars: Record<string, unknown> = {};
  const urls = steps.map((s) => (isObject(s.args.request) ? s.args.request.url : undefined)).filter((u): u is string => typeof u === 'string');
  const origins = urls.map(originOf).filter(Boolean);
  if (origins.length && origins.every((o) => o === origins[0])) {
    const origin = origins[0]!;
    vars.base_url = origin;
    for (const s of steps) {
      const req = s.args.request as Record<string, unknown> | undefined;
      if (req && typeof req.url === 'string' && req.url.startsWith(origin) && /^($|[/?#])/.test(req.url.slice(origin.length))) {
        req.url = `\${vars.base_url}${req.url.slice(origin.length)}`;
      }
    }
  }
  return { steps, vars, env: [...env].sort() };
}

function originOf(url: string) {
  try {
    const u = new URL(url);
    return url.startsWith(u.origin) ? u.origin : undefined;
  } catch {
    return undefined;
  }
}
