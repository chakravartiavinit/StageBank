// HTTP helpers shared by the tools that call the app under test (record_step, race, assert).
import { z } from 'zod';
import { ToolError } from './tools/tool.ts';
import { maskUrl } from './net.ts';

const MAX_BODY = 256 * 1024; // bytes of a response body that are read and kept
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$|secret|token|signature|key|auth|password|session|credential/i;
// Kept visible: duplicate-request tests need to compare them, and they carry no credentials.
const PUBLIC_HEADER = /^(x-)?idempotency-key$|^www-authenticate$|^(x-)?(request|correlation|session)-id$/i;

/** The `request` input of the tools that call the app under test. */
export const requestSchema = z.object({
  method: z.string().default('GET'),
  url: z.url(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional().describe('JSON body. Strings are sent as-is.'),
});
export type HttpRequest = z.infer<typeof requestSchema>;

export const maskHeaders = (h: Record<string, string> = {}) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SECRET_HEADER.test(k) && !PUBLIC_HEADER.test(k) ? '***' : v]));

// Read at most MAX_BODY bytes, so a huge response cannot fill the database or the dashboard.
async function readBody(r: Response, parse: (text: string) => unknown) {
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
    return parse(text);
  } catch {
    return text;
  }
}

// JSON.parse that keeps a number with more than 15 significant digits as its source text, so 1000000000000000001 does not become 1e18.
function parseExact(text: string) {
  const reviver = (_key: string, value: unknown, context?: { source: string }) =>
    typeof value === 'number' && context && context.source.replace(/e.*$/i, '').replace(/\D/g, '').replace(/^0+/, '').length > 15 ? context.source : value;
  return JSON.parse(text, reviver as Parameters<typeof JSON.parse>[1]);
}

/**
 * Send a request (timeout 30 s, redirects not followed). `url` is already rewritten for Docker. Throws ToolError when nothing came back.
 * With `exact`, a JSON number with more than 15 significant digits comes back as a string of its digits.
 */
export async function sendRequest(req: HttpRequest, url: string, exact = false) {
  const started = performance.now();
  const body = req.body === undefined ? undefined : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
  const headers = { ...(body && typeof req.body !== 'string' ? { 'content-type': 'application/json' } : {}), ...req.headers };
  let r: Response;
  try {
    r = await fetch(url, { method: req.method, headers, body, signal: AbortSignal.timeout(30_000), redirect: 'manual' });
  } catch (err) {
    throw new ToolError(`Request to ${maskUrl(url)} failed: ${(err as Error).cause ?? (err as Error).message}`);
  }
  const ms = Math.round(performance.now() - started);
  const got: Record<string, string> = Object.fromEntries(r.headers);
  // Headers objects fold repeated Set-Cookie headers; keep every cookie for the agent.
  if (r.headers.getSetCookie().length > 1) got['set-cookie'] = r.headers.getSetCookie().join('\n');
  return { status: r.status, headers: got, body: await readBody(r, exact ? parseExact : JSON.parse), duration_ms: ms };
}

type Step = { request: { url: string; headers?: Record<string, string> }; response?: { headers?: Record<string, string> } };
/** Copy that is safe to store: secret headers and URL secrets masked, in both the request and the response. */
export const maskStep = <T extends Step>(s: T): T => ({
  ...s,
  request: { ...s.request, url: maskUrl(s.request.url), headers: maskHeaders(s.request.headers) },
  ...(s.response ? { response: { ...s.response, headers: maskHeaders(s.response.headers) } } : {}),
});
