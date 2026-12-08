/**
 * Errors and redaction.
 *
 * The rule: no text the upstream API controls ever reaches a host, a result
 * or an audit record through an error. An HTTP error carries the status, our
 * own hint for it, and a parsed Retry-After; never the response body, the
 * vendor's error code or message, or a redirect's Location. Upstream text can
 * quote the request, personal data, or part of the key, and no redactor
 * recognises every fragment.
 *
 * Redaction is the second line: every instance redacts its key (the exact
 * value, its URL- and JSON-encoded forms, and any fragment of
 * FRAGMENT_LENGTH characters or more of its secret part, see fragmentStart)
 * from everything it returns, always on structured values before they are
 * serialised, and before anything is cut short.
 */

/** Configured secrets shorter than this are not redacted by value (too likely to hit normal text). */
export const MIN_SECRET_LENGTH = 8;
/** Any piece of a secret this long or longer is redacted, wherever it appears. */
export const FRAGMENT_LENGTH = 6;
/** Values nested deeper than this are replaced by redactDeep, never passed on. */
export const MAX_REDACT_DEPTH = 64;
/**
 * What a redacted value is replaced by. Its brackets are not ASCII, so it cannot be a piece of a key typed or
 * issued as ASCII; a key that contains it or shares a FRAGMENT_LENGTH piece with it is refused (overlapsMarker).
 */
export const REDACTION_MARKER = '‹redacted›';

/** Whether a secret could survive its own redaction: it contains the marker, or shares a piece with it. */
export function overlapsMarker(value: string): boolean {
  if (value.includes(REDACTION_MARKER)) {
    return true;
  }
  for (let i = 0; i + FRAGMENT_LENGTH <= REDACTION_MARKER.length; i += 1) {
    if (value.includes(REDACTION_MARKER.slice(i, i + FRAGMENT_LENGTH))) {
      return true;
    }
  }
  return false;
}

/**
 * A Stripe secret or restricted key in the current format: `sk_` or `rk_`, the mode, a version digit and then
 * the account id (Stripe's account ids start with `1`), followed by the secret part.
 */
const STRIPE_KEY_WITH_ACCOUNT = /^((?:sk|rk)_(?:test|live)_)[0-9]1[0-9A-Za-z]/;
/**
 * How much of such a key's body (after `sk_test_` and the like) is not secret: the version digit and the account
 * id, which Stripe repeats in the ids of prices, payments, charges, refunds, invoices and in the account id
 * itself. Stripe's account ids are `acct_1` and 15 characters, so the version digit, the `1` and those 15
 * characters make 17; every character after them is secret.
 */
export const STRIPE_ACCOUNT_SPAN = 17;
/** The secret part left after the span must be at least this long, or every piece of the key is redacted. */
export const MIN_SECRET_TAIL = 32;

/**
 * Where the pieces of a secret begin. The whole value is always redacted; its FRAGMENT_LENGTH pieces are taken
 * only from the part that is secret. For a Stripe key in the current format (STRIPE_KEY_WITH_ACCOUNT) that is
 * the tail after the prefix and STRIPE_ACCOUNT_SPAN characters: the prefix and the account id also stand in
 * ordinary Stripe ids (`price_…`, `pi_…`, `ch_…`, `re_…`, `in_…`), so pieces of them would cut those ids to
 * `‹redacted›` and make them useless in the next call. Any other value, and a Stripe key whose tail would be
 * shorter than MIN_SECRET_TAIL, gives pieces from its whole length, as before.
 */
export function fragmentStart(value: string): number {
  const match = STRIPE_KEY_WITH_ACCOUNT.exec(value);
  if (!match) return 0;
  const start = (match[1] ?? '').length + STRIPE_ACCOUNT_SPAN;
  return value.length - start >= MIN_SECRET_TAIL ? start : 0;
}

/** Matches `<name>: <value>`, `<name>=<value>` and `"<name>": "<value>"` for one header (case-insensitive). */
function headerPattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(String.raw`["']?${escaped}["']?\s*[:=]\s*["']?[^"',\s}]+`, 'gi');
}

