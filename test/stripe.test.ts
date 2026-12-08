// Stripe-specific behaviour through the gateway, against a fake Stripe (test/helpers.ts, fakeStripe): the checks made
// before a change, the one write each change sends, what is never sent, and what a host logs. No real key or network.
import { describe, expect, it, vi } from 'vitest';
import { createStripeGateway, OUTCOME_UNKNOWN_TEXT, type GatewayJsonObject, resolveStripeChange, stripeNeverOffered, stripeToolCatalog } from '../src/gateway.js';
import { fakeStripe, texts, type Stub } from './helpers.js';

/** A made-up key, built at run time so a secret scanner does not take it for one. */
const KEY = ['Zq7pX2vK', '9mWb4TnR', '8yLc3HdJ', '6fGs1QeU'].join('');

type Calls = Array<{ method: string; path: string; query: URLSearchParams; body: URLSearchParams; headers: Record<string, string> }>;

function setup(overrides: Record<string, Stub> = {}, state: { paymentStatus?: string; invoiceStatus?: string } = {}) {
  const fetchImpl = fakeStripe(overrides, state);
  const records: Array<Record<string, unknown>> = [];
  const gw = createStripeGateway({
    apiKey: KEY,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxAttempts: 3,
    retryBaseDelayMs: 0,
    policy: { enableWrites: true, audit: record => void records.push({ ...record }) },
  });
  const calls = (): Calls =>
    (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => {
      const parsed = new URL(url);
      return {
        method: init.method ?? 'GET',
        path: parsed.pathname,
        query: parsed.searchParams,
        body: new URLSearchParams(typeof init.body === 'string' ? init.body : ''),
        headers: init.headers as Record<string, string>,
      };
    });
  const writes = () => calls().filter(call => call.method !== 'GET');
  return { gw, calls, writes, records };
}

const text = (result: unknown) => texts(result).join(' ');

