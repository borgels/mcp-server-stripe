import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_WRITES, API_KEY_HEADER, StripeClient } from '../src/stripe/client.js';
import { createStripeGateway, stripeGatewayTools, stripeToolCatalog } from '../src/gateway.js';
import { STRIPE_TOOLS } from '../src/tools/stripe.js';
import { BASE, auditLines, connect, fakeStripe, stubFetch, texts } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stripe-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('STRIPE_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'alpha-0123456789-kq';
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = 'envkey-ABCDEFGHIJ-77';

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  it('requires apiKey, defaults the address to Stripe, and ignores the environment', () => {
    process.env.STRIPE_API_KEY = ENV_KEY;
    process.env.STRIPE_BASE_URL = BASE;

    expect(() => createStripeGateway({ baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);
    expect(() => createStripeGateway({ apiKey: KEY_A })).not.toThrow();
    expect(() => createStripeGateway({ apiKey: KEY_A, baseUrl: 'https://api.vendor.test', policy: {} })).toThrow(/must be on api.stripe.com/);
    expect(() => createStripeGateway({ apiKey: '  ', baseUrl: BASE })).toThrow(/requires options\.apiKey/);
    expect(() => createStripeGateway(undefined as never)).toThrow(/requires options\.apiKey/);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = { ...process.env, STRIPE_API_KEY: ENV_KEY, STRIPE_BASE_URL: BASE };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createStripeGateway({ baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);

    const fetchImpl = stubFetch({ [`GET ${BASE}/v1/customers/i1`]: { body: { id: 'i1' } } });
    const gw = createStripeGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('get_customer', { customerId: 'i1' });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(`Bearer ${KEY_A}`);

    expect(reads.has('STRIPE_API_KEY')).toBe(false);
    expect(reads.has('STRIPE_BASE_URL')).toBe(false);
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.STRIPE_API_KEY = ENV_KEY;
    process.env.STRIPE_BASE_URL = BASE;
    const fetchImpl = vi.fn(async () => Response.json({})) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    await new StripeClient({ fetchImpl }).get('/v1/customers/1');
    expect(headersOf(fetchImpl.mock.calls[0]?.[1] as RequestInit)[API_KEY_HEADER]).toBe(`Bearer ${ENV_KEY}`);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = createStripeGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = createStripeGateway({ apiKey: KEY_B, baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_customer', { customerId: 'i1' })).join(' ');
    const resultB = texts(await b.callTool('get_customer', { customerId: 'i1' })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = new StripeClient({ apiKey: KEY_A, baseUrl: BASE, credentialEnv: {} });
    const b = new StripeClient({ apiKey: KEY_B, baseUrl: BASE, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      createStripeGateway({ apiKey: `short-lived-key-${index}`, baseUrl: BASE });
    }
    const fresh = new StripeClient({ apiKey: KEY_A, baseUrl: BASE, credentialEnv: {} });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
  });

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.STRIPE_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = createStripeGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = createStripeGateway({ apiKey: KEY_B, baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_customer', { customerId: 'i1' }, { requestId: 'a' });
    await b.callTool('get_customer', { customerId: 'i1' }, { requestId: 'b' });

    const errors = auditLines(process.env.STRIPE_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual(['a', 'b']);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = STRIPE_TOOLS.find(t => t.name === 'stripe_get_customer')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-api-key');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'stripe_get_customer', arguments: { customerId: 'i1' } });
      expect(texts(result).join(' ')).not.toContain('test-api-key');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createStripeGateway> | undefined = createStripeGateway({
      apiKey: fakeKey('qwzqwz'),
      baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** Sample input per tool, used to check each tool's declared upstream requests against a fake Stripe. */
const SAMPLE_INPUTS: Record<string, { input: Record<string, unknown>; paymentStatus?: string; invoiceStatus?: string }> = {
  check_connection: { input: {} },
  get_balance: { input: {} },
  sales_by_day: { input: { days: 7 } },
  overdue_by_customer: { input: { limit: 5 } },
  list_balance_transactions: { input: { payoutId: 'po_1', createdFrom: '2026-11-01', createdTo: '2026-11-30' } },
  get_balance_transaction: { input: { balanceTransactionId: 'txn_1' } },
  list_payouts: { input: { status: 'paid', arrivalFrom: '2026-11-01' } },
  get_payout: { input: { payoutId: 'po_1' } },
  list_customers: { input: { email: 'kunde@firma.test' } },
  search_customers: { input: { name: 'Hansen' } },
  get_customer: { input: { customerId: 'cus_1', includeOpenInvoices: true } },
  create_customer: { input: { name: 'Testfirma ApS', email: 'kunde@firma.test' } },
  update_customer: { input: { customerId: 'cus_1', phone: '+4512345678' } },
  list_payment_intents: { input: { customerId: 'cus_1' } },
  get_payment_intent: { input: { paymentIntentId: 'pi_1' } },
  list_charges: { input: { paymentIntentId: 'pi_1' } },
  get_charge: { input: { chargeId: 'ch_1' } },
  capture_payment_intent: { input: { paymentIntentId: 'pi_1', amount: 4000 } },
  cancel_payment_intent: { input: { paymentIntentId: 'pi_1' } },
  list_refunds: { input: { chargeId: 'ch_1' } },
  get_refund: { input: { refundId: 're_1' } },
  create_refund: { input: { paymentIntentId: 'pi_1', amount: 1000 }, paymentStatus: 'succeeded' },
  list_disputes: { input: {} },
  get_dispute: { input: { disputeId: 'du_1' } },
  update_dispute: { input: { disputeId: 'du_1', evidence: { productDescription: 'Varen' } } },
  close_dispute: { input: { disputeId: 'du_1' } },
  list_invoices: { input: { customerId: 'cus_1', status: 'open', dueTo: '2026-12-31' } },
  get_invoice: { input: { invoiceId: 'in_1' } },
  list_invoice_lines: { input: { invoiceId: 'in_1' } },
  list_invoice_items: { input: { customerId: 'cus_1', pending: true } },
  create_invoice: { input: { customerId: 'cus_1' } },
  add_invoice_item: { input: { customerId: 'cus_1', invoiceId: 'in_1', priceId: 'price_1', quantity: 2 } },
  update_invoice: { input: { invoiceId: 'in_1', footer: 'Tak' } },
  finalize_invoice: { input: { invoiceId: 'in_1' } },
  send_invoice: { input: { invoiceId: 'in_1' } },
  void_invoice: { input: { invoiceId: 'in_1' } },
  mark_invoice_uncollectible: { input: { invoiceId: 'in_1' } },
  pay_invoice: { input: { invoiceId: 'in_1' }, invoiceStatus: 'open' },
  delete_draft_invoice: { input: { invoiceId: 'in_1' } },
  delete_invoice_item: { input: { invoiceItemId: 'ii_1' } },
  list_credit_notes: { input: { invoiceId: 'in_1' } },
  get_credit_note: { input: { creditNoteId: 'cn_1' } },
  preview_credit_note: { input: { invoiceId: 'in_1', amount: 500 } },
  create_credit_note: { input: { invoiceId: 'in_1', lines: [{ invoiceLineId: 'il_1', quantity: 1 }], refundAmount: 500 } },
  void_credit_note: { input: { creditNoteId: 'cn_1' } },
  list_subscriptions: { input: { customerId: 'cus_1', status: 'active' } },
  get_subscription: { input: { subscriptionId: 'sub_1' } },
  update_subscription: { input: { subscriptionId: 'sub_1', items: [{ itemId: 'si_1', quantity: 3 }] } },
  cancel_subscription: { input: { subscriptionId: 'sub_1', immediately: true } },
  list_products: { input: { active: true } },
  get_product: { input: { productId: 'prod_1' } },
  create_product: { input: { name: 'Konsulenttime', defaultPrice: { unitAmount: 95000, currency: 'dkk' } } },
  update_product: { input: { productId: 'prod_1', active: false } },
  list_prices: { input: { productId: 'prod_1' } },
  get_price: { input: { priceId: 'price_1' } },
  create_price: { input: { productId: 'prod_1', unitAmount: 7900, currency: 'dkk', recurring: { interval: 'month' } } },
  update_price: { input: { priceId: 'price_1', active: false } },
  list_payment_links: { input: {} },
  get_payment_link: { input: { paymentLinkId: 'plink_1' } },
  create_payment_link: { input: { lineItems: [{ priceId: 'price_1', quantity: 1 }] } },
  update_payment_link: { input: { paymentLinkId: 'plink_1', active: false } },
};

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(stripeToolCatalog.map(entry => entry.name)).toEqual(stripeGatewayTools.map(tool => tool.name));
    for (const entry of stripeToolCatalog) {
      const { upstream, broad, movesMoney, requiresConfirmation, change, ...definition } = entry;
      expect(typeof broad).toBe('boolean');
      expect(broad).toBe(false);
      expect(requiresConfirmation).toBe(movesMoney);
      expect(change?.movesMoney ?? false).toBe(movesMoney);
      // Every change says what it does; no read does.
      expect(change !== undefined, entry.name).toBe(entry.riskLevel !== 'read');
      expect(definition).toEqual(stripeGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        expect(operation.access === 'read' ? operation.method === 'GET' : true).toBe(true);
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
        // Every change a tool declares is on the client's fixed list.
        if (operation.access === 'write') {
          const template = operation.path.replace(/\{\w+\}/g, '{id}');
          expect(ALLOWED_WRITES.some(([m, p]) => m === operation.method && p === template), `${entry.name} ${operation.path}`).toBe(true);
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(stripeToolCatalog.map(entry => `stripe_${entry.name}`).sort());
    for (const tool of tools) {
      const entry = stripeToolCatalog.find(e => `stripe_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(Object.keys(tool.inputSchema.properties ?? {}).sort());
    }
  });

  it('marks exactly the tools that move money', () => {
    const money = stripeToolCatalog.filter(entry => entry.movesMoney).map(entry => entry.name).sort();
    expect(money).toEqual(
      [
        'cancel_payment_intent',
        'capture_payment_intent',
        'close_dispute',
        'create_credit_note',
        'create_refund',
        'pay_invoice',
        'update_subscription',
      ].sort(),
    );
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(stripeToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(stripeToolCatalog);
    expect(() => {
      (stripeToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    for (const entry of stripeToolCatalog) {
      const sample = SAMPLE_INPUTS[entry.name];
      expect(sample, `sample input for ${entry.name}`).toBeDefined();
      const fetchImpl = fakeStripe({}, sample!);
      const gw = createStripeGateway({ apiKey: KEY_A, fetchImpl: fetchImpl as unknown as typeof fetch, policy: { enableWrites: true } });
      const result = await gw.callTool(entry.name, sample!.input as never);
      expect(result.isError, `${entry.name}: ${texts(result).join(' ')}`).toBeUndefined();

      const declared = entry.upstream.map(op => ({
        method: op.method,
        pattern: new RegExp(`^${op.path.replace(/\{\w+\}/g, '[^/]+')}$`),
      }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
        method: init.method ?? 'GET',
        path: new URL(url).pathname,
      }));
      expect(made.length, entry.name).toBeGreaterThan(0);
      for (const request of made) {
        expect(
          declared.some(op => op.method === request.method && op.pattern.test(request.path)),
          `${entry.name} made ${request.method} ${request.path}`,
        ).toBe(true);
      }
      // A change sends exactly one write, with an Idempotency-Key; a read sends none.
      const writes = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).filter(([, init]) => (init.method ?? 'GET') !== 'GET');
      expect(writes.length, entry.name).toBe(entry.riskLevel === 'read' ? 0 : 1);
      for (const [, init] of writes) expect((init.headers as Record<string, string>)['Idempotency-Key'], entry.name).toMatch(/^mcp-/);
    }
  });
});
