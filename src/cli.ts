#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { openDb } from './db.ts';
import { findFlowFiles, FlowFileError, loadFlow } from './flowfile.ts';
import { createInvoker, toolsByName } from './invoke.ts';
import { runFlow, type ScenarioResult } from './runner.ts';
import { defaultDataDir, startServer, version } from './server.ts';
import { serveStdio } from './stdio.ts';

const USAGE = `Stagebank ${version}: LocalStack for stablecoin neobanks

Usage:
  stagebank up      Start the server: dashboard, REST API and MCP over HTTP at /mcp
  stagebank mcp     Serve MCP over stdio, for clients without HTTP support.
                    Uses the running server, or starts one in the same process.
  stagebank run [paths...] [--scenario name]... [--var key=value]... [--seed n] [--json]
                    Run saved flows without an agent, for CI. Paths are flow
                    files or folders (default .stagebank/flows). --var replaces
                    a flow var, such as base_url=http://app:3000. Exits 1 when
                    a scenario fails, 2 when a flow file or an argument is
                    invalid or no flow file is found.

Environment:
  PORT                     Port (default 4810)
  HOST                     Interface (default 127.0.0.1)
  STAGEBANK_DATA           Data folder (default ~/.stagebank)
  STAGEBANK_ALLOWED_HOSTS  Extra Host headers to accept, comma-separated
  STAGEBANK_URL            Server for "stagebank mcp" (default http://127.0.0.1:$PORT)`;

const [command = 'up'] = process.argv.slice(2);

if (command === 'mcp') {
  await serveStdio();
} else if (command === 'run') {
  process.exitCode = await runCommand(process.argv.slice(3));
} else if (command === 'up') {
  const app = await startServer();
  console.log(`Stagebank is running

  Dashboard  ${app.url}
  MCP        ${app.url}/mcp

Connect Claude Code:
  claude mcp add --transport http stagebank ${app.url}/mcp`);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, async () => {
      await app.close();
      process.exit(0);
    });
  }
} else {
  console.error(USAGE);
  process.exit(command === 'help' || command === '--help' ? 0 : 1);
}

async function runCommand(argv: string[]): Promise<number> {
  let opts;
  try {
    opts = parseArgs({ args: argv, allowPositionals: true, options: { scenario: { type: 'string', multiple: true }, var: { type: 'string', multiple: true }, seed: { type: 'string' }, json: { type: 'boolean' } } });
  } catch (err) {
    console.error(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { positionals, values } = opts;
  const seed = values.seed === undefined ? undefined : Number(values.seed);
  if (values.seed !== undefined && !/^\d+$/.test(values.seed)) {
    console.error(`--seed must be a whole number, got ${values.seed}`);
    return 2;
  }
  const vars: Record<string, string> = {};
  for (const kv of values.var ?? []) {
    const eq = kv.indexOf('=');
    if (eq < 1) {
      console.error(`--var needs key=value, got ${kv}`);
      return 2;
    }
    vars[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  let flows;
  try {
    flows = findFlowFiles(positionals.length ? positionals : ['.stagebank/flows']).map((f) => loadFlow(f, toolsByName));
  } catch (err) {
    if (!(err instanceof FlowFileError)) throw err;
    console.error(err.message);
    return 2;
  }
  if (!flows.length) {
    console.error('No flow files found.');
    return 2;
  }
  const scenarios = values.scenario?.flatMap((s) => s.split(',')).filter(Boolean);
  const dataDir = defaultDataDir();
  const db = openDb(dataDir);
  const invoke = createInvoker({ db, dataDir, record: db.record });
  const results: ScenarioResult[] = [];
  try {
    for (const flow of flows) {
      // With --scenario, a flow that has none of the named scenarios is skipped instead of failing.
      const wanted = scenarios?.filter((s) => s in flow.scenarios);
      if (scenarios && !wanted?.length) continue;
      const done = await runFlow(flow, { db, invoke, scenarios: wanted, seed, vars });
      results.push(...done);
      if (!values.json) printFlow(flow.flow, done);
    }
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  } finally {
    db.close();
  }
  if (scenarios && !results.length) {
    console.error(`No flow has a scenario named ${scenarios.join(', ')}.`);
    return 2;
  }
  const failed = results.filter((r) => !r.ok).length;
  if (values.json) console.log(JSON.stringify({ passed: results.length - failed, failed, results }, null, 2));
  else console.log(`\n${results.length} scenario${results.length === 1 ? '' : 's'}: ${results.length - failed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}

function printFlow(flow: string, results: ScenarioResult[]) {
  console.log(flow);
  for (const r of results) {
    const ms = r.steps.reduce((n, s) => n + s.ms, 0);
    console.log(r.ok ? `  PASS ${r.scenario} (${r.steps.length} steps, ${ms} ms)` : `  FAIL ${r.scenario} at ${r.failure!.step}: ${r.failure!.reason}`);
  }
}