describe('refunds', () => {
  it('refunds a succeeded payment to the payer, with the amount and nothing that could send it elsewhere', async () => {
    const { gw, writes } = setup({}, { paymentStatus: 'succeeded' });
    const result = await gw.callTool('create_refund', { paymentIntentId: 'pi_1', amount: 2500, reason: 'requested_by_customer' });
    expect(result.isError, text(result)).toBeUndefined();
    const [refund] = writes();
    expect(writes()).toHaveLength(1);
    expect(refund?.path).toBe('/v1/refunds');
    expect(Object.fromEntries(refund!.body)).toEqual({ payment_intent: 'pi_1', amount: '2500', reason: 'requested_by_customer' });
    expect(refund?.headers['Idempotency-Key']).toMatch(/^mcp-/);
    expect(result.structuredContent).toMatchObject({ refundedTo: 'the payment method of the original payment', refundableBefore: 4000 });
  });

  it('refuses, without sending a change, more than is left to refund, a disputed or a failed payment', async () => {
    const tooMuch = setup({}, { paymentStatus: 'succeeded' });
    const big = await tooMuch.gw.callTool('create_refund', { chargeId: 'ch_1', amount: 4001 });
    expect(big.isError).toBe(true);
    expect(text(big)).toContain('more than can still be refunded (4000');
    expect(tooMuch.writes()).toHaveLength(0);

    const disputed = setup({ 'GET /v1/charges/ch_1': { body: { id: 'ch_1', status: 'succeeded', amount_captured: 100, amount_refunded: 0, disputed: true } } });
    expect(text(await disputed.gw.callTool('create_refund', { chargeId: 'ch_1' }))).toContain('disputed');
    expect(disputed.writes()).toHaveLength(0);

    const pending = setup({}, { paymentStatus: 'processing' });
    expect(text(await pending.gw.callTool('create_refund', { paymentIntentId: 'pi_1' }))).toContain('only a payment that has succeeded');
    expect(pending.writes()).toHaveLength(0);
  });

  it('needs exactly one of the payment and the charge, and takes no field that names another receiver', async () => {
    const { gw, calls } = setup();
    expect(text(await gw.callTool('create_refund', {}))).toContain('exactly one of paymentIntentId and chargeId');
    expect(text(await gw.callTool('create_refund', { paymentIntentId: 'pi_1', chargeId: 'ch_1' }))).toContain('exactly one');
    for (const field of ['instructionsEmail', 'instructions_email', 'customer', 'origin', 'reverseTransfer', 'destination']) {
      const result = await gw.callTool('create_refund', { chargeId: 'ch_1', [field]: 'x' });
      expect(result.isError, field).toBe(true);
    }
    expect(calls()).toHaveLength(0);
  });

  it('never repeats a refund whose answer was lost, and says it may have happened', async () => {
    const { gw, writes } = setup({ 'POST /v1/refunds': { status: 500, body: {} } }, { paymentStatus: 'succeeded' });
    const result = await gw.callTool('create_refund', { paymentIntentId: 'pi_1', idempotencyKey: 'refund-order-1001' });
    expect(result.isError).toBe(true);
    expect(text(result).startsWith(OUTCOME_UNKNOWN_TEXT)).toBe(true);
    expect(result.outcomeUnknown).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 500, requestId: 'req_TestRequest01' });
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.headers['Idempotency-Key']).toBe('refund-order-1001');
  });

  it('answers a refund that timed out with the fixed outcome-unknown result, sent exactly once', async () => {
    const fake = fakeStripe({}, { paymentStatus: 'succeeded' });
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return fake(url, init);
      // The refund never gets an answer: the client's timeout ends it.
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    });
    const records: Array<Record<string, unknown>> = [];
    const gw = createStripeGateway({
      apiKey: KEY,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 20,
      maxAttempts: 3,
      retryBaseDelayMs: 0,
      policy: { enableWrites: true, audit: record => void records.push({ ...record }) },
    });
    const result = await gw.callTool('create_refund', { paymentIntentId: 'pi_1', amount: 1500 });
    expect(result.isError).toBe(true);
    expect(result.outcomeUnknown).toBe(true);
    expect(text(result)).toBe(`${OUTCOME_UNKNOWN_TEXT} (Stripe API request timed out after 20 ms (POST))`);
    const posts = fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(records.find(record => record.action === 'error')).toMatchObject({ outcomeUnknown: true });
  });

  it('sends the same derived key for the same refund, and another for a different amount or reference', async () => {
    const keyOf = async (input: GatewayJsonObject) => {
      const { gw, writes } = setup({}, { paymentStatus: 'succeeded' });
      const result = await gw.callTool('create_refund', input);
      expect(result.isError, text(result)).toBeUndefined();
      expect(writes()).toHaveLength(1);
      return writes()[0]!.headers['Idempotency-Key'];
    };
    const first = await keyOf({ paymentIntentId: 'pi_1', amount: 1500 });
    expect(first).toMatch(/^mcp-m1-[0-9a-f]{48}$/);
    // The same request again (after a timeout, or by mistake): the same key, so Stripe refunds only once.
    expect(await keyOf({ paymentIntentId: 'pi_1', amount: 1500 })).toBe(first);
    // How it is worded does not make it another refund.
    expect(await keyOf({ paymentIntentId: 'pi_1', amount: 1500, reason: 'duplicate', metadata: { note: 'again' } })).toBe(first);
    // A different refund gets a different key.
    expect(await keyOf({ paymentIntentId: 'pi_1', amount: 1600 })).not.toBe(first);
    expect(await keyOf({ paymentIntentId: 'pi_2', amount: 1500 })).not.toBe(first);
    expect(await keyOf({ paymentIntentId: 'pi_1' })).not.toBe(first);
    // A deliberately separate refund of the same amount: a different reference.
    const second = await keyOf({ paymentIntentId: 'pi_1', amount: 1500, reference: 'case-2' });
    expect(second).not.toBe(first);
    expect(await keyOf({ paymentIntentId: 'pi_1', amount: 1500, reference: 'case-2' })).toBe(second);
    // The caller's own key wins.
    expect(await keyOf({ paymentIntentId: 'pi_1', amount: 1500, idempotencyKey: 'refund-order-1001' })).toBe('refund-order-1001');
  });

  it('derives the key of every tool that moves money from its input, except the subscription update', async () => {
    const cases: Array<[string, GatewayJsonObject, { paymentStatus?: string; invoiceStatus?: string }]> = [
      ['capture_payment_intent', { paymentIntentId: 'pi_1', amount: 100 }, {}],
      ['cancel_payment_intent', { paymentIntentId: 'pi_1' }, {}],
      ['pay_invoice', { invoiceId: 'in_1' }, { invoiceStatus: 'open' }],
      ['close_dispute', { disputeId: 'du_1' }, {}],
      ['create_credit_note', { invoiceId: 'in_1', amount: 500, refundAmount: 500 }, {}],
    ];
    for (const [tool, input, state] of cases) {
      const keys: string[] = [];
      for (const extra of [{}, {}, { reference: 'other-1' }] as GatewayJsonObject[]) {
        const { gw, writes } = setup({}, state);
        const result = await gw.callTool(tool, { ...input, ...extra });
        expect(result.isError, `${tool}: ${text(result)}`).toBeUndefined();
        keys.push(writes()[0]!.headers['Idempotency-Key']!);
      }
      expect(keys[0], tool).toMatch(/^mcp-m1-/);
      expect(keys[1], tool).toBe(keys[0]);
      expect(keys[2], tool).not.toBe(keys[0]);
    }
    // A credit note worded differently is still the same credit note.
    const a = setup();
    const b = setup();
    await a.gw.callTool('create_credit_note', { invoiceId: 'in_1', amount: 500, refundAmount: 500 });
    await b.gw.callTool('create_credit_note', { invoiceId: 'in_1', amount: 500, refundAmount: 500, memo: 'Sorry', emailType: 'none' });
    expect(b.writes()[0]?.headers['Idempotency-Key']).toBe(a.writes()[0]?.headers['Idempotency-Key']);

    // A subscription setting can rightly be sent again (turned back and forth): a new key each time.
    const s1 = setup();
    const s2 = setup();
    await s1.gw.callTool('update_subscription', { subscriptionId: 'sub_1', cancelAtPeriodEnd: true });
    await s2.gw.callTool('update_subscription', { subscriptionId: 'sub_1', cancelAtPeriodEnd: true });
    expect(s1.writes()[0]?.headers['Idempotency-Key']).not.toBe(s2.writes()[0]?.headers['Idempotency-Key']);
  });
});