/** Patterns that are always applied: credential-shaped key/value pairs. They hold no secret values. */
const BASE_PATTERNS: readonly RegExp[] = [
  headerPattern('x-api-key'),
  // Any scheme word (Bearer, Basic, Token, ...) followed by the credentials.
  /["']?authorization["']?\s*[:=]\s*["']?(?:[a-z][\w-]*\s+)?[^"',\s}]+/gi,
  /(apiKey|STRIPE_API_KEY|api_key|access_token)["']?\s*[:=]\s*["']?[^"',\s}]+/gi,
];

/**
 * Redacts the secrets of one client, and so of one gateway or server
 * instance: the exact values (raw, URL-encoded and JSON-escaped), every
 * fragment of FRAGMENT_LENGTH characters or more of them, and the values of
 * named credential headers. Each instance owns its redactor, so a host that
 * runs several tenants in one process never mixes their keys, and a tenant's
 * key is released with its instance. There is no process-wide registry.
 */
export class SecretRedactor {
  private readonly secrets = new Set<string>();
  private readonly fragments = new Set<string>();
  private readonly patterns: RegExp[] = [...BASE_PATTERNS];

  /** Redact this value and every piece of it. Values shorter than MIN_SECRET_LENGTH are ignored. */
  addSecret(value: string | undefined): this {
    if (!value || value.length < MIN_SECRET_LENGTH) {
      return this;
    }
    for (const form of new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) {
      this.secrets.add(form);
      const start = fragmentStart(form);
      for (let i = start; i + FRAGMENT_LENGTH <= form.length; i += 1) {
        this.fragments.add(form.slice(i, i + FRAGMENT_LENGTH));
      }
    }
    return this;
  }

  /** Redact the value of this header wherever it appears as `<name>: <value>` or `<name>=<value>`. */
  addHeader(name: string): this {
    const pattern = headerPattern(name);
    if (!this.patterns.some(existing => existing.source === pattern.source)) {
      this.patterns.push(pattern);
    }
    return this;
  }

  /** Whether this exact value is one of this instance's secrets. */
  hasSecret(value: string): boolean {
    return this.secrets.has(value);
  }

  /** Whether the text contains one of the secrets in any form, or any FRAGMENT_LENGTH-character piece of one. */
  matches(text: string): boolean {
    for (const secret of this.secrets) {
      if (text.includes(secret)) return true;
    }
    if (this.fragments.size === 0) return false;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) return true;
    }
    return false;
  }

  redact(value: string): string {
    let result = value;
    for (const secret of this.secrets) {
      result = result.split(secret).join('‹redacted›');
    }
    return applyPatterns(this.redactFragments(result), this.patterns);
  }

  /** Every run of text covered by a FRAGMENT_LENGTH-character piece of a secret becomes one ‹redacted›. */
  private redactFragments(text: string): string {
    if (this.fragments.size === 0 || text.length < FRAGMENT_LENGTH) {
      return text;
    }
    let covered: Uint8Array | undefined;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) {
        covered ??= new Uint8Array(text.length);
        covered.fill(1, i, i + FRAGMENT_LENGTH);
      }
    }
    if (!covered) {
      return text;
    }
    let out = '';
    let i = 0;
    while (i < text.length) {
      if (covered[i]) {
        out += '‹redacted›';
        while (i < text.length && covered[i]) i += 1;
      } else {
        out += text[i];
        i += 1;
      }
    }
    return out;
  }
}

function applyPatterns(value: string, patterns: readonly RegExp[]): string {
  return patterns.reduce(
    (current, pattern) =>
      current.replace(pattern, match => {
        // Split at the first separator only: the value may itself contain `:` or `=`.
        const [, key = 'secret', separator = ':'] = /^(.*?)\s*([:=])/.exec(match) ?? [];
        return `${key.trim()}${separator} ‹redacted›`;
      }),
    value,
  );
}

