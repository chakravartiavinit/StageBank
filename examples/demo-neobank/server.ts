// Acme: a tiny INR-to-USDC pay-in API with bugs planted on purpose, for trying Stagebank.
// Do not copy this code. See README.md in this folder for the list of bugs (spoilers).
//
//   node examples/demo-neobank/server.ts      # http://localhost:4900, spec at /openapi.yaml
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const WEBHOOK_SECRET = 'whsec_demo_only';
const RATE = 0.012; // USDC per INR
const spec = readFileSync(new URL('openapi.yaml', import.meta.url));

interface Customer { id: string; full_name: string; email: string; phone: string; date_of_birth: string; address: Record<string, string>; status: string; usdc_balance: number }
interface Payin { id: string; customer_id: string; status: string; quote: { amount_in: string; amount_out: string; rate: string }; destination: { network: string; address: string } }

// HOST=0.0.0.0 lets Stagebank in Docker reach the app through host.docker.internal.
export function startDemo(port = Number(process.env.PORT ?? 4900), host = process.env.HOST ?? '127.0.0.1') {
  const customers = new Map<string, Customer>();
  const accounts = new Map<string, { id: string; customer_id: string; rail: string }>();
  const payins = new Map<string, Payin>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const raw = await readBody(req);
    let body: any = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { return send(res, 400, { error: 'invalid JSON' }); }
    const m = (re: RegExp) => (url.pathname.match(re) ?? [])[1];

    if (req.method === 'GET' && url.pathname === '/openapi.yaml') {
      res.writeHead(200, { 'content-type': 'application/yaml' });
      return res.end(spec);
    }

    if (req.method === 'POST' && url.pathname === '/customers') {
      const missing = ['full_name', 'email', 'phone', 'date_of_birth', 'address'].filter((k) => !body[k]);
      if (missing.length) return send(res, 400, { error: `missing ${missing.join(', ')}` });
      if (!/^\+91[6-9]\d{9}$/.test(body.phone)) return send(res, 400, { error: 'phone must be +91 and 10 digits' });
      if (!/^\d{6}$/.test(body.address?.postal_code ?? '')) return send(res, 400, { error: 'postal_code must be 6 digits' });
      // BUG: no age check. A 17-year-old is onboarded.
      const c: Customer = { id: randomUUID(), ...pick(body, ['full_name', 'email', 'phone', 'date_of_birth', 'address']), status: 'pending', usdc_balance: 0 };
      customers.set(c.id, c);
      return send(res, 201, c);
    }

    const kycFor = m(/^\/customers\/([\w-]+)\/kyc$/);
    if (req.method === 'POST' && kycFor) {
      const c = customers.get(kycFor);
      if (!c) return send(res, 404, { error: 'customer not found' });
      // BUG: only the length is checked, so a PAN like "ABCDE12345" (bad format) is accepted.
      if (String(body.pan ?? '').length !== 10) return send(res, 422, { error: 'pan must be 10 characters' });
      c.status = 'active';
      return send(res, 202, { id: randomUUID(), status: 'approved' });
    }

    const balanceFor = m(/^\/customers\/([\w-]+)\/balance$/);
    if (req.method === 'GET' && balanceFor) {
      const c = customers.get(balanceFor);
      return c ? send(res, 200, { customer_id: c.id, usdc: c.usdc_balance.toFixed(6) }) : send(res, 404, { error: 'customer not found' });
    }

    if (req.method === 'POST' && url.pathname === '/payin-accounts') {
      if (!customers.has(body.customer_id)) return send(res, 404, { error: 'customer not found' });
      if (body.rail === 'upi' && !/^[\w.-]{2,256}@[a-zA-Z]{2,64}$/.test(body.payer_vpa ?? '')) return send(res, 422, { error: 'invalid UPI handle' });
      if (body.rail === 'bank_transfer' && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(body.bank_account?.ifsc ?? '')) return send(res, 422, { error: 'invalid IFSC' });
      const a = { id: randomUUID(), customer_id: body.customer_id, rail: body.rail };
      accounts.set(a.id, a);
      return send(res, 201, { ...a, status: 'active' });
    }

    if (req.method === 'POST' && url.pathname === '/payins') {
      const c = customers.get(body.customer_id);
      if (!c) return send(res, 404, { error: 'customer not found' });
      if (c.status !== 'active') return send(res, 409, { error: 'KYC not approved' });
      if (!accounts.has(body.payin_account_id)) return send(res, 404, { error: 'pay-in account not found' });
      const amount = Number(body.amount);
      if (!(amount > 0)) return send(res, 400, { error: 'amount must be positive' });
      const p: Payin = {
        id: randomUUID(),
        customer_id: c.id,
        status: 'awaiting_payment',
        quote: { amount_in: amount.toFixed(2), amount_out: (amount * RATE).toFixed(6), rate: String(RATE) },
        destination: body.destination,
      };
      payins.set(p.id, p);
      return send(res, 201, p);
    }

    const payinId = m(/^\/payins\/([\w-]+)$/);
    if (req.method === 'GET' && payinId) {
      const p = payins.get(payinId);
      return p ? send(res, 200, p) : send(res, 404, { error: 'pay-in not found' });
    }

    if (req.method === 'POST' && url.pathname === '/webhooks/partner') {
      const sig = req.headers['x-partner-signature'];
      // BUG: the signature is checked only when the header is present. No header, no check.
      if (sig && !validSignature(raw, String(sig))) return send(res, 401, { error: 'bad signature' });
      if (body.type !== 'payin.completed') return send(res, 200, { ignored: body.type });
      const p = payins.get(body.data?.payin_id);
      if (!p) return send(res, 404, { error: 'pay-in not found' });
      // BUG: no check of the event id or the pay-in status, so a retried event credits again.
      // BUG: credits the quoted amount, not what the customer actually paid (data.amount).
      customers.get(p.customer_id)!.usdc_balance += Number(p.quote.amount_out);
      p.status = 'completed';
      return send(res, 200, { received: true });
    }

    send(res, 404, { error: 'not found' });
  });

  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) =>
    server.listen(port, host, () => {
      const url = `http://localhost:${(server.address() as { port: number }).port}`;
      resolve({ url, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) });
    })
  );
}

export const sign = (raw: string) => createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');

function validSignature(raw: string, sig: string) {
  const want = Buffer.from(sign(raw));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

const pick = <T extends Record<string, any>>(o: T, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k]])) as any;

async function readBody(req: IncomingMessage) {
  let s = '';
  for await (const chunk of req) s += chunk;
  return s;
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const app = await startDemo();
  console.log(`Acme demo neobank at ${app.url} (spec: ${app.url}/openapi.yaml). It has bugs on purpose.`);
}