describe('captures and cancellations', () => {
  it('captures at most what is authorized, only when the payment waits for capture', async () => {
    const ok = setup();
    expect((await ok.gw.callTool('capture_payment_intent', { paymentIntentId: 'pi_1', amount: 5000 })).isError).toBeUndefined();
    expect(ok.writes()[0]?.path).toBe('/v1/payment_intents/pi_1/capture');
    expect(ok.writes()[0]?.body.get('amount_to_capture')).toBe('5000');

    const over = setup();
    expect(text(await over.gw.callTool('capture_payment_intent', { paymentIntentId: 'pi_1', amount: 5001 }))).toContain('more than is authorized');
    const done = setup({}, { paymentStatus: 'succeeded' });
    expect(text(await done.gw.callTool('capture_payment_intent', { paymentIntentId: 'pi_1' }))).toContain('not waiting to be captured');
    expect([...over.writes(), ...done.writes()]).toHaveLength(0);
  });

  it('cancels only a payment that has not succeeded', async () => {
    const done = setup({}, { paymentStatus: 'succeeded' });
    expect(text(await done.gw.callTool('cancel_payment_intent', { paymentIntentId: 'pi_1' }))).toContain('refund a succeeded one instead');
    expect(done.writes()).toHaveLength(0);
  });
});

