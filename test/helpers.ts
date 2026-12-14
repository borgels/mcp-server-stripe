import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StripeClient } from '../src/stripe/client.js';
import { createStripeGateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';

export const BASE = 'https://api.stripe.com';

export type Stub = { status?: number; body?: unknown; raw?: string };

/** A fetch stub keyed by "METHOD URL" (URL without query string). Unknown routes answer 404. */
export function stubFetch(routes: Record<string, Stub>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).split('?')[0] ?? '';
    const stub = routes[`${init?.method ?? 'GET'} ${url}`];
    if (!stub) {
      return new Response(JSON.stringify({ message: `no stub for ${url}` }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (stub.raw !== undefined) {
      return new Response(stub.raw, { status: stub.status ?? 200, headers: { 'content-type': 'text/plain' } });
    }
    return new Response(JSON.stringify(stub.body), {
      status: stub.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

/**
 * A fake Stripe: answers by path, with objects in the state each change expects (a payment waiting for capture, a
 * succeeded charge, a draft invoice). `overrides` replaces the answer for a path (without query) and method.
 * No real key or network is involved.
 */
export function fakeStripe(overrides: Record<string, Stub> = {}, state: { paymentStatus?: string; invoiceStatus?: string } = {}) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_TestRequest01' } });
    const override = overrides[`${method} ${url.pathname}`];
    if (override) return json(override.body, override.status ?? 200);
    const p = url.pathname;
    const id = p.split('/')[3] ?? 'x';
    if (method === 'GET' && /^\/v1\/payment_intents\/[^/]+$/.test(p)) {
      return json({
        id,
        object: 'payment_intent',
        status: state.paymentStatus ?? 'requires_capture',
        amount: 5000,
        amount_capturable: 5000,
        currency: 'dkk',
        latest_charge: 'ch_fake1',
      });
    }
    if (method === 'GET' && /^\/v1\/charges\/[^/]+$/.test(p)) {
      return json({ id, object: 'charge', status: 'succeeded', amount_captured: 5000, amount_refunded: 1000, currency: 'dkk', disputed: false });
    }
    if (method === 'GET' && /^\/v1\/invoices\/[^/]+$/.test(p)) {
      return json({ id, object: 'invoice', status: state.invoiceStatus ?? 'draft' });
    }
    if (method === 'GET' && /^\/v1\/invoiceitems\/[^/]+$/.test(p)) return json({ id, object: 'invoiceitem', invoice: 'in_fake1' });
    if (method === 'GET' && /^\/v1\/disputes\/[^/]+$/.test(p)) return json({ id, object: 'dispute', status: 'needs_response' });
    if (method === 'GET' && p === '/v1/account') return json({ id: 'acct_fake1', object: 'account', default_currency: 'dkk' });
    if (method === 'GET' && (p.endsWith('/search') || !/^\/v1\/[a-z_]+\/[^/]+$/.test(p) || p.endsWith('/lines') || p.endsWith('/line_items'))) {
      if (p !== '/v1/balance' && p !== '/v1/credit_notes/preview') return json({ object: 'list', data: [{ id: 'obj_1' }], has_more: false });
    }
    return json({ id, object: 'fake' });
  });
}

export function makeClient(fetchImpl: unknown) {
  return new StripeClient({ apiKey: 'test-api-key', baseUrl: BASE, fetchImpl: fetchImpl as typeof fetch });
}

export async function connect(routes: Record<string, Stub> = {}) {
  const fetchImpl = stubFetch(routes);
  const server = createServer({ client: makeClient(fetchImpl) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  return { mcpClient, fetchImpl };
}

export function gateway(routes: Record<string, Stub> = {}) {
  const fetchImpl = stubFetch(routes);
  const gw = createStripeGateway({
    apiKey: 'tttt-gggg-wwww-vvvv-1',
    baseUrl: BASE,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { gw, fetchImpl };
}

export function texts(result: unknown): string[] {
  return (((result as { content?: unknown }).content ?? []) as Array<{ text: string }>).map(c => c.text);
}

export function auditLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}
