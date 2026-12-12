import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function stagebank(args: string[], env: Record<string, string>, cwd?: string) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [cli, 'run', ...args], { env: { ...process.env, ...env }, cwd }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

test('stagebank run exits 0 when every scenario passes, 1 when one fails, 2 for a bad flow file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-cli-'));
  const app = createServer((req, res) => res.writeHead(req.url === '/ok' ? 200 : 500).end('{}'));
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  t.after(() => {
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const flows = join(dir, '.stagebank', 'flows');
  mkdirSync(flows, { recursive: true });
  writeFileSync(
    join(flows, 'health.yaml'),
    `flow: health
steps:
  - id: ping
    tool: record_step
    args: { name: ping, request: { url: '\${env.APP_URL}/ok' }, expect_status: 200 }
scenarios:
  happy: {}
  broken: { steps: { ping: { args: { request: { url: '\${env.APP_URL}/down' } } } } }
`,
  );
  const env = { APP_URL: `http://127.0.0.1:${(app.address() as { port: number }).port}`, STAGEBANK_DATA: join(dir, 'data') };

  const happy = await stagebank(['--scenario', 'happy'], env, dir);
  assert.equal(happy.code, 0, happy.stderr);
  assert.match(happy.stdout, /health\n {2}PASS happy \(1 steps, \d+ ms\)/);
  assert.match(happy.stdout, /1 scenario: 1 passed, 0 failed/);

  const all = await stagebank([flows], env);
  assert.equal(all.code, 1);
  assert.match(all.stdout, /FAIL broken at ping: Expected status 200, got 500/);

  const json = await stagebank([join(flows, 'health.yaml'), '--json', '--scenario', 'broken'], env);
  assert.equal(json.code, 1);
  const report = JSON.parse(json.stdout);
  assert.equal(report.failed, 1);
  assert.equal(report.results[0].failure.step, 'ping');

  const viaVar = join(dir, 'var.yaml');
  writeFileSync(viaVar, `flow: via-var\nvars: { base_url: http://127.0.0.1:1 }\nsteps:\n  - { id: ping, tool: record_step, args: { name: ping, request: { url: '\${vars.base_url}/ok' }, expect_status: 200 } }\n`);
  assert.equal((await stagebank([viaVar, '--var', `base_url=${env.APP_URL}`], env)).code, 0, '--var points the flow at another host');
  assert.equal((await stagebank([viaVar, '--var', 'oops'], env)).code, 2);

  assert.equal((await stagebank(['--scenario', 'nope'], env, dir)).code, 2);
  assert.equal((await stagebank(['--seed', 'x'], env, dir)).code, 2);
  assert.equal((await stagebank(['--seed', ''], env, dir)).code, 2);
  writeFileSync(join(dir, 'bad.yaml'), 'flow: bad\nsteps: [{ id: a, tool: nope }]\n');
  const bad = await stagebank([join(dir, 'bad.yaml')], env);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /bad\.yaml: steps\.a: unknown tool nope/);
});