describe('invoices', () => {
  it('deletes a draft invoice, checking its status right before, and refuses a finalized one', async () => {
    const draft = setup();
    expect((await draft.gw.callTool('delete_draft_invoice', { invoiceId: 'in_1' })).isError).toBeUndefined();
    expect(draft.calls().map(call => `${call.method} ${call.path}`)).toEqual(['GET /v1/invoices/in_1', 'DELETE /v1/invoices/in_1']);

    for (const status of ['open', 'paid', 'void', 'uncollectible']) {
      const finalized = setup({}, { invoiceStatus: status });
      const result = await finalized.gw.callTool('delete_draft_invoice', { invoiceId: 'in_1' });
      expect(text(result), status).toContain('only a draft invoice can be deleted');
      expect(finalized.writes()).toHaveLength(0);
    }
  });

  it('deletes an invoice line only while it is pending or on a draft', async () => {
    const onOpen = setup({}, { invoiceStatus: 'open' });
    expect(text(await onOpen.gw.callTool('delete_invoice_item', { invoiceItemId: 'ii_1' }))).toContain('no longer a draft');
    expect(onOpen.writes()).toHaveLength(0);

    const pending = setup({ 'GET /v1/invoiceitems/ii_1': { body: { id: 'ii_1', invoice: null } } });
    expect((await pending.gw.callTool('delete_invoice_item', { invoiceItemId: 'ii_1' })).isError).toBeUndefined();
    expect(pending.writes().map(call => `${call.method} ${call.path}`)).toEqual(['DELETE /v1/invoiceitems/ii_1']);
  });

  it('pays only an open invoice, and cannot choose the payment method', async () => {
    const draft = setup();
    expect(text(await draft.gw.callTool('pay_invoice', { invoiceId: 'in_1' }))).toContain('only an open');
    expect(draft.writes()).toHaveLength(0);
    const open = setup({}, { invoiceStatus: 'open' });
    expect((await open.gw.callTool('pay_invoice', { invoiceId: 'in_1', paymentMethod: 'pm_1' })).isError).toBe(true);
    expect((await open.gw.callTool('pay_invoice', { invoiceId: 'in_1', paidOutOfBand: true })).isError).toBeUndefined();
    expect(Object.fromEntries(open.writes()[0]!.body)).toEqual({ paid_out_of_band: 'true' });
  });

  it('creates a draft that is e-mailed for payment, never finalized or sent by itself', async () => {
    const { gw, writes } = setup();
    await gw.callTool('create_invoice', { customerId: 'cus_1', description: 'Oktober' });
    expect(Object.fromEntries(writes()[0]!.body)).toEqual({
      customer: 'cus_1',
      collection_method: 'send_invoice',
      days_until_due: '30',
      description: 'Oktober',
      pending_invoice_items_behavior: 'exclude',
      auto_advance: 'false',
    });
  });

  it('adds a line from a price or an amount, not both', async () => {
    const { gw, writes } = setup();
    expect(text(await gw.callTool('add_invoice_item', { customerId: 'cus_1', priceId: 'price_1', amount: 100 }))).toContain('not both');
    expect(text(await gw.callTool('add_invoice_item', { customerId: 'cus_1', amount: 100 }))).toContain('currency and a description');
    await gw.callTool('add_invoice_item', { customerId: 'cus_1', amount: 12500, currency: 'DKK', description: 'Montage' });
    expect(Object.fromEntries(writes()[0]!.body)).toEqual({ customer: 'cus_1', amount: '12500', currency: 'dkk', description: 'Montage' });
  });

  it('credits an invoice line and refunds part of it, as Stripe expects the lines', async () => {
    const { gw, writes } = setup();
    await gw.callTool('create_credit_note', {
      invoiceId: 'in_1',
      lines: [{ invoiceLineId: 'il_1', quantity: 1 }, { description: 'Rabat', amount: 500 }],
      refundAmount: 800,
      reason: 'order_change',
    });
    expect(Object.fromEntries(writes()[0]!.body)).toEqual({
      invoice: 'in_1',
      'lines[0][type]': 'invoice_line_item',
      'lines[0][invoice_line_item]': 'il_1',
      'lines[0][quantity]': '1',
      'lines[1][type]': 'custom_line_item',
      'lines[1][description]': 'Rabat',
      'lines[1][unit_amount]': '500',
      'lines[1][quantity]': '1',
      reason: 'order_change',
      refund_amount: '800',
    });
  });
});

