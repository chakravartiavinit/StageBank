import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { openDb, type EventInput } from './db.ts';
import { createInvoker, parseArgs, toolsByName } from './invoke.ts';
import { tools } from './tools/index.ts';
import { ToolError } from './tools/tool.ts';

// src/ and dist/ both sit one level below the package root.
const root = new URL('../', import.meta.url);
export const version: string = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version;
const dashboard = readFileSync(new URL('public/index.html', root));
const toolList = tools.map((t) => ({
  name: t.name,
  title: t.title,
  description: t.description,
  inputSchema: z.toJSONSchema(z.object(t.input), { io: 'input' }),
}));

export interface ServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  allowedHosts?: string[];
}

/** ~/.stagebank, so every client (HTTP, stdio, any working folder) shares one database and keys stay out of project folders. */
export function defaultDataDir() {
  return process.env.STAGEBANK_DATA || join(homedir(), '.stagebank');
}

export async function startServer({
  port = Number(process.env.PORT ?? 4810),
  host = process.env.HOST ?? '127.0.0.1',
  dataDir = defaultDataDir(),
  allowedHosts = process.env.STAGEBANK_ALLOWED_HOSTS?.split(',').map((h) => h.trim()),
}: ServerOptions = {}) {
  const db = openDb(dataDir);
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const listeners = new Set<ServerResponse>();

  // Every tool, API and session event goes through here: stored, then pushed to open dashboards.
  const record = (event: EventInput) => {
    const row = db.record(event);
    for (const res of listeners) res.write(`data: ${JSON.stringify(row)}\n\n`);
    return row;
  };

  // MCP and REST both run tools through here, so every call is recorded the same way.
  const invoke = createInvoker({ db, dataDir, record });

  function buildMcp() {
    const mcp = new McpServer({ name: 'stagebank', version });
    for (const tool of tools) {
      mcp.registerTool(tool.name, { title: tool.title, description: tool.description, inputSchema: tool.input }, async (args, extra) => {
        try {
          const out = await invoke(tool, args, extra.sessionId, 'tool');
          return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
        } catch (err) {
          if (!(err instanceof ToolError)) console.error(err);
          return { isError: true, content: [{ type: 'text' as const, text: (err as Error).message }] };
        }
      });
    }
    return mcp;
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse, body: unknown) {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    let transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport) {
      if (sessionId) return sendJson(res, 404, { error: 'Unknown MCP session. Start a new one with initialize.' });
      if (req.method !== 'POST' || !isInitializeRequest(body)) {
        return sendJson(res, 400, { error: 'No MCP session. Send an initialize request first.' });
      }
      const client = body.params?.clientInfo;
      const t: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => {
          transports.set(id, t);
          db.startSession(id, client?.name);
          record({ sessionId: id, kind: 'session', name: 'started', input: client });
        },
      });
      t.onclose = () => {
        if (t.sessionId) transports.delete(t.sessionId);
      };
      await buildMcp().connect(t);
      transport = t;
    }
    await transport.handleRequest(req, res, body);
  }

  const server = createServer(async (req, res) => {
    try {
      // Only answer requests addressed to this machine: blocks DNS-rebinding attacks from web pages.
      if (!hostAllowed(req.headers.host)) return sendJson(res, 403, { error: `Host ${req.headers.host} is not allowed` });
      // Browsers send Origin on cross-site requests. Refuse other sites, so a web page cannot call tools (CSRF).
      if (req.headers.origin && !originAllowed(req.headers.origin)) {
        return sendJson(res, 403, { error: `Origin ${req.headers.origin} is not allowed` });
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      const body = req.method === 'POST' ? await readJson(req) : undefined;
      const param = (name: string) => url.searchParams.get(name);
      const limit = (fallback: number) => Math.min(Math.max(Math.trunc(Number(param('limit'))) || fallback, 1), 1000);

      if (path === '/mcp') return await handleMcp(req, res, body);
      if (req.method === 'GET' && path === '/health') return sendJson(res, 200, { ok: true, version });
      if (req.method === 'GET' && path === '/api/tools') return sendJson(res, 200, toolList);
      if (req.method === 'GET' && path === '/api/events') {
        const run = param('run');
        return sendJson(res, 200, db.events({ sessionId: param('session'), runId: run ? Number(run) || null : null, limit: limit(200) }));
      }
      if (req.method === 'GET' && path === '/api/sessions') return sendJson(res, 200, db.sessions());
      if (req.method === 'GET' && path === '/api/runs') return sendJson(res, 200, db.recentRuns(limit(200)));
      if (req.method === 'GET' && path === '/api/entities') return sendJson(res, 200, db.recentEntities(limit(500)));
      const runMatch = req.method === 'GET' && path.match(/^\/api\/runs\/(\d+)$/);
      if (runMatch) {
        const run = db.run(Number(runMatch[1]));
        if (!run) return sendJson(res, 404, { error: `Unknown run ${runMatch[1]}` });
        const entities = run.session_id ? (db.entities(run.session_id) as { run_id: number | null }[]).filter((e) => e.run_id === run.id) : [];
        return sendJson(res, 200, { run, session: run.session_id ? db.session(run.session_id) : null, entities, events: db.events({ runId: run.id, limit: 1000 }) });
      }
      const sessionMatch = req.method === 'GET' && path.match(/^\/api\/sessions\/([\w-]+)$/);
      if (sessionMatch) {
        const id = sessionMatch[1];
        const session = db.session(id);
        if (!session) return sendJson(res, 404, { error: `Unknown session ${id}` });
        return sendJson(res, 200, { session, runs: db.runs(id), entities: db.entities(id), events: db.events({ sessionId: id, limit: 1000 }) });
      }
      const toolMatch = req.method === 'POST' && path.match(/^\/api\/tools\/(\w+)$/);
      if (toolMatch) {
        // A web page can send text/plain without asking first, but not JSON. Requiring JSON closes cross-site calls.
        if (!req.headers['content-type']?.startsWith('application/json')) {
          return sendJson(res, 415, { error: 'Send the arguments as JSON with content-type: application/json' });
        }
        const tool = toolsByName.get(toolMatch[1]);
        if (!tool) return sendJson(res, 404, { error: `Unknown tool ${toolMatch[1]}` });
        const parsed = parseArgs(tool, body);
        if (!parsed.success) return sendJson(res, 400, { error: parsed.error.issues });
        try {
          return sendJson(res, 200, await invoke(tool, parsed.data, undefined, 'api'));
        } catch (err) {
          if (err instanceof ToolError) return sendJson(res, 400, { error: err.message });
          throw err;
        }
      }
      if (req.method === 'GET' && path === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write(': connected\n\n');
        listeners.add(res);
        req.on('close', () => listeners.delete(res));
        return;
      }
      if (req.method === 'GET' && path === '/') {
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

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const actualPort = (server.address() as { port: number }).port;
  // Port 80 is the only port a browser leaves out of the Host header, so bare names are allowed only there.
  const defaults = actualPort === 80 ? ['localhost', '127.0.0.1'] : [`localhost:${actualPort}`, `127.0.0.1:${actualPort}`];
  const allowed = new Set([...defaults, ...(allowedHosts ?? [])]);
  function hostAllowed(h: string | undefined) {
    return h !== undefined && allowed.has(h);
  }
  function originAllowed(origin: string) {
    try {
      return allowed.has(new URL(origin).host);
    } catch {
      return false;
    }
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

async function readJson(req: IncomingMessage, limit = 1_000_000): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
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

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}