/** Our own guidance per HTTP status, for Stripe's documented statuses. */
const STATUS_HINTS: Record<number, string> = {
  400: 'Stripe did not accept the request as written (a missing or wrong value). Check the values and try again.',
  401: 'Stripe rejected the key (invalid, revoked or expired). The key must be renewed.',
  402: 'Stripe could not carry out the payment (for example the card was declined). Nothing was charged or refunded.',
  403: 'The key may not do this: it lacks the permission in Stripe. The permission must be added to the key or app.',
  404: 'Stripe found no such object for this account. Check the id.',
  409: 'Stripe saw a conflicting request (the same idempotencyKey with other values, or the same object at once). Nothing new was done.',
  424: 'Stripe could not reach a service it depends on. Try again later.',
  429: 'Stripe is limiting the number of requests. Wait a moment and try again.',
};

/** Stripe's error types, as documented. Any other value is not kept. */
const STRIPE_ERROR_TYPES: ReadonlySet<string> = new Set(['api_error', 'card_error', 'idempotency_error', 'invalid_request_error']);

/**
 * Stripe's error codes we pass on: a fixed list written down from Stripe's documentation. Any other code is not
 * kept, so no text Stripe chooses reaches a result.
 */
const STRIPE_ERROR_CODES: ReadonlySet<string> = new Set([
  'amount_too_large',
  'amount_too_small',
  'authentication_required',
  'balance_insufficient',
  'card_declined',
  'charge_already_captured',
  'charge_already_refunded',
  'charge_disputed',
  'charge_exceeds_source_limit',
  'charge_expired_for_capture',
  'charge_not_refundable',
  'customer_max_subscriptions',
  'email_invalid',
  'expired_card',
  'idempotency_key_in_use',
  'incorrect_cvc',
  'insufficient_funds',
  'invoice_no_customer_line_items',
  'invoice_not_editable',
  'invoice_payment_intent_requires_action',
  'livemode_mismatch',
  'parameter_invalid_empty',
  'parameter_invalid_integer',
  'parameter_invalid_string_blank',
  'parameter_invalid_string_empty',
  'parameter_missing',
  'parameter_unknown',
  'parameters_exclusive',
  'payment_intent_unexpected_state',
  'payment_method_unactivated',
  'processing_error',
  'rate_limit',
  'refund_disputed_payment',
  'resource_already_exists',
  'resource_missing',
  'secret_key_required',
  'testmode_charges_only',
]);

/** Stripe's error type, when it is on our fixed list. */
export function knownErrorType(value: unknown): string | undefined {
  return typeof value === 'string' && STRIPE_ERROR_TYPES.has(value) ? value : undefined;
}

/** Stripe's error code, when it is on our fixed list. */
export function knownErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && STRIPE_ERROR_CODES.has(value) ? value : undefined;
}

/**
 * An HTTP error from the upstream API. It keeps the status, the parsed
 * Retry-After, the vendor's request id (only in the form such ids have, see
 * requestIdFrom), and Stripe's error type and code only when they are on our
 * fixed lists. Nothing else from the response body: the message is our own.
 */
export class StripeHttpError extends Error {
  readonly status: number;
  readonly url: string;
  /** Seconds to wait, parsed from Retry-After; undefined when absent or malformed. */
  readonly retryAfter?: string;
  /** The vendor's own id for the request, when a response header gives one in the form of an id. */
  readonly requestId?: string;
  /** Stripe's error type, from our fixed list. */
  readonly errorType?: string;
  /** Stripe's error code, from our fixed list. */
  readonly errorCode?: string;

  constructor(input: {
    status: number;
    url: string;
    retryAfter?: string;
    requestId?: string;
    errorType?: string;
    errorCode?: string;
    /** True for a change (POST, DELETE): the text then says whether it can have been carried out. */
    change?: boolean;
    path?: string;
  }) {
    const errorType = knownErrorType(input.errorType);
    const errorCode = knownErrorCode(input.errorCode);
    super(httpErrorMessage(input.status, input.retryAfter, { errorType, errorCode, change: input.change === true }));
    this.name = 'StripeHttpError';
    this.status = input.status;
    this.url = describeUrl(input.url);
    const retryMs = parseRetryAfterMs(input.retryAfter);
    this.retryAfter = retryMs === undefined ? undefined : String(Math.ceil(retryMs / 1000));
    this.requestId = vendorRequestId(input.requestId);
    this.errorType = errorType;
    this.errorCode = errorCode;
    this.outcomeUnknown = input.change === true && input.status >= 500;
  }

