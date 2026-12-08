// Read an OpenAPI 3.0/3.1 (or Swagger 2.0) document and turn it into a flat list of operations, fields and webhooks.
import { readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ToolError } from './tools/tool.ts';
import { hostUrl } from './net.ts';

const MAX_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_DEPTH = 8;
const MAX_FIELDS = 300;
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

type Obj = Record<string, any>;

export interface Field {
  /** Dotted path. Arrays of objects use `items[].id`. */
  name: string;
  type: string;
  format?: string;
  required: boolean;
  example?: unknown;
  enum?: unknown[];
  description?: string;
}

export interface Operation {
  id: string; // "POST /customers"
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  tags: string[];
  path_params: Field[];
  query_params: Field[];
  header_params: Field[];
  request?: { content_type: string; fields: Field[] };
  response?: { status: string; fields: Field[] };
  other_responses: string[];
}

export interface Webhook {
  name: string;
  source: 'webhooks' | 'callbacks';
  /** For callbacks: the operation that registers them. */
  parent?: string;
  /** Callback URL expression, e.g. `{$request.body#/callback_url}`. */
  url?: string;
  method: string;
  summary?: string;
  event_types?: string[];
  payload: Field[];
}

export interface ParsedSpec {
  title?: string;
  version?: string;
  format: string; // "openapi 3.1.0" | "swagger 2.0"
  servers: string[];
  operations: Operation[];
  webhooks: Webhook[];
  warnings: string[];
}

// ---------- loading ----------

