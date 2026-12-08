import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tools } from '../src/tools/index.ts';
import { loadSpec, parseSpec, loadSpecDocument } from '../src/spec.ts';
import { proposeOrder } from '../src/flow.ts';
import { ToolError } from '../src/tools/tool.ts';

const SAMPLE = 'examples/stablecoin-payin.openapi.yaml';
const tool = (name: string) => tools.find((t) => t.name === name)!;
const call = (name: string, args: unknown) => tool(name).run(args as never, {} as never) as Promise<any>;

test('reads the sample spec: operations, fields and $refs', async () => {
  const spec = await loadSpec(SAMPLE);
  assert.equal(spec.title, 'Acme Pay-in API');
  assert.equal(spec.format, 'openapi 3.1.0');
  assert.equal(spec.operations.length, 10);
  assert.deepEqual(spec.warnings, []);

  const customer = spec.operations.find((o) => o.operationId === 'createCustomer')!;
  const byName = Object.fromEntries(customer.request!.fields.map((f) => [f.name, f]));
  assert.equal(byName.email.format, 'email');
  assert.equal(byName['address.postal_code'].required, true, 'required through a $ref and a nested object');
  assert.equal(byName['address.line2'].required, false);
  assert.deepEqual(customer.header_params.map((h) => h.name), ['Idempotency-Key']);
  // allOf: the response has the input fields plus id and status.
  assert.deepEqual(customer.response!.fields.slice(0, 2).map((f) => f.name), ['id', 'status']);
  assert.ok(customer.response!.fields.some((f) => f.name === 'address.city'));

  const kyc = spec.operations.find((o) => o.operationId === 'submitKyc')!;
  assert.deepEqual(kyc.path_params.map((p) => p.name), ['customer_id'], 'path-level $ref parameter');
  assert.equal(kyc.response!.status, '202');
  const list = spec.operations.find((o) => o.operationId === 'listPayins')!;
  assert.ok(list.response!.fields.some((f) => f.name === '[].id'), 'array root');
});

test('webhooks and callbacks are listed separately', async () => {
  const { webhooks } = await loadSpec(SAMPLE);
  const hook = webhooks.find((w) => w.source === 'webhooks')!;
  assert.equal(hook.name, 'payinEvent');
  assert.ok(hook.event_types!.includes('payin.completed'));
  const cb = webhooks.find((w) => w.source === 'callbacks')!;
  assert.equal(cb.parent, 'POST /payins');
  assert.equal(cb.url, '{$request.body#/callback_url}');
  assert.ok(cb.payload.some((f) => f.name === 'data.tx_hash'));
});

test('proposed order puts producers before consumers, creates before reads, with reasons', async () => {
  const steps = proposeOrder(await loadSpec(SAMPLE));
  const pos = (op: string) => steps.findIndex((s) => s.operation === op);
  assert.equal(steps[0].operation, 'POST /auth/token');
  assert.ok(pos('POST /customers') < pos('POST /customers/{customer_id}/kyc'));
  assert.ok(pos('POST /customers/{customer_id}/kyc') < pos('POST /payin-accounts'), 'KYC before money');
  assert.ok(pos('POST /payin-accounts') < pos('POST /payins'));
  assert.ok(pos('POST /payins') < pos('GET /payins/{payin_id}'));
  assert.ok(pos('GET /payins/{payin_id}') < pos('POST /payins/{payin_id}/cancel'), 'actions after reads');
  assert.ok(pos('POST /payins/{payin_id}/cancel') < pos('GET /payins'), 'lists last');
  const payin = steps[pos('POST /payins')];
  assert.deepEqual(payin.needs, [
    { field: 'customer_id', from: 'POST /customers', from_field: 'id' },
    { field: 'payin_account_id', from: 'POST /payin-accounts', from_field: 'id' },
  ]);
  assert.match(payin.reasons[0], /needs `customer_id`, returned as `id` by POST \/customers/);
});

