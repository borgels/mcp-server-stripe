import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { StripeHttpError, formatUnknownError, isOutcomeUnknown, redactDeep, redactSecrets, type SecretRedactor } from '../errors.js';
import { STDERR_WITHHELD, withheldAuditRecord } from '../fallbacks.js';
import { leaksSecret } from '../key-admission.js';
import { ConfigError, readEnvString } from '../config-env.js';
import { currentInstancePolicy, currentRedactor } from './policy.js';
import { isStripeId } from './values.js';

export interface AuditEvent {
  /** Shared by all events of one tool call (start/finish/error). */
  requestId: string;
  tool: string;
  /** Caller identity supplied by an embedding host, when available. */
  caller?: string;
  action: 'start' | 'finish' | 'error' | 'policy_denied' | 'rejected';
  target?: Record<string, unknown>;
  status?: string;
  reason?: string;
  error?: unknown;
  durationMs?: number;
}

const MAX_AUDIT_MESSAGE_LENGTH = 200;

/**
 * Error summary for the audit log: the HTTP status, or this server's own
 * message, redacted before it is shortened. Nothing the upstream controls
 * (body, message) is logged: it can quote input or part of the key.
 */
export function auditErrorSummary(
  error: unknown,
  redactor?: SecretRedactor,
): { httpStatus?: number; message: string; outcomeUnknown?: true } {
  // A change that may or may not have been carried out is marked, so the log does not read it as not done.
  const unknown = isOutcomeUnknown(error) ? { outcomeUnknown: true as const } : {};
  if (error instanceof StripeHttpError) {
    return {
      httpStatus: error.status,
      message: `Stripe API request failed with HTTP ${error.status}`,
      ...unknown,
    };
  }
  const message = formatUnknownError(error, redactor);
  return {
    message: message.length > MAX_AUDIT_MESSAGE_LENGTH ? `${message.slice(0, MAX_AUDIT_MESSAGE_LENGTH)}…` : message,
    ...unknown,
  };
}

export function newRequestId(): string {
  return randomUUID();
}

/**
 * Startup check: when STRIPE_AUDIT_LOG is set, its directory must exist and
 * be writable (and the file, if it exists, writable), so a typo fails at
 * startup rather than refusing every write tool call later.
 */
export function assertAuditLogWritable(): void {
  const auditPath = readEnvString('STRIPE_AUDIT_LOG');
  if (!auditPath) {
    return;
  }
  try {
    const existing = statSync(auditPath, { throwIfNoEntry: false });
    accessSync(existing ? auditPath : dirname(auditPath), constants.W_OK);
  } catch {
    throw new ConfigError('STRIPE_AUDIT_LOG is not writable.');
  }
}

/**
 * Append one JSON line to STRIPE_AUDIT_LOG (no-op when unset). Under a
 * host's InstancePolicy the record goes to the policy's `audit` sink instead
 * (no-op without one), and STRIPE_AUDIT_LOG is not read.
 *
 * By default a failing audit sink is reported on stderr and does not change
 * the tool result: after a call has run, surfacing an error would invite a
 * retry and a duplicate write. With `required: true` (used for the event
 * written before a write tool runs) the failure is thrown instead, so no
 * write happens without an audit record. `redactor` is the redactor of the
 * instance that ran the call.
 */
export async function writeAuditEvent(
  event: AuditEvent,
  options: { required?: boolean; redactor?: SecretRedactor } = {},
): Promise<void> {
  const hosted = currentInstancePolicy();
  const sink = hosted?.audit;
  const auditPath = hosted ? undefined : readEnvString('STRIPE_AUDIT_LOG');
  if (!sink && !auditPath) {
    return;
  }
  const redactor = options.redactor ?? currentRedactor();
  const leaks = (value: unknown) => redactor !== undefined && leaksSecret(value, redactor);
  const stderrLine = (line: string) => process.stderr.write(`${leaks(line) ? STDERR_WITHHELD : line}\n`);

  try {
    const record = {
      timestamp: new Date().toISOString(),
      requestId: event.requestId,
      tool: event.tool,
      caller: event.caller,
      action: event.action,
      target: event.target,
      status: event.status,
      durationMs: event.durationMs,
      reason: event.reason,
      ...(event.error === undefined ? {} : errorFields(auditErrorSummary(event.error, redactor))),
    };

    const safe = redactDeep(record, redactor) as Record<string, unknown>;
    if (sink) {
      const copy = JSON.parse(JSON.stringify(safe)) as Record<string, unknown>;
      await sink(leaks(copy) ? withheldAuditRecord() : copy);
    } else if (auditPath) {
      const line = JSON.stringify(safe);
      await appendFile(auditPath, `${leaks(line) ? JSON.stringify(withheldAuditRecord()) : line}\n`, 'utf8');
    }
  } catch (error) {
    if (options.required) {
      const tool = formatUnknownError(event.tool, redactor);
      stderrLine(redactSecrets(`[stripe-mcp] audit log write failed, refusing ${tool}: ${formatUnknownError(error, redactor)}`, redactor));
      throw new Error(`Audit log is not writable on this instance; ${tool} was not run.`);
    }
    stderrLine(redactSecrets(`[stripe-mcp] audit log write failed: ${formatUnknownError(error, redactor)}`, redactor));
  }
}

function errorFields(summary: ReturnType<typeof auditErrorSummary>) {
  return { httpStatus: summary.httpStatus, error: summary.message, outcomeUnknown: summary.outcomeUnknown };
}

/** Fields whose value is one word from a fixed list in the tool's schema: logged in clear. */
const ENUM_FIELDS = new Set([
  'status',
  'reason',
  'collectionMethod',
  'currency',
  'interval',
  'type',
  'cancellationReason',
  'prorationBehavior',
  'emailType',
  'taxExempt',
  'taxBehavior',
]);

/** Objects whose own keys are free text (metadata): only how many keys they have is logged. */
const KEYED_FREE_TEXT = new Set(['metadata']);

/**
 * Build the audit `target` for a tool input: Stripe ids, numbers, flags and
 * words from fixed lists in clear; any other text hashed (a name, an e-mail
 * address, a description); objects by their field names, lists and metadata
 * by their size.
 */
export function auditTarget(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') {
    return undefined;
  }
  const target: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) {
    if (value === undefined) continue;
    if ((/Id$/.test(key) || key === 'startingAfter') && isStripeId(value)) {
      target[key] = value;
    } else if (key === 'idempotencyKey' && typeof value === 'string') {
      target[key] = value;
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      target[key] = value;
    } else if (typeof value === 'string') {
      if (ENUM_FIELDS.has(key) && /^[a-z_]{1,40}$/.test(value)) target[key] = value;
      else if (value !== '') target[`${key}Sha256`] = hashValue(value);
    } else if (Array.isArray(value)) {
      target[`${key}Count`] = value.length;
    } else if (typeof value === 'object') {
      if (KEYED_FREE_TEXT.has(key)) target[`${key}Count`] = Object.keys(value).length;
      else target[`${key}Fields`] = Object.keys(value).sort();
    }
  }
  return target;
}

function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