describe('subscriptions', () => {
  it('cancels at the period end by default, and at once only when asked', async () => {
    const { gw, writes } = setup();
    await gw.callTool('cancel_subscription', { subscriptionId: 'sub_1', feedback: 'too_expensive' });
    await gw.callTool('cancel_subscription', { subscriptionId: 'sub_1', immediately: true });
    const [atEnd, now] = writes();
    expect(atEnd?.method).toBe('POST');
    expect(Object.fromEntries(atEnd!.body)).toEqual({ cancel_at_period_end: 'true', 'cancellation_details[feedback]': 'too_expensive' });
    expect(`${now?.method} ${now?.path}`).toBe('DELETE /v1/subscriptions/sub_1');
  });

  it('changes items and resumes collection, without charging at once', async () => {
    const { gw, writes } = setup();
    expect((await gw.callTool('update_subscription', { subscriptionId: 'sub_1', prorationBehavior: 'always_invoice' })).isError).toBe(true);
    await gw.callTool('update_subscription', {
      subscriptionId: 'sub_1',
      items: [{ itemId: 'si_1', quantity: 3 }, { itemId: 'si_2', remove: true }, { priceId: 'price_9' }],
      pauseCollection: null,
    });
    expect(Object.fromEntries(writes()[0]!.body)).toEqual({
      'items[0][id]': 'si_1',
      'items[0][quantity]': '3',
      'items[1][id]': 'si_2',
      'items[1][deleted]': 'true',
      'items[2][price]': 'price_9',
      pause_collection: '',
    });
  });
});

describe('reads', () => {
  it('pages with Stripe’s own paging and gives the next starting point', async () => {
    const { gw, calls } = setup({
      'GET /v1/invoices': { body: { object: 'list', data: [{ id: 'in_1' }, { id: 'in_2' }], has_more: true } },
    });
    const result = await gw.callTool('list_invoices', { customerId: 'cus_1', limit: 2, createdFrom: '2026-11-01', createdTo: '2026-11-30' });
    expect(result.structuredContent).toEqual({ data: [{ id: 'in_1' }, { id: 'in_2' }], hasMore: true, nextStartingAfter: 'in_2' });
    const query = calls()[0]!.query;
    expect(Object.fromEntries(query)).toEqual({
      customer: 'cus_1',
      limit: '2',
      'created[gte]': String(Date.UTC(2026, 10, 1) / 1000),
      'created[lt]': String(Date.UTC(2026, 11, 1) / 1000),
    });
  });

  it('searches customers with quotes escaped', async () => {
    const { gw, calls } = setup();
    await gw.callTool('search_customers', { name: 'Hansen "VVS"', email: 'kontakt@vvs.test' });
    expect(calls()[0]?.query.get('query')).toBe('name~"Hansen \\"VVS\\"" AND email:"kontakt@vvs.test"');
  });

  it('asks for one API version on every request', async () => {
    const { gw, calls } = setup();
    await gw.callTool('get_balance', {});
    expect(calls()[0]?.headers['Stripe-Version']).toMatch(/^\d{4}-\d{2}-\d{2}\.\w+$/);
    expect(calls()[0]?.headers.Authorization).toBe(`Bearer ${KEY}`);
  });
});

