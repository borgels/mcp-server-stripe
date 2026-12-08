import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, STRIPE_API_VERSION, StripeClient } from '../src/stripe/client.js';
import { isOutcomeUnknown, OUTCOME_UNKNOWN_TEXT, OutcomeUnknownError, StripeHttpError, parseRetryAfterMs, redactSecrets, SecretRedactor } from '../src/errors.js';
import { USER_AGENT } from '../src/version.js';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

const BASE = 'https://api.stripe.com';

type Handler = (url: string, init?: RequestInit) => Response | unknown | Promise<Response | unknown>;

function makeFetch(handler: Handler) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const result = await handler(String(input), init);
    if (result instanceof Response) {
      return result;
    }
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

const noSleep = vi.fn(async (_ms: number) => undefined);

function makeClient(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof StripeClient>[0]> = {}) {
  return new StripeClient({ apiKey: 'k', baseUrl: BASE, fetchImpl, sleep: noSleep, ...extra });
}

describe('StripeClient', () => {
  it('sends the API key and User-Agent headers and never follows redirects', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = makeFetch((url, init) => {
      seenUrl = url;
      seenInit = init;
      return { id: '1' };
    });

    await new StripeClient({ apiKey: 'secret-key', baseUrl: `${BASE}/`, fetchImpl }).get('/v1/customers/1', { q: 'x' });

    expect(seenUrl).toBe(`${BASE}/v1/customers/1?q=x`);
    expect(headersOf(seenInit)[API_KEY_HEADER]).toBe('Bearer secret-key');
    expect(headersOf(seenInit)['Stripe-Version']).toBe(STRIPE_API_VERSION);
    expect(headersOf(seenInit)['User-Agent']).toBe(USER_AGENT);
    expect(seenInit?.redirect).toBe('manual');
  });

  it('throws before sending anything when the API key is missing, and defaults the base URL to Stripe', async () => {
    const fetchImpl = makeFetch(() => ({}));
    delete process.env.STRIPE_API_KEY;
    delete process.env.STRIPE_BASE_URL;

    await expect(new StripeClient({ baseUrl: BASE, fetchImpl }).get('/x')).rejects.toThrow('STRIPE_API_KEY');
    expect(new StripeClient({ apiKey: 'k', fetchImpl }).baseUrl).toBe('https://api.stripe.com');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses unsafe base URLs without echoing credentials', () => {
    expect(() => new StripeClient({ apiKey: 'k', baseUrl: 'http://api.vendor.test' })).toThrow('https://');
    expect(() => new StripeClient({ apiKey: 'k', baseUrl: 'not a url' })).toThrow('not a valid URL');
    expect(() => new StripeClient({ apiKey: 'k', baseUrl: 'http://127.0.0.1:8080/api' })).not.toThrow();
    expect(() => new StripeClient({ apiKey: 'k', baseUrl: 'http://localhost:8080/api' })).not.toThrow();
    expect(() => new StripeClient({ apiKey: 'k', baseUrl: 'http://[::1]:8080/api' })).not.toThrow();

    for (const baseUrl of [
      'https://user:hunter2@api.vendor.test/v1',
      'https://api.stripe.com?x=1',
      'https://api.stripe.com#frag',
    ]) {
      let message = '';
      try {
        new StripeClient({ apiKey: 'k', baseUrl });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('credentials, a query string or a fragment');
      expect(message).not.toContain('hunter2');
    }
  });

  it('validates numeric environment variables and options instead of producing NaN', () => {
    process.env.STRIPE_TIMEOUT_MS = '30s';
    expect(() => new StripeClient({ apiKey: 'k' })).toThrow('STRIPE_TIMEOUT_MS');
    process.env.STRIPE_TIMEOUT_MS = '3000000000';
    expect(() => new StripeClient({ apiKey: 'k' })).toThrow('STRIPE_TIMEOUT_MS');
    delete process.env.STRIPE_TIMEOUT_MS;
    process.env.STRIPE_MAX_CONCURRENCY = 'many';
    expect(() => new StripeClient({ apiKey: 'k' })).toThrow('STRIPE_MAX_CONCURRENCY');
    delete process.env.STRIPE_MAX_CONCURRENCY;
    process.env.STRIPE_MAX_RESPONSE_BYTES = '10MB';
    expect(() => new StripeClient({ apiKey: 'k' })).toThrow('STRIPE_MAX_RESPONSE_BYTES');
    delete process.env.STRIPE_MAX_RESPONSE_BYTES;
    process.env.STRIPE_ALLOW_CUSTOM_BASE_URL = 'perhaps';
    expect(() => new StripeClient({ apiKey: 'k', baseUrl: BASE })).toThrow('STRIPE_ALLOW_CUSTOM_BASE_URL');
    delete process.env.STRIPE_ALLOW_CUSTOM_BASE_URL;

    expect(() => new StripeClient({ apiKey: 'k', maxConcurrency: 0 })).toThrow('maxConcurrency');
    expect(() => new StripeClient({ apiKey: 'k', maxConcurrency: Number.NaN })).toThrow('maxConcurrency');
    expect(() => new StripeClient({ apiKey: 'k', timeoutMs: 2 ** 31 })).toThrow('timeoutMs');
    expect(() => new StripeClient({ apiKey: 'k', maxAttempts: 0 })).toThrow('maxAttempts');
  });
});

