import { randomUUID } from 'node:crypto';
import { ConfigError, readEnvBoolean, readEnvInteger, readEnvString, type Env } from '../config-env.js';
import { OutcomeUnknownError, StripeHttpError, describeUrl, parseRetryAfterMs, requestIdFrom, SecretRedactor, UpstreamRedirectError } from '../errors.js';
import { USER_AGENT } from '../version.js';
import { IDEMPOTENCY_KEY_PATTERN } from './values.js';

export interface StripeClientOptions {
  /**
   * The secret: a restricted key (recommended), a secret key, or an OAuth
   * access token of a Stripe App. When omitted, read from STRIPE_API_KEY in
   * `credentialEnv`. Sent as `Authorization: Bearer`.
   */
  apiKey?: string;
  /** API base URL (default https://api.stripe.com). When omitted, read from STRIPE_BASE_URL in `credentialEnv`. */
  baseUrl?: string;
  /**
   * Where omitted credentials (apiKey, baseUrl) are read from. Defaults to
   * process.env for the standalone server. The gateway passes `{}`, so an
   * embedded instance only ever uses the credentials it was given.
   */
  credentialEnv?: Env;
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout covering headers and body (default 30 s, env STRIPE_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Maximum number of concurrent upstream requests from this client (default 4, env STRIPE_MAX_CONCURRENCY). */
  maxConcurrency?: number;
  /** Largest successful response body read, in bytes (default 10 MB, env STRIPE_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  /** Total attempts for GETs on 429/500/502/503/504 and transient network errors (default 3). Changes are sent once. */
  maxAttempts?: number;
  /** Base delay of the exponential backoff between retries (default 500 ms). */
  retryBaseDelayMs?: number;
  /**
   * Total time one call may spend waiting between retries (default 10 s). A
   * Retry-After that does not fit in the remaining budget is not waited for;
   * the response is returned to the caller instead.
   */
  retryBudgetMs?: number;
  /** Allow a base URL outside api.stripe.com (env STRIPE_ALLOW_CUSTOM_BASE_URL=true). */
  allowCustomBaseUrl?: boolean;
  /** Injectable for tests: makes the Idempotency-Key of a change sent without one. */
  newIdempotencyKey?: () => string;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export type QueryValue = string | number | boolean | null | undefined;
export type Query = Record<string, QueryValue | readonly QueryValue[]>;

type HttpMethod = 'GET' | 'POST' | 'DELETE';

/** Header that carries the key (as `Bearer <key>`); error text redaction follows it. */
export const API_KEY_HEADER = 'Authorization';

/** The Stripe API version every request asks for, so answers keep one shape whatever the account's default is. */
export const STRIPE_API_VERSION = '2026-09-30.endive';

/** Where Stripe's API answers. */
export const DEFAULT_BASE_URL = 'https://api.stripe.com';

/** Hosts the key may be sent to (exact host or any subdomain). Loopback http is always allowed for local mocks. */
export const UPSTREAM_HOST_SUFFIXES: readonly string[] = ['api.stripe.com'];

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES_LIMIT = 100 * 1024 * 1024;
/** How much of an error body is read to find Stripe's error code; the rest is discarded unread. */
const MAX_ERROR_BODY_BYTES = 16 * 1024;

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
/** Largest delay accepted by Node timers. */
const MAX_TIMER_MS = 2_147_483_647;
/** System error codes a network error may name: a fixed list, so no other text from a cause is ever shown. */
const SHOWN_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * The changes this server can ever send: method and path template (`{id}` is
 * one path segment). Anything else is refused by the client before it is
 * sent, whatever a tool asks for. Nothing here creates a payout or a
 * transfer, touches a connected account, an external or bank account, the
 * account's settings, Treasury, Issuing, webhook endpoints or API keys.
 */
export const ALLOWED_WRITES: ReadonlyArray<readonly ['POST' | 'DELETE', string]> = Object.freeze([
  ['POST', '/v1/customers'],
  ['POST', '/v1/customers/{id}'],
  ['POST', '/v1/invoices'],
  ['POST', '/v1/invoices/{id}'],
  ['DELETE', '/v1/invoices/{id}'],
  ['POST', '/v1/invoices/{id}/finalize'],
  ['POST', '/v1/invoices/{id}/send'],
  ['POST', '/v1/invoices/{id}/void'],
  ['POST', '/v1/invoices/{id}/pay'],
  ['POST', '/v1/invoices/{id}/mark_uncollectible'],
  ['POST', '/v1/invoiceitems'],
  ['DELETE', '/v1/invoiceitems/{id}'],
  ['POST', '/v1/credit_notes'],
  ['POST', '/v1/credit_notes/{id}/void'],
  ['POST', '/v1/products'],
  ['POST', '/v1/products/{id}'],
  ['POST', '/v1/prices'],
  ['POST', '/v1/prices/{id}'],
  ['POST', '/v1/subscriptions/{id}'],
  ['DELETE', '/v1/subscriptions/{id}'],
  ['POST', '/v1/refunds'],
  ['POST', '/v1/payment_intents/{id}/capture'],
  ['POST', '/v1/payment_intents/{id}/cancel'],
  ['POST', '/v1/payment_links'],
  ['POST', '/v1/payment_links/{id}'],
  ['POST', '/v1/disputes/{id}'],
  ['POST', '/v1/disputes/{id}/close'],
] as const);

/**
 * Fields no change may carry, at any depth: each chooses or changes who gets
 * money (a payout's or transfer's destination, a connected account, fees to a
 * platform, a refund sent somewhere else than to the payer), or the bank
 * details and payment sources money is drawn from or paid to. The tools never
 * build them; the client refuses a body that holds one all the same.
 */
export const FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  'destination',
  'transfer_data',
  'transfer_group',
  'on_behalf_of',
  'application_fee_amount',
  'application_fee_percent',
  'reverse_transfer',
  'refund_application_fee',
  'instructions_email',
  'origin',
  'payout_method',
  'bank_account',
  'external_account',
  'source',
  'default_source',
  'card',
  'payment_method',
  'default_payment_method',
  'mandate',
  'balance',
  'cash_balance',
  'default_bank_account',
  'default_card',
  'default_alipay_account',
]);

