import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stepsFromRun } from '../src/flow-from-run.ts';

test('stepsFromRun links values between steps, turns masked secrets into env and finds the base URL', () => {
  const { steps, vars, env } = stepsFromRun([
    { tool: 'describe_flow', input: { goal: 'pay-in' }, output: {} },
    { tool: 'persona', input: { country: 'IN' }, output: { name: { full: 'Ananya Banerjee' }, country: 'IN', sources: [{ id: 'x' }] } },
    {
      tool: 'record_step',
      input: { name: 'Create customer', request: { method: 'POST', url: 'http://localhost:4900/customers?api_key=***', headers: { authorization: '***' }, body: { full_name: 'Ananya Banerjee', country: 'IN', note: 'costs ${5}' } } },
      output: { request: { url: 'http://localhost:4900/customers' }, response: { status: 201, body: { id: 'cus_12345' } } },
    },
    { tool: 'record_step', input: { name: 'Create customer', request: { url: 'http://localhost:4900/customers/cus_12345/kyc' } }, output: {} },
    { tool: 'finish_run', input: { status: 'passed' }, output: {} },
  ]);
  assert.deepEqual(steps.map((s) => [s.id, s.tool]), [['persona', 'persona'], ['create_customer', 'record_step'], ['create_customer_2', 'record_step']]);
  assert.deepEqual(steps[1].args, {
    name: 'Create customer',
    request: {
      method: 'POST',
      url: '${vars.base_url}/customers?api_key=${env.API_KEY}',
      headers: { authorization: '${env.AUTHORIZATION}' },
      body: { full_name: '${persona.name.full}', country: 'IN', note: 'costs $${5}' },
    },
  });
  assert.equal((steps[2].args.request as { url: string }).url, '${vars.base_url}/customers/${create_customer.response.body.id}/kyc');
  assert.deepEqual(vars, { base_url: 'http://localhost:4900' });
  assert.deepEqual(env, ['API_KEY', 'AUTHORIZATION']);
});

test('a value inside an inserted reference is never replaced again', () => {
  const { steps } = stepsFromRun([
    { tool: 'record_step', input: { name: 'create customer', request: { method: 'POST', url: 'http://api.test/customers' } }, output: { response: { body: { id: 'cus_12345678', object: 'customer', status: 'pending' } } } },
    { tool: 'record_step', input: { name: 'kyc', request: { url: 'http://api.test/customers/cus_12345678/kyc' } }, output: {} },
  ]);
  assert.equal((steps[1].args.request as { url: string }).url, '${vars.base_url}/customers/${create_customer.response.body.id}/kyc');
});

test('base_url replaces only URLs that start with the shared origin', () => {
  const { steps, vars } = stepsFromRun([
    { tool: 'record_step', input: { name: 'a', request: { url: 'http://localhost:4900/customers' } }, output: { response: { body: { url: 'http://localhost:4900/customers/c_100001' } } } },
    { tool: 'record_step', input: { name: 'b', request: { url: 'http://localhost:4900/customers/c_100001' } }, output: {} },
    { tool: 'record_step', input: { name: 'c', request: { url: 'http://localhost:49001/other' } }, output: {} },
  ]);
  assert.deepEqual(vars, {}, 'two origins: no base_url');
  assert.equal((steps[1].args.request as { url: string }).url, '${a.response.body.url}');
  const one = stepsFromRun([
    { tool: 'record_step', input: { name: 'a', request: { url: 'http://localhost:4900' } }, output: { response: { body: { next: 'http://localhost:4900/x/n_123456' } } } },
    { tool: 'record_step', input: { name: 'b', request: { url: 'http://localhost:4900/x/n_123456/kyc' } }, output: {} },
  ]);
  assert.equal((one.steps[0].args.request as { url: string }).url, '${vars.base_url}');
  assert.equal((one.steps[1].args.request as { url: string }).url, '${a.response.body.next}/kyc', 'a URL that is already a reference is left alone');
});

test('expectations stay literal, so a saved check still checks', () => {
  const { steps } = stepsFromRun([
    { tool: 'record_step', input: { name: 'payin', request: { url: 'http://api.test/payins' } }, output: { response: { status: 201, body: { id: 'pay_123456', amount: '5000.00', state: 'pay_state_1' } } } },
    { tool: 'assert', input: { name: 'state', request: { url: 'http://api.test/payins/pay_123456' }, checks: [{ path: 'body.state', op: 'eq', expected: 'pay_state_1' }] }, output: {} },
    { tool: 'record_step', input: { name: 'again', request: { url: 'http://api.test/payins/pay_123456' }, expect_status: 201 }, output: {} },
  ]);
  assert.deepEqual(steps[1].args.checks, [{ path: 'body.state', op: 'eq', expected: 'pay_state_1' }]);
  assert.equal(steps[2].args.expect_status, 201);
  assert.equal((steps[1].args.request as { url: string }).url, '${vars.base_url}/payins/${payin.response.body.id}');
});

test('only id-like app values link; plain words, headers and echoes of the input do not', () => {
  const { steps } = stepsFromRun([
    {
      tool: 'record_step',
      input: { name: 'create', request: { url: 'http://api.test/c', body: { network: 'solana-devnet', ref: 'order_778899' } } },
      output: { response: { headers: { 'x-trace': 'trace_998877' }, body: { status: 'pending', kind: 'customer', network: 'solana-devnet', ref: 'order_778899', id: 'c_445566' } } },
    },
    { tool: 'record_step', input: { name: 'next', request: { url: 'http://api.test/c', body: { status: 'pending', kind: 'customer', network: 'solana-devnet', ref: 'order_778899', trace: 'trace_998877', parent: 'c_445566' } } }, output: {} },
  ]);
  assert.deepEqual((steps[1].args.request as { body: unknown }).body, { status: 'pending', kind: 'customer', network: 'solana-devnet', ref: 'order_778899', trace: 'trace_998877', parent: '${create.response.body.id}' });
});

test('numeric ids link as whole values and as URL path segments only', () => {
  const { steps } = stepsFromRun([
    { tool: 'record_step', input: { name: 'create', request: { url: 'http://api.test/c' } }, output: { response: { body: { id: 123456, amount: 5000 } } } },
    { tool: 'record_step', input: { name: 'read', request: { url: 'http://api.test/c/123456?page=1234567', body: { customer_id: 123456, amount: 5000, note: 'ref 123456' } } }, output: {} },
  ]);
  const req = steps[1].args.request as { url: string; body: unknown };
  assert.equal(req.url, '${vars.base_url}/c/${create.response.body.id}?page=1234567');
  assert.deepEqual(req.body, { customer_id: '${create.response.body.id}', amount: 5000, note: 'ref 123456' });
});

test('credential fields in bodies become env references', () => {
  const { steps, env } = stepsFromRun([
    { tool: 'record_step', input: { name: 'login', request: { method: 'POST', url: 'http://api.test/login', body: { username: 'demo', password: 'hunter2-secret', client_secret: 'cs_live_abc', nested: { api_key: 'k_1' } } } }, output: {} },
  ]);
  assert.deepEqual((steps[0].args.request as { body: unknown }).body, { username: 'demo', password: '${env.PASSWORD}', client_secret: '${env.CLIENT_SECRET}', nested: { api_key: '${env.API_KEY}' } });
  assert.deepEqual(env, ['API_KEY', 'CLIENT_SECRET', 'PASSWORD']);
});

test('step ids never take a reserved reference name', () => {
  const { steps } = stepsFromRun([{ tool: 'persona', input: { name: 'seed', country: 'IN' }, output: {} }]);
  assert.equal(steps[0].id, 'seed_step');
});
