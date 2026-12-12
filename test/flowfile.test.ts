import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deepMerge, FlowFileError, parseFlow, resolve, stepSeed, type Scope } from '../src/flowfile.ts';
import { toolsByName } from '../src/invoke.ts';

const scope = (over: Partial<Scope> = {}): Scope => ({ vars: { base: 'http://app', n: 2 }, env: { TOKEN: 't0k' }, seed: 7, steps: {}, ...over });

test('a minimal flow gets defaults: seed 1, no vars, one happy scenario', () => {
  const f = parseFlow('flow: demo\nsteps:\n  - id: who\n    tool: persona\n    args: { country: IN }\n', 'demo.yaml', toolsByName);
  assert.equal(f.seed, 1);
  assert.deepEqual(f.vars, {});
  assert.deepEqual(f.scenarios, { happy: {} });
  assert.deepEqual(f.steps[0], { id: 'who', tool: 'persona', args: { country: 'IN' } });
});

test('flow files with mistakes fail with the file name and the field', () => {
  const bad = (yaml: string, pattern: RegExp) => assert.throws(() => parseFlow(yaml, 'f.yaml', toolsByName), (e: Error) => e instanceof FlowFileError && /^f\.yaml: /.test(e.message) && pattern.test(e.message));
  bad('flow: [', /not valid YAML/);
  bad('flow: Not Kebab\nsteps: [{ id: a, tool: persona }]', /flow: Use a kebab-case name/);
  bad('flow: a\nsteps: []', /steps/);
  bad('flow: a\nsteps: [{ id: a, tool: persona }, { id: a, tool: bank }]', /Duplicate step id a/);
  bad('flow: a\nsteps: [{ id: a, tool: nope }]', /steps\.a: unknown tool nope/);
  bad('flow: a\nsteps: [{ id: a, tool: start_run }]', /start_run is not a step/);
  bad('flow: a\nsteps: [{ id: a, tool: persona }]\nscenarios: { x: { steps: { b: { skip: true } } } }', /No step with id b\. Step ids: a/);
  bad('flow: a\nsteps: [{ id: seed, tool: persona }]', /reserved reference names/);
  bad('flow: a\nsteps: [{ id: a, tool: persona }]\nscenarios: {}', /at least one scenario/);
  bad('flow: a\nsteps: [{ id: a, tool: persona, extra: 1 }]', /extra/);
});

test('references resolve vars, env, seed and earlier step outputs, keeping types for whole-string references', () => {
  const s = scope({ steps: { customer: { response: { body: { id: 'cus_1', items: [{ amount: '10.50' }] } } } } });
  assert.equal(resolve('${vars.n}', s), 2);
  assert.equal(resolve('${vars.base}/customers/${customer.response.body.id}/kyc', s), 'http://app/customers/cus_1/kyc');
  assert.equal(resolve('${customer.response.body.items[0].amount}', s), '10.50');
  assert.deepEqual(resolve({ h: { authorization: 'Bearer ${env.TOKEN}' }, list: ['${seed}'] }, s), { h: { authorization: 'Bearer t0k' }, list: [7] });
  assert.equal(resolve('n is ${vars.n}', s), 'n is 2');
  assert.equal(resolve('literal $${vars.n}', s), 'literal ${vars.n}');
  assert.match(String(resolve('${uuid}', s)), /^[0-9a-f-]{36}$/);
});

test('a missing reference says exactly what is missing', () => {
  const s = scope({ steps: { customer: { id: 'cus_1' } } });
  assert.throws(() => resolve('${env.NOPE}', s), /environment variable NOPE is not set/);
  assert.throws(() => resolve('${vars.nope}', s), /no var nope/);
  assert.throws(() => resolve('${later.id}', s), /no earlier step with id later/);
  assert.throws(() => resolve('${customer.name}', s), /step customer has no name/);
  assert.throws(() => resolve('${customer.constructor}', s), /step customer has no constructor/, 'inherited properties are not values');
  assert.throws(() => resolve('${toString.x}', s), /no earlier step with id toString/);
});

test('deepMerge merges objects and replaces arrays and values', () => {
  assert.deepEqual(deepMerge({ a: 1, b: { c: 1, d: [1, 2] } }, { b: { c: 2, d: [3] }, e: 1 }), { a: 1, b: { c: 2, d: [3] }, e: 1 });
  assert.deepEqual(deepMerge({ a: 1 }, undefined), { a: 1 });
});

test('step seeds are stable, differ per step and stay in the generator range', () => {
  assert.equal(stepSeed(1, 'customer'), stepSeed(1, 'customer'));
  assert.notEqual(stepSeed(1, 'customer'), stepSeed(1, 'payer'));
  assert.notEqual(stepSeed(1, 'customer'), stepSeed(2, 'customer'));
  for (const id of ['a', 'customer', 'x'.repeat(50)]) assert.ok(stepSeed(4_000_000_000, id) < 2 ** 31);
});