test('describe_flow with a spec adds country, field suggestions and the goal', async () => {
  const out = await call('describe_flow', { spec: SAMPLE, goal: 'Test my INR pay-in flow' });
  assert.equal(out.mode, 'spec');
  assert.equal(out.country, 'IN');
  const accounts = out.proposed_order.find((s: any) => s.operation === 'POST /payin-accounts');
  assert.equal(accounts.fill['bank_account.ifsc'], 'bank(rail=account).details.ifsc (high)');
  assert.equal(accounts.fill.payer_vpa, 'bank(rail=upi).details.vpa (high)');
  assert.equal(accounts.matches_goal, true);
  assert.equal(out.operations.length, 10);
  assert.equal(out.recipe.length, 7);
});

test('describe_flow without a spec returns the catalog, building blocks and the recipe', async () => {
  const out = await call('describe_flow', { goal: 'USD payout by ACH' });
  assert.equal(out.mode, 'catalog');
  assert.deepEqual(out.recipe.map((r: any) => r.name), ['discover', 'map', 'generate', 'execute', 'inject', 'check', 'report']);
  assert.ok(out.catalog.some((c: any) => c.generator === 'bank(rail=ach).details.routing_number'));
  assert.ok(out.building_blocks.some((b: any) => b.block === 'Devnet wallet'));
  assert.deepEqual(out.suggested_flows.map((f: any) => f.flow), ['Payout (USDC to local currency)']);
  assert.equal(out.country_hint, 'US');
});

test('map_fields reads an operation from the spec and carries ids', async () => {
  const out = await call('map_fields', { spec: SAMPLE, operationId: 'POST /payins' });
  assert.equal(out.mapped.find((m: any) => m.field === 'destination.address').generator, 'wallet_create.address');
  assert.deepEqual(out.carry.map((c: any) => c.field), ['customer_id', 'payin_account_id']);
  assert.ok(!out.unmatched.some((u: any) => u.field === 'customer_id'));
  assert.ok(out.unmatched.some((u: any) => u.field === 'amount' && u.hint));

  const kyc = await call('map_fields', { spec: SAMPLE, operationId: 'submitKyc' });
  assert.equal(kyc.country, 'IN', 'inferred from aadhaar');
  assert.deepEqual(kyc.carry.map((c: any) => c.field), ['customer_id']);
});

test('map_fields rejects bad calls with ToolError', async () => {
  await assert.rejects(call('map_fields', {}), ToolError);
  await assert.rejects(call('map_fields', { spec: SAMPLE }), ToolError);
  await assert.rejects(call('map_fields', { spec: SAMPLE, operationId: 'nope' }), /Available: .*createCustomer/);
});

test('Swagger 2.0 and OpenAPI 3.0 JSON, inline', async () => {
  const swagger = JSON.stringify({
    swagger: '2.0',
    info: { title: 'Old', version: '1' },
    host: 'api.example.com',
    basePath: '/v1',
    schemes: ['https'],
    paths: {
      '/accounts': {
        post: {
          operationId: 'createAccount',
          parameters: [{ in: 'body', name: 'body', required: true, schema: { $ref: '#/definitions/Account' } }],
          responses: { '201': { description: 'ok', schema: { $ref: '#/definitions/Created' } } },
        },
      },
      '/accounts/{id}': { get: { parameters: [{ in: 'path', name: 'id', required: true, type: 'string' }], responses: { '200': { description: 'ok' } } } },
    },
    definitions: {
      Account: { type: 'object', required: ['ifsc'], properties: { ifsc: { type: 'string' }, holder: { type: 'string' } } },
      Created: { type: 'object', properties: { id: { type: 'string' } } },
    },
  });
  const spec = await loadSpec(swagger);
  assert.equal(spec.format, 'swagger 2.0');
  assert.deepEqual(spec.servers, ['https://api.example.com/v1']);
  assert.deepEqual(spec.operations[0].request!.fields.map((f) => [f.name, f.required]), [['ifsc', true], ['holder', false]]);
  assert.deepEqual(proposeOrder(spec).map((s) => s.operation), ['POST /accounts', 'GET /accounts/{id}'], '{id} resolves to the accounts creator');

  const oas30 = await loadSpec(JSON.stringify({ openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: { '/p': { get: { responses: { '200': { description: 'ok' } } } } } }));
  assert.equal(oas30.operations.length, 1);
});

