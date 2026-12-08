import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer } from '../src/server.ts';
import { persona } from '../src/persona.ts';

test('persona fields agree and follow Indian formats', () => {
  const today = new Date('2026-12-09T00:00:00Z');
  const p = persona({ seed: 7, city: 'Pune', today });
  assert.equal(p.test, true);
  assert.equal(p.expect, 'valid');
  assert.match(p.phone, /^\+91[6-9]\d{9}$/);
  assert.match(p.ids.pan!, /^[A-Z]{3}P[A-Z]\d{4}[A-Z]$/);
  assert.equal(p.ids.pan![4], p.name.last[0]);
  assert.equal(p.address.city, 'Pune');
  assert.match(p.address.postal_code, /^411\d{3}$/);
  assert.match(p.email, /@example\.com$/);
  assert.ok(today.getUTCFullYear() - Number(p.dob.slice(0, 4)) >= 21);
  assert.deepEqual(persona({ seed: 7, city: 'Pune', today }), p, 'same seed gives the same persona');
});

test('invalid cases break exactly the named field', () => {
  const today = new Date('2026-12-09T00:00:00Z');
  const base = persona({ seed: 3, city: 'Delhi', today });
  const pin = persona({ seed: 3, city: 'Delhi', today, invalid: 'pincode_city_mismatch' });
  assert.equal(pin.expect, 'invalid');
  assert.ok(pin.reason);
  assert.notEqual(pin.address.postal_code.slice(0, 2), '11');
  assert.equal(persona({ country: 'US', city: 'Austin', seed: 1 }).address.state, 'TX');
  assert.equal(pin.phone, base.phone);
  assert.doesNotMatch(persona({ seed: 3, invalid: 'phone_wrong_length', today }).phone, /^\+91[6-9]\d{9}$/);
  assert.doesNotMatch(persona({ seed: 3, invalid: 'pan_bad_format', today }).ids.pan!, /^[A-Z]{5}\d{4}[A-Z]$/);
  assert.equal(persona({ seed: 3, invalid: 'dob_under_18', today }).dob, '2009-12-09');
  assert.throws(() => persona({ country: 'XX' }), /not supported/);
});

test('an MCP tool call is recorded under its session and visible to the dashboard API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stagebank-test-'));
  const app = await startServer({ port: 0, dataDir: dir });
  const client = new Client({ name: 'smoke-test', version: '0.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`)));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ['persona', 'describe_flow', 'map_fields']) assert.ok(names.includes(n), `${n} is listed`);

    const res = await client.callTool({ name: 'persona', arguments: { country: 'IN', city: 'Mumbai', seed: 1 } });
    const [content] = res.content as { text: string }[];
    assert.equal(JSON.parse(content.text).address.city, 'Mumbai');

    const events = await getJson(`${app.url}/api/events`);
    const call = events.find((e: any) => e.kind === 'tool' && e.name === 'persona');
    assert.ok(call.session_id, 'tool event carries the MCP session id');

    const sessions = await getJson(`${app.url}/api/sessions`);
    assert.equal(sessions[0].client, 'smoke-test');
    assert.equal(sessions[0].id, call.session_id);

    const detail = await getJson(`${app.url}/api/sessions/${call.session_id}`);
    assert.equal(detail.entities[0].kind, 'persona', 'generated data is saved as an entity');

    const viaRest = await fetch(`${app.url}/api/tools/persona`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ country: 'IN', city: 'Pune', seed: 1 }) });
    assert.equal(((await viaRest.json()) as any).address.city, 'Pune');
    const bad = await fetch(`${app.url}/api/tools/persona`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ country: 'IN', city: 'Atlantis' }) });
    assert.equal(bad.status, 400);
    const listed = await getJson(`${app.url}/api/tools`);
    assert.equal(listed[0].inputSchema.type, 'object');

    assert.equal(await statusWithHost(app.url, 'evil.example'), 403, 'requests for other hosts are refused');
  } finally {
    await client.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function statusWithHost(base: string, host: string) {
  const { hostname, port } = new URL(base);
  return new Promise<number | undefined>((resolve, reject) => {
    request({ hostname, port, path: '/health', headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on('error', reject)
      .end();
  });
}

// Test-only: API responses are checked field by field, so loose typing is fine here.
async function getJson(url: string): Promise<any> {
  return (await fetch(url)).json();
}
