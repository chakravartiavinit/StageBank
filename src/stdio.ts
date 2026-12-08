// stdio adapter for MCP clients that cannot use HTTP. It forwards every request to the Stagebank
// server, so there is still one process that owns the database and the dashboard.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { startServer, version } from './server.ts';
import { MAX_TIMEOUT_SECONDS } from './chain/deposit.ts';

async function reachable(url: string) {
  try {
    return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
}

/** Serve MCP on stdin/stdout. Uses the server at `url`, or starts one in this process when none answers. */
export async function serveStdio(url = process.env.STAGEBANK_URL ?? `http://127.0.0.1:${process.env.PORT ?? 4810}`) {
  let app: Awaited<ReturnType<typeof startServer>> | undefined;
  if (!(await reachable(url))) {
    app = await startServer();
    url = app.url;
    console.error(`Stagebank started at ${url} (dashboard). Close this MCP client to stop it.`);
  }

  const server = new Server({ name: 'stagebank', version }, { capabilities: { tools: {} } });
  let upstream: Promise<Client> | undefined;
  // Connect on first use, so the dashboard shows the real client name (known only after initialize).
  const client = () =>
    (upstream ??= (async () => {
      const info = server.getClientVersion();
      const c = new Client({ name: `${info?.name ?? 'unknown'} (stdio)`, version: info?.version ?? '0.0.0' });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
      return c;
    })());

  server.setRequestHandler(ListToolsRequestSchema, async (req) => (await client()).listTools(req.params));
  // The SDK gives up after 60 s by default; wait_for_deposit and fund can take longer. Cancelling in the client cancels upstream.
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) =>
    (await client()).callTool(req.params, undefined, { timeout: (MAX_TIMEOUT_SECONDS + 60) * 1000, signal: extra.signal })
  );
  server.onclose = async () => {
    await app?.close();
    process.exit(0);
  };
  await server.connect(new StdioServerTransport());
}
