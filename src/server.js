import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { openDb } from './db.js';
import { persona, CITIES, INVALID_CASES } from './persona.js';

const dashboard = await readFile(new URL('../public/index.html', import.meta.url));

const personaShape = {
  country: z.enum(['IN']).default('IN').describe('ISO country code. Only IN in this version.'),
  city: z.enum(CITIES).optional().describe('City for the address; the pincode will belong to it.'),
  seed: z.number().int().optional().describe('Same seed gives the same persona. Omit for a random one.'),
  invalid: z.enum(Object.keys(INVALID_CASES)).optional().describe('Break one field on purpose to test rejection paths.'),
};
const personaInput = z.object(personaShape).strict();

export async function startServer({
  port = Number(process.env.PORT ?? 4810),
  host = process.env.HOST ?? '127.0.0.1',
  dataDir,
  allowedHosts = process.env.STAGEBANK_ALLOWED_HOSTS?.split(',').map((h) => h.trim()),
} = {}) {
  const db = openDb(dataDir);
  const transports = new Map();
  const listeners = new Set();

  // Every tool, API and session event goes through here: stored, then pushed to open dashboards.
  const record = (event) => {
    const row = db.record(event);
    for (const res of listeners) res.write(`data: ${JSON.stringify(row)}\n\n`);
    return row;
  };

  function buildMcp() {
    const mcp = new McpServer({ name: 'stagebank', version: pkg.version });
    mcp.registerTool(
      'persona',
      {
        title: 'Generate a test persona',
        description:
          'Generate a synthetic customer whose fields agree: name, email, phone, DOB, PAN and an address whose pincode belongs to its city. ' +
          'Use it for create-customer and KYC payloads. Pass `invalid` to get a persona that should be rejected, with the reason.',
        inputSchema: personaShape,
      },
      async (args, extra) => {
        const out = persona(args);
        record({ sessionId: extra.sessionId, kind: 'tool', name: 'persona', input: args, output: out });
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      }
    );
    return mcp;
  }

  async function handleMcp(req, res, body) {
    const sessionId = req.headers['mcp-session-id'];
    let transport = sessionId && transports.get(sessionId);
    if (!transport) {
      if (sessionId) return sendJson(res, 404, { error: 'Unknown MCP session. Start a new one with initialize.' });
      if (req.method !== 'POST' || !isInitializeRequest(body)) {
        return sendJson(res, 400, { error: 'No MCP session. Send an initialize request first.' });
      }
      const client = body.params?.clientInfo;
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => {
          transports.set(id, transport);
          db.startSession(id, client?.name);
          record({ sessionId: id, kind: 'session', name: 'started', input: client });
        },
      });
      transport.onclose = () => transport.sessionId && transports.delete(transport.sessionId);
      await buildMcp().connect(transport);
    }
    await transport.handleRequest(req, res, body);
  }

  const server = createServer(async (req, res) => {
    try {
      // Only answer requests addressed to this machine: blocks DNS-rebinding attacks from web pages.
      if (!hostAllowed(req.headers.host)) return sendJson(res, 403, { error: `Host ${req.headers.host} is not allowed` });

      const url = new URL(req.url, 'http://localhost');
      const body = req.method === 'POST' ? await readJson(req) : undefined;

      if (url.pathname === '/mcp') return await handleMcp(req, res, body);
      if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true, version: pkg.version });
      if (req.method === 'GET' && url.pathname === '/api/events') return sendJson(res, 200, db.events(Number(url.searchParams.get('limit') ?? 200)));
      if (req.method === 'GET' && url.pathname === '/api/sessions') return sendJson(res, 200, db.sessions());
      if (req.method === 'POST' && url.pathname === '/api/persona') {
        const parsed = personaInput.safeParse(body ?? {});
        if (!parsed.success) return sendJson(res, 400, { error: parsed.error.issues });
        const out = persona(parsed.data);
        record({ kind: 'api', name: 'persona', input: parsed.data, output: out });
        return sendJson(res, 200, out);
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write(': connected\n\n');
        listeners.add(res);
        req.on('close', () => listeners.delete(res));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(dashboard);
      }
      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof BadRequest) return sendJson(res, 400, { error: err.message });
      console.error(err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const actualPort = server.address().port;
  const allowed = new Set(allowedHosts ?? ['localhost', '127.0.0.1', `localhost:${actualPort}`, `127.0.0.1:${actualPort}`]);
  function hostAllowed(h) {
    return Boolean(h) && allowed.has(h);
  }

  return {
    url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${actualPort}`,
    async close() {
      for (const t of transports.values()) await t.close();
      for (const res of listeners) res.end();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

class BadRequest extends Error {}

async function readJson(req, limit = 1_000_000) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new BadRequest('Request body too large');
    chunks.push(chunk);
  }
  if (!size) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequest('Request body is not valid JSON');
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}