  /** True for a change answered with a 5xx: Stripe may or may not have carried it out (see OUTCOME_UNKNOWN_TEXT). */
  readonly outcomeUnknown: boolean;
}

/**
 * The fixed text of a change whose outcome is not known: it timed out, the connection dropped, Stripe answered with
 * a 5xx, or the answer to it could not be read. The client never repeats such a change; with the same input a tool
 * that moves money sends the same Idempotency-Key, so a repeat is carried out at most once.
 */
export const OUTCOME_UNKNOWN_TEXT =
  'Outcome unknown: the change may or may not have been carried out. Look it up before doing anything else. Repeat it only with exactly the same input, so it cannot be carried out twice; the server never repeats it on its own.';

/** A change that got no usable answer (timeout, dropped connection, unreadable answer): OUTCOME_UNKNOWN_TEXT and our own words on why. */
export class OutcomeUnknownError extends Error {
  readonly outcomeUnknown = true as const;

  constructor(why: string, options?: { cause?: unknown }) {
    super(`${OUTCOME_UNKNOWN_TEXT} (${why})`, options);
    this.name = 'OutcomeUnknownError';
  }
}

/** Whether an error says that a change may or may not have been carried out. */
export function isOutcomeUnknown(error: unknown): boolean {
  return (error instanceof OutcomeUnknownError || error instanceof StripeHttpError) && error.outcomeUnknown === true;
}

/**
 * Response headers that carry the vendor's own id for a request, most specific first. Stripe's is Request-Id.
 */
export const REQUEST_ID_HEADERS: readonly string[] = [
  'request-id',
  'x-request-id',
  'x-correlation-id',
  'correlation-id',
  'x-ms-request-id',
  'x-amzn-requestid',
];

/**
 * A hex id: one run of hex digits, or groups of at least four hex digits joined by single hyphens (a UUID is one),
 * 8 to 64 characters in all. A name, a sentence or an e-mail address never fits.
 */
const REQUEST_ID_FORM = /^[0-9A-Fa-f]{4,}(?:-[0-9A-Fa-f]{4,})*$/;
/** Six digits and four more: the shape of a Danish personal number. An id that holds it is dropped. */
const PERSONAL_NUMBER_SHAPE = /\d{6}-?\d{4}/;
/** Stripe's request id: "req_" and 8 to 40 letters and digits. */
const STRIPE_REQUEST_ID_FORM = /^req_[A-Za-z0-9]{8,40}$/;

/**
 * The vendor's request id, only in the form such ids have (a UUID, a hex id of 8 to 64 characters, or Stripe's
 * "req_" id), or undefined. Anything else, and an id that holds the shape of a personal number, is dropped: the
 * value comes from the vendor and is kept only when it cannot be text.
 */
export function vendorRequestId(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  const form = REQUEST_ID_FORM.test(id) || STRIPE_REQUEST_ID_FORM.test(id);
  return id.length >= 8 && id.length <= 64 && form && !PERSONAL_NUMBER_SHAPE.test(id) ? id : undefined;
}

/** The vendor's request id from the first of REQUEST_ID_HEADERS a response has in the right form, or undefined. */
export function requestIdFrom(headers: Headers, names: readonly string[] = REQUEST_ID_HEADERS): string | undefined {
  for (const name of names) {
    const id = vendorRequestId(headers.get(name));
    if (id !== undefined) return id;
  }
  return undefined;
}

/**
 * Metadata about a failed call, for a host that counts failures: the HTTP status the upstream API answered with
 * and its request id. Never the response body, the vendor's error code or message, or the input.
 */
export interface FailureMetadata {
  /** The HTTP status of the upstream API's answer (100-599). */
  httpStatus: number;
  /** The vendor's own id for the request, as a UUID or hex id only. */
  requestId?: string;
}