describe('error handling', () => {
  it('gives the status and our own hint, never the vendor body or code', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ code: 'invalid_key', message: 'Unrecognized key' }, 401));
    const error = await makeClient(fetchImpl).get('/x').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StripeHttpError);
    expect((error as StripeHttpError).status).toBe(401);
    expect((error as Error).message).toContain('HTTP 401');
    expect((error as Error).message).toContain('rejected the key');
    expect((error as Error).message).not.toContain('Unrecognized key');
    expect((error as Error).message).not.toContain('invalid_key');
  });

  it('never puts an error body in the error', async () => {
    const html = `<html>${'x'.repeat(5000)}</html>`;
    const fetchImpl = makeFetch(() => new Response(html, { status: 502, headers: { 'content-type': 'text/html' } }));
    const error = (await makeClient(fetchImpl, { maxAttempts: 1 })
      .get('/x')
      .catch((e: unknown) => e)) as StripeHttpError;
    expect(error.message).toBe('Stripe API request failed with HTTP 502');
  });

  it('reads at most 16 KB of an error body', async () => {
    let pulled = 0;
    const fetchImpl = makeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 1;
              controller.enqueue(new TextEncoder().encode('e'.repeat(16 * 1024)));
            },
          }),
          { status: 500, headers: { 'content-type': 'text/html' } },
        ),
    );
    const error = (await makeClient(fetchImpl)
      .get('/x')
      .catch((e: unknown) => e)) as StripeHttpError;
    expect(error).toBeInstanceOf(StripeHttpError);
    expect(pulled).toBeLessThan(10);
    expect(error.message.length).toBeLessThan(700);
  });

  it('redacts the configured API key wherever it appears, before truncating', async () => {
    const apiKey = 'live-key-0123456789abcdef';
    const respond = (body: string, type = 'text/plain') =>
      new StripeClient({
        apiKey,
        baseUrl: BASE,
        fetchImpl: makeFetch(() => new Response(body, { status: 400, headers: { 'content-type': type } })),
      });

    const echoed = (await respond(`proxy error: ${apiKey} and ${encodeURIComponent(apiKey)}`)
      .get('/x')
      .catch((e: unknown) => e)) as StripeHttpError;
    expect(echoed.message).not.toContain(apiKey);
    expect(echoed.message).not.toContain('proxy error');

    const boundary = (await respond(`${'x'.repeat(490)}${apiKey}`)
      .get('/x')
      .catch((e: unknown) => e)) as StripeHttpError;
    expect(boundary.message).not.toContain(apiKey.slice(0, 6));

    const nested = (await respond(JSON.stringify({ message: 'bad', nested: { echo: apiKey } }), 'application/json')
      .get('/x')
      .catch((e: unknown) => e)) as StripeHttpError;
    expect(JSON.stringify(nested)).not.toContain(apiKey);

    expect(redactSecrets('X-API-KEY: abc123')).not.toContain('abc123');
    expect(redactSecrets('Authorization: Bearer abc123')).not.toContain('abc123');
    expect(redactSecrets('STRIPE_API_KEY=abc123')).not.toContain('abc123');
  });

  it('redacts the configured key header by name', () => {
    const redactor = new SecretRedactor().addHeader('X-Vendor-Token').addHeader(API_KEY_HEADER);
    const redactSecrets = (text: string) => redactor.redact(text);
    expect(redactSecrets('sent x-vendor-token: abc123, ok')).toBe('sent x-vendor-token: ‹redacted›, ok');
    expect(redactSecrets(`${API_KEY_HEADER}: abc123`)).not.toContain('abc123');
    for (const text of [
      '{"X-Vendor-Token":"abc123"}',
      "{'x-vendor-token': 'abc123'}",
      'x-vendor-token=abc123',
      `{"${API_KEY_HEADER}": "abc123"}`,
      '{"authorization":"Bearer abc123"}',
      'authorization=abc123',
      'x-api-key=abc123:def',
      'X-Vendor-Token=abc123=def',
      'authorization=abc123:pass',
      'Authorization: Basic abc123',
      'Authorization: Token abc123',
      '"Authorization": "Digest abc123"',
    ]) {
      expect(redactSecrets(text), text).not.toContain('abc123');
    }
  });

  it('keeps query strings out of error URLs', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({}, 400));
    const error = (await makeClient(fetchImpl)
      .get('/v1/customers', { cursor: 'secret-cursor' })
      .catch((e: unknown) => e)) as StripeHttpError;
    expect(error.url).toBe(`${BASE}/v1/customers`);
    expect(error.message).not.toContain('secret-cursor');
  });

  it('parses Retry-After as seconds or an HTTP date', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfterMs('5', now)).toBe(5000);
    expect(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:10 GMT', now)).toBe(10_000);
    for (const value of ['0', 'Wed, 31 Dec 2025 23:59:00 GMT', 'soon', '1.5', '-1', '+5', '']) {
      expect(parseRetryAfterMs(value, now)).toBeUndefined();
    }
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
  });

  it('names only the system error code of a network error, never its message', async () => {
    const fetchImpl = makeFetch(() => {
      throw new TypeError('fetch failed somewhere odd', {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.vendor.test'), { code: 'ENOTFOUND' }),
      });
    });
    const message = await makeClient(fetchImpl, { maxAttempts: 1 })
      .get('/x')
      .catch((e: Error) => e.message);
    expect(message).toMatch(/Network error calling the Stripe API \(GET\) \(ENOTFOUND\)\./);
    expect(message).not.toMatch(/odd|getaddrinfo/);
  });

  it('reports timeouts clearly', async () => {
    const fetchImpl = makeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    await expect(makeClient(fetchImpl).get('/items?cursor=c')).rejects.toThrow(
      /timed out after \d+ ms \(GET\)/,
    );
  });

  it('caps successful response bodies', async () => {
    const big = makeFetch(
      () => new Response('x'.repeat(100), { status: 200, headers: { 'content-type': 'text/plain' } }),
    );
    await expect(makeClient(big, { maxResponseBytes: 10 }).get('/x')).rejects.toThrow('exceeds the 10 byte limit');
    await expect(makeClient(big, { maxResponseBytes: 1000 }).get('/x')).resolves.toBe('x'.repeat(100));
  });
});

