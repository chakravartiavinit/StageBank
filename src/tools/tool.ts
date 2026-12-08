import type { z } from 'zod';
import type { Db, EventInput } from '../db.ts';

/** What a tool gets besides its arguments. The server fills it in for MCP and REST calls alike. */
export interface ToolContext {
  /** MCP session id, or undefined for dashboard and REST calls. */
  sessionId?: string;
  /** Run that is open in this session, if any. Events and entities are filed under it. */
  runId?: number;
  db: Db;
  /** Folder for local state (SQLite file and any key files). */
  dataDir: string;
  /** Save a piece of generated data (persona, PAN, bank account, wallet) against this tool call. */
  entity(kind: string, label: string, data: unknown): void;
  /** Record an extra event (HTTP call, webhook, chain transaction, check) in this session and run. */
  record(event: Omit<EventInput, 'sessionId' | 'runId'>): void;
}

export interface Tool<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  /** Written for the agent: what the tool does and when to use it. */
  description: string;
  input: S;
  run(args: z.infer<z.ZodObject<S>>, ctx: ToolContext): unknown;
  /** Copy of the arguments that is safe to store: mask secrets here. Defaults to the arguments as given. */
  redact?(args: z.infer<z.ZodObject<S>>): unknown;
  /** Copy of the output that is safe to store, such as a wallet without its private key. The caller still gets the full output. */
  redactOutput?(output: any): unknown;
}

/** A wrong request from the caller (bad country, unknown network). Shown as-is; REST answers 400. */
export class ToolError extends Error {}

// Erases the shape type so tools with different inputs fit in one list.
export const defineTool = <S extends z.ZodRawShape>(tool: Tool<S>) => tool as unknown as Tool;