/**
 * A redirect the upstream API answered with, refused by the client. The message is our own (method and status,
 * never the Location, which is the vendor's text); the status and request id are kept for failureMetadata.
 */
export class UpstreamRedirectError extends Error {
  readonly status: number;
  /** The vendor's own id for the request, when a response header gives one as a UUID or hex id. */
  readonly requestId?: string;

  constructor(message: string, input: { status: number; requestId?: string }) {
    super(message);
    this.name = 'UpstreamRedirectError';
    this.status = input.status;
    this.requestId = vendorRequestId(input.requestId);
  }
}

/**
 * The failure metadata of an error: an HTTP error from the upstream API, or a redirect it answered with that was
 * refused, gives its status and request id.
 */
export function failureMetadata(error: unknown): FailureMetadata | undefined {
  if (!(error instanceof StripeHttpError) && !(error instanceof UpstreamRedirectError)) return undefined;
  const status = error.status;
  if (!Number.isInteger(status) || status < 100 || status > 599) return undefined;
  const requestId = vendorRequestId(error.requestId);
  return requestId === undefined ? { httpStatus: status } : { httpStatus: status, requestId };
}

/**
 * The whole text of an HTTP error: status, Stripe's type and code from our lists, our hint, for a change whether it
 * can have been carried out, and a parsed Retry-After in seconds. Stripe does nothing on a 4xx; after a 5xx a change
 * may or may not have been carried out.
 */
export function httpErrorMessage(
  status: number,
  retryAfter?: string,
  details: { errorType?: string; errorCode?: string; change?: boolean } = {},
): string {
  const retryMs = parseRetryAfterMs(retryAfter);
  const codes = [knownErrorType(details.errorType), knownErrorCode(details.errorCode)].filter(Boolean).join(': ');
  const unknown = details.change === true && status >= 500;
  return [
    unknown ? OUTCOME_UNKNOWN_TEXT : undefined,
    `Stripe API request failed with HTTP ${status}${codes ? ` (${codes})` : ''}`,
    Object.hasOwn(STATUS_HINTS, status) ? STATUS_HINTS[status] : undefined,
    details.change === true && !unknown ? 'Nothing was changed.' : undefined,
    retryMs === undefined ? undefined : `retry-after=${Math.ceil(retryMs / 1000)}s`,
  ]
    .filter(Boolean)
    .join(' | ');
}

export function formatUnknownError(error: unknown, redactor?: SecretRedactor): string {
  if (error instanceof Error) {
    return redactSecrets(error.message, redactor);
  }
  return redactSecrets(String(error), redactor);
}

/**
 * Redact with an instance's redactor. Without one, only the credential-shaped
 * patterns are applied: no secret values are known outside an instance.
 */
export function redactSecrets(value: string, redactor?: SecretRedactor): string {
  return redactor ? redactor.redact(value) : applyPatterns(value, BASE_PATTERNS);
}

/** Origin and path of a URL, without query string or fragment (which may carry signatures). */
export function describeUrl(url: string | URL): string {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid URL]';
  }
}

/**
 * Copy of a JSON-like value with every string, object keys included, passed
 * through redactSecrets, and every number, boolean or bigint whose string form
 * would be redacted replaced by the string "‹redacted›" (so the copy still
 * serialises to valid JSON). Redact a value with this before it is serialised:
 * a serialised secret is escaped, and the escaped form is easy to miss.
 * Anything nested deeper than MAX_REDACT_DEPTH is replaced, never passed on,
 * so a deep value cannot exhaust the stack when the copy is serialised.
 */