/** Fields refused on one path only: a refund goes to the payer, never to a customer's balance. */
const FORBIDDEN_BY_PATH: ReadonlyArray<readonly [string, readonly string[]]> = [['/v1/refunds', ['customer', 'currency']]];

const WRITE_PATTERNS = ALLOWED_WRITES.map(
  ([method, template]) => [method, new RegExp(`^${template.replace(/\{id\}/g, '[A-Za-z0-9_-]{1,255}')}$`)] as const,
);

/** Whether the client would send this change at all. */
export function isAllowedWrite(method: string, path: string): boolean {
  return WRITE_PATTERNS.some(([allowed, pattern]) => allowed === method && pattern.test(path));
}

/** The first forbidden field in a body, at any depth, or undefined. */
export function forbiddenField(path: string, body: unknown, depth = 0): string | undefined {
  if (depth > 16 || body === null || typeof body !== 'object') return undefined;
  const extra = depth === 0 ? (FORBIDDEN_BY_PATH.find(([p]) => p === path)?.[1] ?? []) : [];
  if (Array.isArray(body)) {
    for (const entry of body) {
      const found = forbiddenField(path, entry, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (FORBIDDEN_FIELDS.has(key) || extra.includes(key)) return key;
    // Metadata keys are the account's own words (a key named source is fine there); its values are text.
    if (key === 'metadata') continue;
    const found = forbiddenField(path, value, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export interface WriteOptions {
  /** Sent as Idempotency-Key. Without it the client makes a new one for this change. */
  idempotencyKey?: string;
}

/**
 * The client as handed to tool handlers. Read-only tools get a view whose
 * change methods throw (see readOnlyClient), so the write gate does not
 * depend on tool annotations alone.
 */
export interface UpstreamClient {
  get<T>(path: string, query?: Query): Promise<T>;
  post<T>(path: string, body?: Record<string, unknown>, options?: WriteOptions): Promise<T>;
  delete<T>(path: string, options?: WriteOptions): Promise<T>;
}

/** A view of the client that only allows GET. */
export function readOnlyClient(client: UpstreamClient, toolName: string): UpstreamClient {
  const refuse = (method: string) => async () => {
    throw new Error(`Read-only tool ${toolName} attempted an upstream ${method}; refused.`);
  };
  return {
    get: (path, query) => client.get(path, query),
    post: refuse('POST'),
    delete: refuse('DELETE'),
  };
}

/**
 * Stripe's form encoding: nested objects as `a[b]=`, arrays as `a[0][b]=`.
 * Undefined values are left out; null is sent as an empty value, which
 * Stripe reads as "unset".
 */
export function encodeForm(body: Record<string, unknown>): string {
  const params = new URLSearchParams();
  const add = (prefix: string, value: unknown, depth: number): void => {
    if (value === undefined) return;
    if (depth > 8) throw new Error('Refused: the change is nested too deep. Nothing was sent.');
    if (value === null) {
      params.append(prefix, '');
    } else if (Array.isArray(value)) {
      value.forEach((entry, index) => add(`${prefix}[${index}]`, entry, depth + 1));
    } else if (typeof value === 'object') {
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) add(`${prefix}[${key}]`, entry, depth + 1);
    } else {
      params.append(prefix, String(value));
    }
  };
  for (const [key, value] of Object.entries(body)) add(key, value, 0);
  return params.toString();
}

/**
 * Client for the Stripe API. Authenticates with `Authorization: Bearer` and
 * asks for one API version (STRIPE_API_VERSION).
 *
 * Redirects are never followed, so the key cannot be forwarded to another
 * origin. GETs are retried with backoff on throttling, server errors and
 * transient network failures. A change (POST, DELETE) is sent exactly once,
 * never repeated by the client, whatever happens: one that may have moved
 * money is not repeated on a guess. Every POST carries an Idempotency-Key,
 * so a caller that repeats a change with the same key gets it done only once.
 * Only the changes in ALLOWED_WRITES are ever sent, and never with a field in
 * FORBIDDEN_FIELDS.
 *
 * Each client owns a SecretRedactor holding its own key; errors raised by the
 * client, and the audit and tool results of calls made through it, are
 * redacted with it.
 */
export class StripeClient implements UpstreamClient {
  readonly redactor: SecretRedactor;
  private readonly apiKey?: string;
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryBudgetMs: number;
  private readonly semaphore: Semaphore;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly newIdempotencyKey: () => string;

  constructor(options: StripeClientOptions = {}) {
    const credentialEnv = options.credentialEnv ?? process.env;
    this.apiKey = options.apiKey ?? readEnvString('STRIPE_API_KEY', credentialEnv);
    this.redactor = new SecretRedactor().addHeader(API_KEY_HEADER).addSecret(this.apiKey);
    this.baseUrl = trimTrailingSlash(options.baseUrl ?? readEnvString('STRIPE_BASE_URL', credentialEnv) ?? DEFAULT_BASE_URL);
    assertSafeBaseUrl(this.baseUrl, options.allowCustomBaseUrl ?? readEnvBoolean('STRIPE_ALLOW_CUSTOM_BASE_URL', false));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = intOption('timeoutMs', options.timeoutMs, 'STRIPE_TIMEOUT_MS', 30_000, 1, MAX_TIMER_MS);
    this.maxResponseBytes = intOption(
      'maxResponseBytes',
      options.maxResponseBytes,
      'STRIPE_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1,
      MAX_RESPONSE_BYTES_LIMIT,
    );
    this.semaphore = new Semaphore(intOption('maxConcurrency', options.maxConcurrency, 'STRIPE_MAX_CONCURRENCY', 4, 1, 64));
    this.maxAttempts = intOption('maxAttempts', options.maxAttempts, undefined, 3, 1, 10);
    this.retryBaseDelayMs = intOption('retryBaseDelayMs', options.retryBaseDelayMs, undefined, 500, 0, 60_000);
    this.retryBudgetMs = intOption('retryBudgetMs', options.retryBudgetMs, undefined, 10_000, 0, 600_000);
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.newIdempotencyKey = options.newIdempotencyKey ?? (() => `mcp-${randomUUID()}`);
  }

  async get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>('GET', path, this.buildUrl(path, query));
  }

  async post<T>(path: string, body: Record<string, unknown> = {}, options?: WriteOptions): Promise<T> {
    this.assertWrite('POST', path, body);
    return this.request<T>('POST', path, this.buildUrl(path), body, this.idempotencyKey(options));
  }

  async delete<T>(path: string, options?: WriteOptions): Promise<T> {
    this.assertWrite('DELETE', path, undefined);
    return this.request<T>('DELETE', path, this.buildUrl(path), undefined, this.idempotencyKey(options));
  }

  buildUrl(path: string, query?: Query): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${normalizedPath}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      for (const entry of Array.isArray(value) ? value : [value]) {
        if (entry === undefined || entry === null || entry === '') continue;
        url.searchParams.append(key, String(entry));
      }
    }
    return url.toString();
  }

  private assertWrite(method: 'POST' | 'DELETE', path: string, body: Record<string, unknown> | undefined): void {
    if (!isAllowedWrite(method, path)) {
      throw new Error(`Refused: this server never sends that change to Stripe (${method}). Nothing was sent.`);
    }
    const field = forbiddenField(path, body);
    if (field !== undefined) {
      throw new Error(
        `Refused: the change holds a field that chooses who gets money or touches bank details (${field}). Nothing was sent.`,
      );
    }
  }

  private idempotencyKey(options: WriteOptions | undefined): string {
    const given = options?.idempotencyKey;
    if (given === undefined) return this.newIdempotencyKey();
    if (typeof given !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(given)) {
      throw new Error('Refused: idempotencyKey must be 8-100 letters, digits, underscores or dashes. Nothing was sent.');
    }
    return given;
  }

  private headers(): Record<string, string> {
    if (!this.apiKey) {
      throw new Error('Missing STRIPE_API_KEY. Set it in the MCP server environment.');
    }
    return {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      'Stripe-Version': STRIPE_API_VERSION,
      [API_KEY_HEADER]: `Bearer ${this.apiKey}`,
    };
  }

  private async request<T>(
    method: HttpMethod,
    path: string,
    url: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<T> {
    const headers = this.headers();
    const init: RequestInit = { method, headers };
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = encodeForm(body ?? {});
    }

    return this.execute(method, url, init, async response => {
      if (isRedirect(response.status)) {
        await discardBody(response);
        throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response, method)), {
          status: response.status,
          requestId: requestIdFrom(response.headers),
        });
      }

      if (!response.ok) {
        // Only Stripe's error type and code are read from the body, and kept only when they are on our fixed lists
        // (errors.ts); the message and everything else are discarded.
        const { type, code } = await readErrorCodes(response);
        throw new StripeHttpError({
          status: response.status,
          url: describeUrl(url),
          retryAfter: response.headers.get('retry-after') ?? undefined,
          requestId: requestIdFrom(response.headers),
          errorType: type,
          errorCode: code,
          change: method !== 'GET',
          path,
        });
      }

      try {
        return (await readResponseBody(response, this.maxResponseBytes)) as T;
      } catch (error) {
        // A timeout or a dropped connection goes on to execute, which makes it an outcome-unknown error for a change.
        // Any other failure to read the answer to a change leaves its outcome unknown as well: it is not repeated.
        if (method === 'GET' || isTimeoutError(error) || isTransientNetworkError(error)) throw error;
        throw new OutcomeUnknownError(`the answer of the Stripe API could not be read (${method})`);
      }
    });
  }

  /**
   * Run one logical request: limit concurrency, apply the timeout, and retry
   * GETs on retryable statuses and transient network errors within the retry
   * budget. A change is attempted once. `handle` runs while the concurrency
   * slot is held, so body reads count against it.
   */
  private async execute<R>(
    method: HttpMethod,
    url: string,
    init: RequestInit,
    handle: (response: Response) => Promise<R>,
  ): Promise<R> {
    const maxAttempts = method === 'GET' ? this.maxAttempts : 1;
    let slept = 0;

    for (let attempt = 1; ; attempt += 1) {
      const canRetry = attempt < maxAttempts;
      let delayMs: number | undefined;
      const release = await this.semaphore.acquire();
      try {
        const signal = AbortSignal.timeout(this.timeoutMs);
        let response: Response | undefined;
        try {
          response = await this.fetchImpl(url, { ...init, redirect: 'manual', signal });
        } catch (error) {
          delayMs = canRetry && isTransientNetworkError(error) ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) {
            throw this.transportError(method, error);
          }
        }

        if (response) {
          if (canRetry && RETRYABLE_STATUS.has(response.status)) {
            delayMs = this.retryDelay(attempt, parseRetryAfterMs(response.headers.get('retry-after')), slept);
          }
          if (delayMs === undefined) {
            try {
              return await handle(response);
            } catch (error) {
              if (isTimeoutError(error)) {
                throw this.transportError(method, error);
              }
              if (!isTransientNetworkError(error)) {
                throw error;
              }
              delayMs = canRetry ? this.retryDelay(attempt, undefined, slept) : undefined;
              if (delayMs === undefined) {
                throw this.transportError(method, error);
              }
            }
          }
          await discardBody(response);
        }
      } finally {
        release();
      }
      const wait = delayMs ?? 0;
      slept += wait;
      await this.sleep(wait);
    }
  }

  private retryDelay(attempt: number, retryAfterMs: number | undefined, slept: number): number | undefined {
    const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseDelayMs;
    const delay = Math.max(backoff, retryAfterMs ?? 0);
    return slept + delay > this.retryBudgetMs ? undefined : delay;
  }

  // Our own words with the method only. A change that got no answer may still have been carried out by Stripe: it
  // becomes an OutcomeUnknownError, which starts with the fixed OUTCOME_UNKNOWN_TEXT.
  private transportError(method: HttpMethod, error: unknown): Error {
    const code = (error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined) ?? undefined;
    const shown = typeof code === 'string' && SHOWN_NETWORK_CODES.has(code) ? ` (${code})` : '';
    const why = isTimeoutError(error)
      ? `Stripe API request timed out after ${this.timeoutMs} ms (${method})`
      : `Network error calling the Stripe API (${method})${shown}`;
    if (method !== 'GET') return new OutcomeUnknownError(this.redactor.redact(why), { cause: error });
    return new Error(this.redactor.redact(`${why}.`), { cause: error });
  }
}