describe('redirects', () => {
  it('never follows redirects and names the target without its query', async () => {
    const fetchImpl = makeFetch(
      () => new Response(null, { status: 302, headers: { location: 'https://other.vendor.test/v1/items?t=1' } }),
    );
    const message = await makeClient(fetchImpl)
      .get('/v1/customers')
      .catch((e: Error) => e.message);
    expect(message).toContain('redirect (HTTP 302) for GET');
    expect(message).toContain('redirects are not followed');
    // The Location is the vendor's text: never quoted.
    expect(message).not.toContain('other.vendor.test');
    await expect(makeClient(fetchImpl).post('/v1/customers', {})).rejects.toThrow(/redirect/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.every(([url]) => !String(url).includes('other.vendor.test'))).toBe(true);
  });
});

describe('retries and concurrency', () => {
  it('retries idempotent GETs on 429/502/503/504 honouring Retry-After', async () => {
    const statuses = [503, 429];
    const fetchImpl = makeFetch(() => {
      const status = statuses.shift();
      if (status === 429) {
        return jsonResponse({}, 429, { 'retry-after': '2' });
      }
      if (status) {
        return jsonResponse({}, status);
      }
      return { ok: true };
    });
    const sleep = vi.fn(async (_ms: number) => undefined);
    const client = makeClient(fetchImpl, { sleep, retryBaseDelayMs: 10 });

    await expect(client.get('/x')).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls[1]).toEqual([2000]);
  });

  it('does not wait for a Retry-After beyond the retry budget and surfaces it', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({}, 503, { 'retry-after': '3600' }));
    const sleep = vi.fn(async (_ms: number) => undefined);
    const error = (await makeClient(fetchImpl, { sleep })
      .get('/x')
      .catch((e: unknown) => e)) as StripeHttpError;

    expect(error).toBeInstanceOf(StripeHttpError);
    expect(error.message).toContain('retry-after=3600s');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries GETs on transient network errors only', async () => {
    let calls = 0;
    const fetchImpl = makeFetch(() => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
      }
      return { ok: true };
    });
    await expect(makeClient(fetchImpl).get('/x')).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);

    const permanent = makeFetch(() => {
      throw new TypeError('Headers.append: invalid header value');
    });
    await expect(makeClient(permanent).get('/x')).rejects.toThrow('Network error');
    expect(permanent).toHaveBeenCalledTimes(1);
  });

  it('never retries a change, and says a change without an answer may have happened', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({}, 503));
    const client = makeClient(fetchImpl);
    const error = (await client.post('/v1/refunds', { charge: 'ch_1' }).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(StripeHttpError);
    expect(error.message.startsWith(OUTCOME_UNKNOWN_TEXT)).toBe(true);
    expect(isOutcomeUnknown(error)).toBe(true);
    await expect(client.delete('/v1/invoices/in_1')).rejects.toBeInstanceOf(StripeHttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const failing = makeFetch(() => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
    });
    const dropped = (await makeClient(failing).post('/v1/refunds', { charge: 'ch_1' }).catch((e: unknown) => e)) as Error;
    expect(dropped).toBeInstanceOf(OutcomeUnknownError);
    expect(dropped.message).toBe(`${OUTCOME_UNKNOWN_TEXT} (Network error calling the Stripe API (POST) (ECONNRESET))`);
    expect(failing).toHaveBeenCalledTimes(1);

    const refused = makeFetch(() => jsonResponse({ error: { type: 'invalid_request_error', code: 'charge_already_refunded' } }, 400));
    const four = (await makeClient(refused).post('/v1/refunds', { charge: 'ch_1' }).catch((e: unknown) => e)) as Error;
    expect(four.message).toContain('(invalid_request_error: charge_already_refunded)');
    expect(four.message).toContain('Nothing was changed.');
    expect(isOutcomeUnknown(four)).toBe(false);
  });

  it('gives a timed-out change the outcome-unknown answer and sends it exactly once', async () => {
    const hanging = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const client = new StripeClient({ apiKey: 'test-api-key', baseUrl: BASE, fetchImpl: hanging as unknown as typeof fetch, timeoutMs: 20 });
    const error = (await client.post('/v1/refunds', { charge: 'ch_1' }).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(OutcomeUnknownError);
    expect(isOutcomeUnknown(error)).toBe(true);
    expect(error.message).toBe(`${OUTCOME_UNKNOWN_TEXT} (Stripe API request timed out after 20 ms (POST))`);
    expect(hanging).toHaveBeenCalledTimes(1);

    // A read that times out changed nothing: not an unknown outcome.
    const read = (await client.get('/v1/charges/ch_1').catch((e: unknown) => e)) as Error;
    expect(isOutcomeUnknown(read)).toBe(false);
  });

  it('gives a change whose answer cannot be read the outcome-unknown answer', async () => {
    const fetchImpl = makeFetch(() => new Response('x'.repeat(64), { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = new StripeClient({ apiKey: 'test-api-key', baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch, maxResponseBytes: 16 });
    const error = (await client.post('/v1/refunds', { charge: 'ch_1' }).catch((e: unknown) => e)) as Error;
    expect(isOutcomeUnknown(error)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('sends a change form-encoded with an Idempotency-Key, the given one or a new one each time', async () => {
    const seen: RequestInit[] = [];
    const fetchImpl = makeFetch((_url, init) => {
      seen.push(init ?? {});
      return { id: 'x' };
    });
    let n = 0;
    const client = makeClient(fetchImpl, { newIdempotencyKey: () => `generated-${(n += 1)}` });
    await client.post('/v1/invoiceitems', { customer: 'cus_1', pricing: { price: 'price_1' }, metadata: { a: 'b' } });
    await client.post('/v1/payment_links', { line_items: [{ price: 'price_1', quantity: 2 }] }, { idempotencyKey: 'given-key-123' });
    await client.post('/v1/customers', {});
    expect(headersOf(seen[0])['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(decodeURIComponent(String(seen[0]?.body))).toBe('customer=cus_1&pricing[price]=price_1&metadata[a]=b');
    expect(decodeURIComponent(String(seen[1]?.body))).toBe('line_items[0][price]=price_1&line_items[0][quantity]=2');
    expect(seen.map(init => headersOf(init)['Idempotency-Key'])).toEqual(['generated-1', 'given-key-123', 'generated-2']);
    await expect(client.post('/v1/customers', {}, { idempotencyKey: 'bad key' })).rejects.toThrow('idempotencyKey');
  });

  it('refuses any change that is not on its fixed list, and any field that chooses who gets money', async () => {
    const fetchImpl = makeFetch(() => ({ id: 'x' }));
    const client = makeClient(fetchImpl);
    for (const [method, path] of [
      ['POST', '/v1/payouts'],
      ['POST', '/v1/transfers'],
      ['POST', '/v1/accounts/acct_1'],
      ['POST', '/v1/customers/cus_1/sources'],
      ['POST', '/v1/accounts/acct_1/external_accounts'],
      ['DELETE', '/v1/customers/cus_1'],
      ['POST', '/v1/webhook_endpoints'],
      ['POST', '/v1/treasury/outbound_payments'],
      ['POST', '/v1/refunds/re_1/cancel'],
      ['DELETE', '/v1/products/prod_1'],
    ] as const) {
      const call = method === 'POST' ? client.post(path, {}) : client.delete(path);
      await expect(call, `${method} ${path}`).rejects.toThrow('never sends that change');
    }
    for (const [path, body] of [
      ['/v1/refunds', { charge: 'ch_1', instructions_email: 'someone@else.test' }],
      ['/v1/refunds', { charge: 'ch_1', origin: 'customer_balance' }],
      ['/v1/refunds', { charge: 'ch_1', customer: 'cus_2' }],
      ['/v1/refunds', { charge: 'ch_1', reverse_transfer: true }],
      ['/v1/invoices', { customer: 'cus_1', transfer_data: { destination: 'acct_1' } }],
      ['/v1/payment_links', { line_items: [], on_behalf_of: 'acct_1' }],
      ['/v1/customers/cus_1', { invoice_settings: { default_payment_method: 'pm_1' } }],
      ['/v1/customers/cus_1', { balance: -500 }],
      ['/v1/invoices/in_1/pay', { payment_method: 'pm_1' }],
      ['/v1/subscriptions/sub_1', { items: [{ price: 'p' }], application_fee_percent: 5 }],
      ['/v1/customers/cus_1', { default_card: 'card_1' }],
    ] as const) {
      await expect(client.post(path, body as Record<string, unknown>), `${path} ${JSON.stringify(body)}`).rejects.toThrow('chooses who gets money');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('releases the concurrency slot after failures', async () => {
    let calls = 0;
    const fetchImpl = makeFetch(() => {
      calls += 1;
      if (calls === 1) {
        throw new DOMException('timeout', 'TimeoutError');
      }
      if (calls === 2) {
        return jsonResponse({}, 400);
      }
      return { ok: true };
    });
    const client = makeClient(fetchImpl, { maxConcurrency: 1 });
    await expect(client.get('/x')).rejects.toThrow('timed out');
    await expect(client.get('/x')).rejects.toBeInstanceOf(StripeHttpError);
    await expect(client.get('/x')).resolves.toEqual({ ok: true });
  });

  it('limits concurrent requests per client', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = makeFetch(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight -= 1;
      return { ok: true };
    });
    const client = makeClient(fetchImpl, { maxConcurrency: 2 });

    await Promise.all(Array.from({ length: 8 }, () => client.get('/x')));
    expect(fetchImpl).toHaveBeenCalledTimes(8);
    expect(peak).toBe(2);
  });
});

describe('against a local upstream (real sockets)', () => {
  let upstream: Server | undefined;

  afterEach(async () => {
    await new Promise<void>(resolve => (upstream ? upstream.close(() => resolve()) : resolve()));
    upstream = undefined;
  });

  async function startUpstream(handler: Parameters<typeof createHttpServer>[1]): Promise<string> {
    upstream = createHttpServer(handler);
    await new Promise<void>(resolve => upstream?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  }

  it('sends the key, refuses a redirect and does not contact the redirect target', async () => {
    const seen: Array<{ url?: string; key?: string }> = [];
    const base = await startUpstream((req, res) => {
      seen.push({ url: req.url, key: req.headers[API_KEY_HEADER.toLowerCase()] as string | undefined });
      if (req.url === '/v1/v1/customers/1') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"1"}');
        return;
      }
      res.writeHead(302, { location: `${base}/v1/customers/1` }).end();
    });
    const client = new StripeClient({ apiKey: 'local-key-123456', baseUrl: base });

    await expect(client.get('/v1/customers/1')).resolves.toEqual({ id: '1' });
    await expect(client.get('/moved')).rejects.toThrow('redirects are not followed');
    expect(seen).toEqual([
      { url: '/v1/v1/customers/1', key: 'Bearer local-key-123456' },
      { url: '/v1/moved', key: 'Bearer local-key-123456' },
    ]);
  });

  it('times out a stalled upstream', async () => {
    const base = await startUpstream(() => {
      // never answers
    });
    const client = new StripeClient({ apiKey: 'k', baseUrl: base, timeoutMs: 100, maxAttempts: 1 });
    await expect(client.get('/slow')).rejects.toThrow(/timed out after 100 ms/);
    upstream?.closeAllConnections();
  });
});