export function redactDeep(value: unknown, redactor?: SecretRedactor, depth = 0): unknown {
  if (depth > MAX_REDACT_DEPTH) {
    return '[nested too deep]';
  }
  if (typeof value === 'string') {
    return redactSecrets(value, redactor);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    const text = String(value);
    if (redactSecrets(text, redactor) !== text) return '‹redacted›';
    return typeof value === 'bigint' ? text : value;
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const json = (value as { toJSON?: unknown }).toJSON;
  if (typeof json === 'function') {
    // A Date and the like: redact what JSON.stringify would write.
    return redactDeep(json.call(value), redactor, depth + 1);
  }
  if (Array.isArray(value)) {
    return value.map(entry => redactDeep(entry, redactor, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      redactSecrets(key, redactor),
      redactDeep(entry, redactor, depth + 1),
    ]),
  );
}

/**
 * Text for a failure kept inside a result that is otherwise returned (one
 * part of a combined read that could not be fetched): the HTTP status, or a
 * fixed text. Never the error's own message.
 */
export function nestedFailureText(error: unknown): string {
  if (error instanceof StripeHttpError) {
    return `Stripe API request failed with HTTP ${error.status}`;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'Stripe API request timed out.';
  }
  return 'Stripe API request failed.';
}

/** Keys whose value is a failure context: anything inside that carries an error or a message is a failure. */
const FAILURE_CONTEXTS = new Set(['failures', 'failure', 'errors', 'error', 'metadata', 'warnings', 'amount']);
/** Fields that make an object in a failure context a failure. */
const FAILURE_FIELDS = ['error', 'errors', 'failures', 'warnings', 'message', 'detail', 'description'];
/** Failure lists: every element in one is a failure, whatever its fields. */
const FAILURE_LISTS = new Set(['failures', 'failure', 'errors', 'error', 'warnings']);

/** One element of a failure list, reduced to a numeric status (when it has one) and our own text. */
function failureEntry(value: unknown): { status?: number; message: string } {
  const status =
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>).status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? { status, message: `Stripe API request failed with HTTP ${status}` }
    : { message: 'Stripe API request failed.' };
}

/** A failure list: every element (an object with any fields, a text, a list) becomes a failureEntry. */
function failureList(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  return Array.isArray(value) ? value.map(failureEntry) : failureEntry(value);
}

/**
 * Copy of a successful body with every failure reported inside it reduced to
 * its HTTP status and our own text.
 *
 * - Every element of a failure list (`failures`, `failure`, `errors`,
 *   `error`, `warnings`), at any depth, becomes `{ status?, message }`: a
 *   numeric status is kept, and every other field, whatever its name, is
 *   dropped. Nothing below a failure list is kept.
 * - Elsewhere a failure is an object with a numeric `status` of 400 or
 *   more, an object with an `error` field, or an object in a failure
 *   context (`metadata`, `amount` and the like, also through wrappers such
 *   as `data` below them) with any of `error`, `errors`, `failures`,
 *   `warnings`, `message`, `detail` or `description`. It becomes
 *   `{ status?, error }` with our own text.
 *
 * A text outside a failure list, an amount among them, is kept.
 * Depth-limited.
 */
export function nestedFailuresAsStatus(value: unknown, depth = 0, context = false): unknown {
  if (depth > 64) {
    return '[nested too deep]';
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(entry => nestedFailuresAsStatus(entry, depth + 1, context));
  }
  const record = value as Record<string, unknown>;
  const status = record.status;
  const failedStatus = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
  const present = (field: string) => Object.hasOwn(record, field) && record[field] !== null && record[field] !== undefined;
  if (failedStatus || present('error') || (context && FAILURE_FIELDS.some(present))) {
    return failedStatus
      ? { status, error: `Stripe API request failed with HTTP ${status}` }
      : { error: 'Stripe API request failed.' };
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [
      key,
      FAILURE_LISTS.has(key)
        ? failureList(entry)
        : // A failure context holds through wrappers such as `data` below it.
          nestedFailuresAsStatus(entry, depth + 1, context || FAILURE_CONTEXTS.has(key)),
    ]),
  );
}

/** IMF-fixdate, the HTTP date format used by Retry-After. */
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Parse a Retry-After header (delay in seconds or an HTTP date) into
 * milliseconds from `now`. Returns undefined when absent, malformed, zero or
 * in the past, so callers fall back to their own backoff.
 */
export function parseRetryAfterMs(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return ms > 0 && Number.isSafeInteger(ms) ? ms : undefined;
  }
  if (!HTTP_DATE.test(trimmed)) {
    return undefined;
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date) || date <= now) {
    return undefined;
  }
  return date - now;
}