test('oneOf, nullable types, recursive schemas and external refs do not break parsing', () => {
  const spec = parseSpec({
    openapi: '3.1.0',
    info: { title: 't', version: '1' },
    paths: {
      '/x': {
        post: {
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    maybe: { type: ['string', 'null'], format: 'email' },
                    pay: { oneOf: [{ type: 'object', required: ['vpa'], properties: { vpa: { type: 'string' } } }, { type: 'object', properties: { ifsc: { type: 'string' } } }] },
                    node: { $ref: '#/components/schemas/Node' },
                    other: { $ref: 'https://elsewhere.example/schema.json' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'ok' } },
        },
      },
    },
    components: { schemas: { Node: { type: 'object', properties: { value: { type: 'string' }, child: { $ref: '#/components/schemas/Node' } } } } },
  });
  const f = Object.fromEntries(spec.operations[0].request!.fields.map((x) => [x.name, x]));
  assert.equal(f.maybe.type, 'string');
  assert.equal(f['pay.vpa'].required, false, 'oneOf members are never required');
  assert.ok(f['pay.ifsc']);
  assert.ok(f['node.value']);
  assert.ok(Object.keys(f).length < 10, 'recursion stops');
  assert.ok(spec.warnings.some((w) => w.includes('External $ref')));
});

test('files: only spec extensions are read; missing and malformed input give ToolError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-spec-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'secrets.txt'), 'password: hunter2');
  writeFileSync(join(dir, 'bad.yaml'), 'openapi: [unclosed');
  writeFileSync(join(dir, 'notspec.json'), '{"hello": 1}');
  await assert.rejects(loadSpec(join(dir, 'secrets.txt')), /Only \.json, \.yaml and \.yml/);
  await assert.rejects(loadSpec(join(dir, 'missing.yaml')), /not found/);
  await assert.rejects(loadSpec(join(dir, 'bad.yaml')), (e: Error) => e instanceof ToolError && /not valid JSON or YAML/.test(e.message) && !e.message.includes('\n'));
  await assert.rejects(loadSpec(join(dir, 'notspec.json')), /OpenAPI 3\.x or Swagger/);
  await assert.rejects(loadSpec('ftp://example.com/spec.yaml'), /http and https/);
  await assert.rejects(loadSpec('   '), ToolError);
});

test('URLs: fetched with a size limit', async () => {
  const yaml = 'openapi: 3.0.0\ninfo: { title: Served, version: "1" }\npaths: {}\n';
  const server = createServer((req, res) => {
    if (req.url === '/spec.yaml') res.writeHead(200, { 'content-type': 'application/yaml' }).end(yaml);
    else if (req.url === '/big') {
      res.writeHead(200);
      res.end(Buffer.alloc(6 * 1024 * 1024, 'a'));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await loadSpec(`${base}/spec.yaml`)).title, 'Served');
  await assert.rejects(loadSpec(`${base}/big`), /larger than 5 MB/);
  await assert.rejects(loadSpec(`${base}/nothing`), /HTTP 404/);
  assert.equal((await loadSpecDocument(yaml)).openapi, '3.0.0', 'inline YAML');
});

test('goal keywords match whole words and their plurals', async () => {
  const { readGoal } = await import('../src/flow.ts');
  const flows = (g: string) => readGoal(g).flows.map((f) => f.flow);
  assert.ok(flows('payouts in India').some((f) => f.startsWith('Payout')));
  assert.ok(flows('USDC deposits').some((f) => f.startsWith('Pay-in')));
  assert.ok(!flows('discard old data').some((f) => f.startsWith('Card')));
  assert.equal(readGoal('let us test pay-ins').country, undefined, 'lower-case us is the pronoun');
  assert.equal(readGoal('US payouts').country, 'US');
});
