// A tiny local JSON-RPC server standing in for a chain RPC, so wallet tests need no network.
import { createServer, type Server } from 'node:http';

type Handler = unknown | ((params: unknown[]) => unknown);

export interface MockRpc {
  url: string;
  /** Method names in the order they were called. */
  calls: string[];
  /** Params of every call, by method. */
  params: Record<string, unknown[][]>;
  set(method: string, handler: Handler): void;
  close(): Promise<void>;
}

export async function mockRpc(handlers: Record<string, Handler>): Promise<MockRpc> {
  const table = new Map(Object.entries(handlers));
  const calls: string[] = [];
  const params: Record<string, unknown[][]> = {};
  const answer = (req: { id: number; method: string; params?: unknown[] }) => {
    calls.push(req.method);
    (params[req.method] ??= []).push(req.params ?? []);
    if (!table.has(req.method)) return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `mock: no handler for ${req.method}` } };
    const h = table.get(req.method);
    try {
      return { jsonrpc: '2.0', id: req.id, result: typeof h === 'function' ? (h as (p: unknown[]) => unknown)(req.params ?? []) : h };
    } catch (err) {
      return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: (err as Error).message } };
    }
  };
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    calls,
    params,
    set: (m, h) => void table.set(m, h),
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}

/** ABI encoding of a uint256 result, as eth_call answers it. */
export const uint256 = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}`;
export const hex = (n: bigint | number) => `0x${n.toString(16)}`;