describe('the connection check', () => {
  it('says whether the key works, and why not', async () => {
    const ok = setup({ 'GET /v1/balance': { body: { object: 'balance', livemode: false } } });
    expect((await ok.gw.callTool('check_connection', {})).structuredContent).toEqual({ connected: true, livemode: false });

    const rejected = setup({ 'GET /v1/balance': { status: 401, body: { error: { type: 'invalid_request_error', message: 'Invalid API Key provided: rk_test_***' } } } });
    const no = await rejected.gw.callTool('check_connection', {});
    expect(no.isError).toBe(true);
    expect(text(no)).toContain('Stripe rejected the key');
    expect(text(no)).not.toContain('Invalid API Key');
    expect(no.failure).toEqual({ httpStatus: 401, requestId: 'req_TestRequest01' });

    const narrow = setup({ 'GET /v1/balance': { status: 403, body: {} } });
    expect(text(await narrow.gw.callTool('check_connection', {}))).toContain('lacks the permission');
  });
});

describe('what a host logs', () => {
  it('resolves a change to ids, amounts and words, never a name or an e-mail address', () => {
    const refund = resolveStripeChange('create_refund', { paymentIntentId: 'pi_1', amount: 2500, reason: 'duplicate' });
    expect(refund).toEqual({
      ok: true,
      change: { tool: 'create_refund', action: 'refund', record: 'refund', movesMoney: true, values: { paymentIntentId: 'pi_1', amount: 2500, reason: 'duplicate' } },
    });
    const customer = resolveStripeChange('update_customer', { customerId: 'cus_1', name: 'Jens Hansen', email: 'jens@firma.test' });
    expect(customer).toMatchObject({ ok: true, change: { movesMoney: false, values: { customerId: 'cus_1', fields: 'email,name' } } });
    expect(JSON.stringify(customer)).not.toMatch(/Jens|jens@/);
    expect(resolveStripeChange('get_customer', { customerId: 'cus_1' })).toEqual({ ok: false, reason: 'get_customer is not a write tool.' });
    expect(resolveStripeChange('create_refund', { amount: 5 })).toEqual({ ok: false, reason: 'Invalid input for create_refund.' });
  });

  it('keeps names and e-mail addresses out of the audit record', async () => {
    const { gw, records } = setup();
    await gw.callTool('create_customer', { name: 'Jens Hansen', email: 'jens@firma.test', metadata: { note: 'Kunde siden 2019' } });
    const log = JSON.stringify(records);
    expect(log).not.toMatch(/Jens|jens@|Kunde siden/);
    expect(records[0]).toMatchObject({ action: 'start', target: { metadataCount: 1 } });
  });
});

describe('metadata', () => {
  it('takes ordinary keys such as source or origin, which are refused as fields', async () => {
    const { gw, writes } = setup({}, { paymentStatus: 'succeeded' });
    const result = await gw.callTool('create_refund', { paymentIntentId: 'pi_1', metadata: { source: 'webshop', origin: 'butik' } });
    expect(result.isError, text(result)).toBeUndefined();
    expect(writes()[0]?.body.get('metadata[source]')).toBe('webshop');
  });
});

describe('what is never offered', () => {
  it('has no tool that creates a payout or a transfer, or touches bank details or account settings', () => {
    const paths = stripeToolCatalog.flatMap(entry => entry.upstream.filter(op => op.access === 'write').map(op => op.path));
    for (const path of paths) {
      expect(path).not.toMatch(/payouts|transfers|accounts|external_accounts|sources|bank_accounts|webhook|treasury|issuing|apps\/secrets|topups|application_fees/);
    }
    expect(stripeNeverOffered.length).toBeGreaterThan(0);
    for (const entry of stripeToolCatalog) {
      const fields = JSON.stringify(entry.inputSchema);
      for (const forbidden of ['destination', 'transferData', 'onBehalfOf', 'applicationFee', 'instructionsEmail', 'paymentMethod', 'bankAccount']) {
        expect(fields, `${entry.name} ${forbidden}`).not.toContain(`"${forbidden}`);
      }
    }
  });
});