/** Option value if given (validated), else the environment variable (if any), else the default. */
function intOption(
  optionName: string,
  value: number | undefined,
  envName: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new ConfigError(`${optionName} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }
  return envName ? readEnvInteger(envName, fallback, { min, max }) : fallback;
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next();
      } else {
        this.active -= 1;
      }
    };
  }
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The redirect's Location is the vendor's text and is never quoted; only the status and our own request. */
function redirectRefusedMessage(response: Response, method: HttpMethod): string {
  return `Stripe API responded with a redirect (HTTP ${response.status}) for ${method}; redirects are not followed.`;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** fetch reports connection failures as TypeError with a coded cause; only those are retried. */
function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  return causeCodes(error.cause).some(code => TRANSIENT_NETWORK_CODES.has(code));
}

function causeCodes(cause: unknown, depth = 0): string[] {
  if (typeof cause !== 'object' || cause === null || depth > 3) {
    return [];
  }
  const codes: string[] = [];
  const { code, errors, cause: inner } = cause as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') {
    codes.push(code);
  }
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      codes.push(...causeCodes(entry, depth + 1));
    }
  }
  codes.push(...causeCodes(inner, depth + 1));
  return codes;
}

/** Read at most `limit` bytes of the body; cancels the rest and reports whether it was longer. */
async function readUpTo(response: Response, limit: number): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      exceeded = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }
}

/**
 * Stripe's error `type` and `code` from an error body, as raw strings; StripeHttpError keeps them only when they are
 * on its fixed lists. Anything that goes wrong while reading gives nothing: the error is still the HTTP status.
 */
async function readErrorCodes(response: Response): Promise<{ type?: string; code?: string }> {
  try {
    const { bytes, exceeded } = await readUpTo(response, MAX_ERROR_BODY_BYTES);
    if (exceeded) return {};
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { error?: { type?: unknown; code?: unknown } };
    const type = typeof parsed?.error?.type === 'string' ? parsed.error.type : undefined;
    const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : undefined;
    return { type, code };
  } catch {
    await discardBody(response);
    return {};
  }
}

/** Successful bodies are read up to maxBytes; a larger response is an error, not a truncated result. */
async function readResponseBody(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new Error(`Stripe API response of ${declared} bytes exceeds the ${maxBytes} byte limit (STRIPE_MAX_RESPONSE_BYTES).`);
  }
  let read: { bytes: Uint8Array; exceeded: boolean };
  try {
    read = await readUpTo(response, maxBytes);
  } catch (error) {
    if (isTimeoutError(error) || isTransientNetworkError(error)) {
      throw error;
    }
    throw new Error('The Stripe API response could not be read.');
  }
  const { bytes, exceeded } = read;
  if (exceeded) {
    throw new Error(`Stripe API response exceeds the ${maxBytes} byte limit (STRIPE_MAX_RESPONSE_BYTES).`);
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return null;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

function assertSafeBaseUrl(baseUrl: string, allowCustomHost: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigError('STRIPE_BASE_URL is not a valid URL.');
  }

  if (parsed.username || parsed.password || baseUrl.includes('?') || baseUrl.includes('#')) {
    throw new ConfigError('STRIPE_BASE_URL must not contain credentials, a query string or a fragment.');
  }

  if (isLocalHost(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return;
  }

  if (parsed.protocol !== 'https:') {
    throw new ConfigError(
      'Refusing to send the API key over a scheme other than https://. Use https:// (loopback http:// is allowed for local mocks).',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (allowCustomHost || UPSTREAM_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))) {
    return;
  }

  throw new ConfigError(
    `Refusing to send the API key to that host: STRIPE_BASE_URL must be on ${UPSTREAM_HOST_SUFFIXES.join(', ')}. ` +
      'Set STRIPE_ALLOW_CUSTOM_BASE_URL=true to allow another host.',
  );
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}