const looksInline = (s: string) => /^\s*[{[]/.test(s) || /\n/.test(s);

async function fetchText(original: string): Promise<string> {
  const { url } = hostUrl(original);
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json, application/yaml, text/yaml, */*' } });
  } catch (err) {
    throw new ToolError(`Could not fetch the spec from ${url}: ${(err as Error).name === 'TimeoutError' ? `no answer in ${FETCH_TIMEOUT_MS / 1000}s` : (err as Error).message}`);
  }
  if (!res.ok) throw new ToolError(`Fetching ${url} answered HTTP ${res.status}.`);
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_BYTES) throw new ToolError(`The spec at ${url} is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body ?? []) {
    total += chunk.length;
    if (total > MAX_BYTES) throw new ToolError(`The spec at ${url} is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function readFile(path: string): string {
  const full = resolve(path);
  if (!['.json', '.yaml', '.yml'].includes(extname(full).toLowerCase())) {
    throw new ToolError(`Only .json, .yaml and .yml spec files can be read (got ${path}). Pass the spec inline or as a URL instead.`);
  }
  let size: number;
  try {
    size = statSync(full).size;
  } catch {
    throw new ToolError(`Spec file not found: ${full}. Paths are resolved from the StageBank server's working directory; pass an absolute path or the spec text.`);
  }
  if (size > MAX_BYTES) throw new ToolError(`Spec file is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
  return readFileSync(full, 'utf8');
}

/** `source` is inline JSON/YAML, an http(s) URL, or a file path. Returns the parsed document. */
export async function loadSpecDocument(source: string): Promise<Obj> {
  const s = source.trim();
  if (!s) throw new ToolError('`spec` is empty.');
  let text: string;
  if (looksInline(s)) {
    if (Buffer.byteLength(s) > MAX_BYTES) throw new ToolError(`Inline spec is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
    text = s;
  } else if (/^https?:\/\//i.test(s)) text = await fetchText(s);
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) throw new ToolError('Only http and https URLs are supported.');
  else text = readFile(s);

  let doc: unknown;
  try {
    doc = text.trimStart().startsWith('{') ? JSON.parse(text) : parseYaml(text);
  } catch (err) {
    // The parser message can quote the document; keep only its first line.
    throw new ToolError(`The spec is not valid JSON or YAML: ${String((err as Error).message).split('\n')[0]}`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new ToolError('The spec must be a JSON or YAML object.');
  return doc as Obj;
}

// ---------- $ref and schema flattening ----------

class Resolver {
  doc: Obj;
  warnings = new Set<string>();
  constructor(doc: Obj) {
    this.doc = doc;
  }

  /** Follow `$ref` chains. Returns undefined for external or broken refs (and records a warning). */
  deref(node: any, stack: string[] = []): any {
    let cur = node;
    const seen = [...stack];
    while (cur && typeof cur === 'object' && typeof cur.$ref === 'string') {
      const ref: string = cur.$ref;
      if (!ref.startsWith('#/')) {
        this.warnings.add(`External $ref not resolved: ${ref}`);
        return undefined;
      }
      if (seen.includes(ref)) return { __recursive: ref };
      seen.push(ref);
      let next: any = this.doc;
      for (const part of ref.slice(2).split('/')) {
        const key = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
        next = next?.[key];
      }
      if (next === undefined) {
        this.warnings.add(`Broken $ref: ${ref}`);
        return undefined;
      }
      cur = next;
    }
    return cur;
  }

  /** Merge allOf and pick a usable shape from oneOf/anyOf. The result has no combinators left at the top. */
  merge(schema: any, stack: string[] = [], level = 0): Obj {
    if (level > 10) return {}; // allOf/oneOf that refer to themselves
    const s = this.deref(schema, stack);
    if (!s || typeof s !== 'object') return {};
    if (s.__recursive) return { type: 'object', __recursive: s.__recursive };
    const out: Obj = { ...s };
    delete out.allOf;
    delete out.oneOf;
    delete out.anyOf;
    if (Array.isArray(s.allOf)) {
      for (const part of s.allOf) {
        const m = this.merge(part, stack, level + 1);
        out.properties = { ...(m.properties ?? {}), ...(out.properties ?? {}) };
        out.required = [...new Set([...(out.required ?? []), ...(m.required ?? [])])];
        for (const k of ['type', 'format', 'items', 'enum', 'example', 'description', '__optional']) if (out[k] === undefined && m[k] !== undefined) out[k] = m[k];
      }
    }
    const variants: any[] | undefined = s.oneOf ?? s.anyOf;
    if (Array.isArray(variants)) {
      const merged = variants.map((v) => this.merge(v, stack, level + 1)).filter((v) => v.type !== 'null');
      const objects = merged.filter((v) => v.properties);
      if (objects.length) {
        // Union of every variant's properties; none of them can be required.
        const props: Obj = {};
        for (const v of objects) for (const [k, p] of Object.entries(v.properties as Obj)) props[k] ??= p;
        out.properties = { ...props, ...(out.properties ?? {}) };
        out.type ??= 'object';
        out.__optional = new Set(Object.keys(props));
      } else if (merged[0]) {
        for (const k of ['type', 'format', 'items', 'enum', 'example']) if (out[k] === undefined && merged[0][k] !== undefined) out[k] = merged[0][k];
      }
    }
    if (Array.isArray(out.type)) out.type = out.type.find((t: string) => t !== 'null') ?? 'string';
    return out;
  }

  /** Leaf fields of a schema, with dotted names. */
  flatten(schema: any, opts: { prefix?: string; required?: boolean; depth?: number; stack?: string[] } = {}, acc: Field[] = []): Field[] {
    const { prefix = '', required = true, depth = 0 } = opts;
    if (acc.length >= MAX_FIELDS) return acc;
    // A schema that contains itself (a tree, a parent link) is expanded once, not forever.
    const ref: string | undefined = typeof schema?.$ref === 'string' ? schema.$ref : undefined;
    if (ref && opts.stack?.includes(ref)) return acc;
    const stack = ref ? [...(opts.stack ?? []), ref] : opts.stack;
    const s = this.merge(schema);
    const type: string = s.type ?? (s.properties ? 'object' : s.items ? 'array' : 'string');

    if (type === 'object' && depth < MAX_DEPTH && !s.__recursive) {
      const req = new Set<string>(s.required ?? []);
      const optional: Set<string> = s.__optional ?? new Set();
      for (const [key, sub] of Object.entries((s.properties ?? {}) as Obj)) {
        const name = prefix ? `${prefix}.${key}` : key;
        this.flatten(sub, { prefix: name, required: required && req.has(key) && !optional.has(key), depth: depth + 1, stack }, acc);
      }
      return acc;
    }
    if (type === 'array' && s.items && depth < MAX_DEPTH) {
      const item = this.merge(s.items);
      if (item.type === 'object' || item.properties) {
        return this.flatten(s.items, { prefix: `${prefix}[]`, required, depth: depth + 1, stack }, acc);
      }
      const itemType = item.type ?? 'string';
      acc.push(this.field(prefix, `array<${itemType}>`, s, required, item));
      return acc;
    }
    if (!prefix) return acc; // a bare scalar body has no field name
    acc.push(this.field(prefix, type, s, required));
    return acc;
  }

  field(name: string, type: string, s: Obj, required: boolean, item?: Obj): Field {
    const src = item ?? s;
    const f: Field = { name, type, required };
    if (src.format ?? s.format) f.format = src.format ?? s.format;
    const example = s.example ?? (Array.isArray(s.examples) ? s.examples[0] : undefined) ?? s.const ?? src.example;
    if (example !== undefined && typeof example !== 'object') f.example = example;
    const en = s.enum ?? src.enum;
    if (Array.isArray(en)) f.enum = en.slice(0, 20);
    if (typeof s.description === 'string') f.description = s.description.slice(0, 200);
    return f;
  }
}

// ---------- operations ----------

function pickContent(content: any, r: Resolver): { type: string; schema: any } | undefined {
  if (!content || typeof content !== 'object') return undefined;
  const keys = Object.keys(content);
  const key = keys.find((k) => /json/i.test(k)) ?? keys.find((k) => /x-www-form-urlencoded|multipart/i.test(k)) ?? keys[0];
  if (!key) return undefined;
  const c = r.deref(content[key]);
  return c?.schema ? { type: key, schema: c.schema } : undefined;
}

function paramField(r: Resolver, p: Obj): Field {
  const schema = p.schema ?? p; // Swagger 2 puts type on the parameter
  const f = r.flatten(schema, { prefix: p.name, required: !!p.required || p.in === 'path' })[0];
  const out: Field = f ?? { name: p.name, type: schema.type ?? 'string', required: !!p.required || p.in === 'path' };
  if (p.example !== undefined && typeof p.example !== 'object') out.example = p.example;
  if (p.description && !out.description) out.description = String(p.description).slice(0, 200);
  return out;
}

function operationFields(r: Resolver, op: Obj, pathItem: Obj, swagger2: boolean) {
  const params = new Map<string, Obj>();
  for (const raw of [...(pathItem.parameters ?? []), ...(op.parameters ?? [])]) {
    const p = r.deref(raw);
    if (p?.name && p.in) params.set(`${p.in}:${p.name}`, p); // operation-level overrides path-level
  }
  const by = (where: string) => [...params.values()].filter((p) => p.in === where).map((p) => paramField(r, p));

  let request: Operation['request'];
  if (swagger2) {
    const body = [...params.values()].find((p) => p.in === 'body');
    const form = [...params.values()].filter((p) => p.in === 'formData').map((p) => paramField(r, p));
    if (body) request = { content_type: (op.consumes ?? r.doc.consumes ?? ['application/json'])[0], fields: r.flatten(body.schema, { required: !!body.required }) };
    else if (form.length) request = { content_type: (op.consumes ?? r.doc.consumes ?? ['application/x-www-form-urlencoded'])[0], fields: form };
  } else {
    const rb = r.deref(op.requestBody);
    const c = pickContent(rb?.content, r);
    if (c) request = { content_type: c.type, fields: r.flatten(c.schema, { required: rb.required !== false }) };
  }

  let response: Operation['response'];
  const responses: Obj = op.responses ?? {};
  const codes = Object.keys(responses);
  const ok = codes.find((c) => /^2/.test(c)) ?? (codes.includes('default') ? 'default' : undefined);
  if (ok) {
    const res = r.deref(responses[ok]);
    const schema = swagger2 ? res?.schema : pickContent(res?.content, r)?.schema;
    response = { status: ok, fields: schema ? r.flatten(schema) : [] };
  }
  return { path_params: by('path'), query_params: by('query'), header_params: by('header'), request, response, other_responses: codes.filter((c) => c !== ok) };
}

function payloadOf(r: Resolver, op: Obj): Field[] {
  const rb = r.deref(op.requestBody);
  const c = pickContent(rb?.content, r);
  return c ? r.flatten(c.schema) : [];
}

function eventTypes(fields: Field[]): string[] | undefined {
  const f = fields.find((x) => /(^|\.)(type|event|event_type|event_name|eventType)$/.test(x.name) && x.enum?.length);
  return f?.enum?.map(String);
}

function collectWebhooks(r: Resolver, source: 'webhooks' | 'callbacks', map: Obj, parent?: string): Webhook[] {
  const out: Webhook[] = [];
  for (const [name, rawItem] of Object.entries(map)) {
    const item = r.deref(rawItem);
    if (!item) continue;
    if (source === 'callbacks') {
      // callback: { name: { "{$request.body#/url}": { post: {...} } } }
      for (const [expr, rawPath] of Object.entries(item as Obj)) {
        const pathItem = r.deref(rawPath);
        for (const m of METHODS) {
          if (!pathItem?.[m]) continue;
          const payload = payloadOf(r, pathItem[m]);
          out.push({ name, source, parent, url: expr, method: m.toUpperCase(), summary: pathItem[m].summary, event_types: eventTypes(payload), payload });
        }
      }
    } else {
      for (const m of METHODS) {
        if (!item[m]) continue;
        const payload = payloadOf(r, item[m]);
        out.push({ name, source, method: m.toUpperCase(), summary: item[m].summary, event_types: eventTypes(payload), payload });
      }
    }
  }
  return out;
}

export function parseSpec(doc: Obj): ParsedSpec {
  const swagger2 = typeof doc.swagger === 'string' && doc.swagger.startsWith('2');
  const oas = typeof doc.openapi === 'string' ? doc.openapi : undefined;
  if (!swagger2 && !(oas && oas.startsWith('3'))) {
    throw new ToolError('This does not look like an OpenAPI 3.x or Swagger 2.0 document (no `openapi: 3.x` or `swagger: "2.0"` field).');
  }
  const r = new Resolver(doc);
  const operations: Operation[] = [];
  const webhooks: Webhook[] = [];

  for (const [path, rawItem] of Object.entries((doc.paths ?? {}) as Obj)) {
    const item = r.deref(rawItem);
    if (!item) continue;
    for (const m of METHODS) {
      const op = item[m];
      if (!op) continue;
      const method = m.toUpperCase();
      const id = `${method} ${path}`;
      operations.push({
        id,
        method,
        path,
        operationId: op.operationId,
        summary: op.summary ?? (typeof op.description === 'string' ? op.description.split('\n')[0].slice(0, 120) : undefined),
        tags: Array.isArray(op.tags) ? op.tags : [],
        ...operationFields(r, op, item, swagger2),
      });
      if (op.callbacks) webhooks.push(...collectWebhooks(r, 'callbacks', op.callbacks, id));
    }
  }
  const hooks = doc.webhooks ?? doc['x-webhooks'];
  if (hooks && typeof hooks === 'object') webhooks.push(...collectWebhooks(r, 'webhooks', hooks));

  const servers = swagger2
    ? [doc.host ? `${(doc.schemes ?? ['https'])[0]}://${doc.host}${doc.basePath ?? ''}` : undefined]
    : (doc.servers ?? []).map((s: Obj) => s?.url);
  return {
    title: doc.info?.title,
    version: doc.info?.version,
    format: swagger2 ? 'swagger 2.0' : `openapi ${oas}`,
    servers: servers.filter((s: unknown): s is string => typeof s === 'string'),
    operations,
    webhooks,
    warnings: [...r.warnings],
  };
}

export async function loadSpec(source: string): Promise<ParsedSpec> {
  return parseSpec(await loadSpecDocument(source));
}

/** Find one operation by operationId or "METHOD /path". */
export function findOperation(spec: ParsedSpec, ref: string): Operation {
  const wanted = ref.trim();
  const hit = spec.operations.find((o) => o.operationId === wanted || o.id.toLowerCase() === wanted.toLowerCase());
  if (hit) return hit;
  const names = spec.operations.map((o) => (o.operationId ? `${o.operationId} (${o.id})` : o.id)).slice(0, 40);
  throw new ToolError(`No operation "${ref}" in the spec. Available: ${names.join(', ')}`);
}
