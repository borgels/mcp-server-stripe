import type { UpstreamClient, WriteOptions } from './client.js';
import { defined, path } from './resources.js';

/**
 * Changes that move money, and deletions. Each reads the object first and
 * refuses, without sending anything, when the change does not fit what Stripe
 * holds right now. Then it sends exactly one request, with an
 * Idempotency-Key, and never repeats it.
 *
 * Who gets the money is never chosen here: a refund goes back to the payment
 * method of the original payment (Stripe's rule when no other destination is
 * given, and none can be), a capture and an invoice payment go to the
 * account's own balance, and its payouts go to the bank account set up in
 * Stripe, which no tool can change.
 */

interface Charge {
  id?: unknown;
  object?: unknown;
  status?: unknown;
  currency?: unknown;
  amount_captured?: unknown;
  amount_refunded?: unknown;
  refunded?: unknown;
  disputed?: unknown;
  payment_intent?: unknown;
}

interface PaymentIntent {
  id?: unknown;
  status?: unknown;
  currency?: unknown;
  amount_capturable?: unknown;
  latest_charge?: unknown;
}

interface StatusObject {
  id?: unknown;
  status?: unknown;
  invoice?: unknown;
}

export class RefusedError extends Error {
  constructor(message: string) {
    super(`Refused: ${message} Nothing was sent.`);
    this.name = 'RefusedError';
  }
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The id of an expandable field: the string itself, or the `id` of the expanded object. */
function idOf(value: unknown): string | undefined {
  if (typeof value === 'string') return str(value);
  if (value && typeof value === 'object') return str((value as { id?: unknown }).id);
  return undefined;
}

export interface RefundInput {
  paymentIntentId?: string;
  chargeId?: string;
  amount?: number;
  reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
  metadata?: Record<string, string>;
  idempotencyKey?: string;
}

/** Exactly one of paymentIntentId and chargeId. */
export function checkRefundTarget(input: Record<string, unknown>): string | undefined {
  const count = [input.paymentIntentId, input.chargeId].filter(value => value !== undefined).length;
  return count === 1 ? undefined : 'Give exactly one of paymentIntentId and chargeId.';
}

/**
 * Refund all or part of a payment, to the payer. Reads the payment (and its
 * charge) first and refuses when it is not a successful, captured payment,
 * is disputed, or the amount is more than is captured and not yet refunded.
 */
export async function createRefund(client: UpstreamClient, input: RefundInput): Promise<unknown> {
  let charge: Charge;
  if (input.paymentIntentId !== undefined) {
    const intent = await client.get<PaymentIntent>(path('/v1/payment_intents/{paymentIntentId}', ['paymentIntentId', input.paymentIntentId]));
    if (intent?.status !== 'succeeded') {
      throw new RefusedError('only a payment that has succeeded can be refunded; this one has not.');
    }
    const chargeId = idOf(intent.latest_charge);
    if (!chargeId) throw new RefusedError('Stripe gave no charge for this payment, so the refundable amount is unknown.');
    charge = await client.get<Charge>(path('/v1/charges/{chargeId}', ['chargeId', chargeId]));
  } else {
    charge = await client.get<Charge>(path('/v1/charges/{chargeId}', ['chargeId', String(input.chargeId)]));
  }
  if (charge?.status !== 'succeeded') throw new RefusedError('the charge has not succeeded, so there is nothing to refund.');
  if (charge.disputed === true) {
    throw new RefusedError('the payment is disputed; answer or accept the dispute instead of refunding it.');
  }
  const refundable = num(charge.amount_captured) - num(charge.amount_refunded);
  if (refundable <= 0 || charge.refunded === true) throw new RefusedError('the payment is already refunded in full.');
  if (input.amount !== undefined && input.amount > refundable) {
    throw new RefusedError(`the amount is more than can still be refunded (${refundable} in minor units, ${String(charge.currency)}).`);
  }
  const body = defined({
    ...(input.paymentIntentId !== undefined ? { payment_intent: input.paymentIntentId } : { charge: input.chargeId }),
    amount: input.amount,
    reason: input.reason,
    metadata: input.metadata,
  });
  const refund = await client.post('/v1/refunds', body, writeOptions(input));
  return { refund, refundedTo: 'the payment method of the original payment', refundableBefore: refundable, currency: charge.currency };
}

export interface CaptureInput {
  paymentIntentId: string;
  amount?: number;
  idempotencyKey?: string;
}

/**
 * Capture all or part of an authorized payment. Reads it first and refuses
 * when it is not waiting for capture, or the amount is more than is
 * authorized.
 */
export async function capturePaymentIntent(client: UpstreamClient, input: CaptureInput): Promise<unknown> {
  const piPath = path('/v1/payment_intents/{paymentIntentId}', ['paymentIntentId', input.paymentIntentId]);
  const intent = await client.get<PaymentIntent>(piPath);
  if (intent?.status !== 'requires_capture') {
    throw new RefusedError('the payment is not waiting to be captured.');
  }
  const capturable = num(intent.amount_capturable);
  if (input.amount !== undefined && input.amount > capturable) {
    throw new RefusedError(`the amount is more than is authorized (${capturable} in minor units, ${String(intent.currency)}).`);
  }
  return client.post(`${piPath}/capture`, defined({ amount_to_capture: input.amount }), writeOptions(input));
}

const CANCELLABLE = new Set(['requires_payment_method', 'requires_capture', 'requires_confirmation', 'requires_action', 'processing']);

export interface CancelPaymentInput {
  paymentIntentId: string;
  cancellationReason?: 'duplicate' | 'fraudulent' | 'requested_by_customer' | 'abandoned';
  idempotencyKey?: string;
}

/** Cancel a payment that has not succeeded; an authorization is released to the payer. */
export async function cancelPaymentIntent(client: UpstreamClient, input: CancelPaymentInput): Promise<unknown> {
  const piPath = path('/v1/payment_intents/{paymentIntentId}', ['paymentIntentId', input.paymentIntentId]);
  const intent = await client.get<PaymentIntent>(piPath);
  if (!CANCELLABLE.has(String(intent?.status))) {
    throw new RefusedError('only a payment that has not succeeded or been cancelled can be cancelled; refund a succeeded one instead.');
  }
  return client.post(`${piPath}/cancel`, defined({ cancellation_reason: input.cancellationReason }), writeOptions(input));
}

export interface PayInvoiceInput {
  invoiceId: string;
  paidOutOfBand?: boolean;
  idempotencyKey?: string;
}

/**
 * Collect an open invoice now, from the customer's payment method saved in
 * Stripe (the account gets the money), or mark it paid outside Stripe. Which
 * payment method is charged is the one Stripe has on the invoice or customer;
 * the tool cannot pick another.
 */
export async function payInvoice(client: UpstreamClient, input: PayInvoiceInput): Promise<unknown> {
  const invoicePath = path('/v1/invoices/{invoiceId}', ['invoiceId', input.invoiceId]);
  const invoice = await client.get<StatusObject>(invoicePath);
  if (invoice?.status !== 'open') throw new RefusedError('only an open (finalized, unpaid) invoice can be paid.');
  return client.post(`${invoicePath}/pay`, defined({ paid_out_of_band: input.paidOutOfBand }), writeOptions(input));
}

export interface CloseDisputeInput {
  disputeId: string;
  idempotencyKey?: string;
}

/** Accept a dispute (the payer keeps the money). Only while Stripe still waits for an answer. */
export async function closeDispute(client: UpstreamClient, input: CloseDisputeInput): Promise<unknown> {
  const disputePath = path('/v1/disputes/{disputeId}', ['disputeId', input.disputeId]);
  const dispute = await client.get<StatusObject>(disputePath);
  if (dispute?.status !== 'needs_response' && dispute?.status !== 'warning_needs_response') {
    throw new RefusedError('the dispute no longer waits for an answer, so it cannot be accepted.');
  }
  return client.post(`${disputePath}/close`, {}, writeOptions(input));
}

/**
 * Delete a draft invoice. Reads it right before and refuses unless it is a
 * draft: a finalized invoice has been sent or numbered and is voided instead.
 */
export async function deleteDraftInvoice(client: UpstreamClient, input: { invoiceId: string; idempotencyKey?: string }): Promise<unknown> {
  const invoicePath = path('/v1/invoices/{invoiceId}', ['invoiceId', input.invoiceId]);
  const invoice = await client.get<StatusObject>(invoicePath);
  if (invoice?.status !== 'draft') {
    throw new RefusedError('only a draft invoice can be deleted; void a finalized one instead.');
  }
  return client.delete(invoicePath, writeOptions(input));
}

/**
 * Delete an invoice item that is not yet invoiced, or is on a draft invoice.
 * Reads the item, and its invoice, right before.
 */
export async function deleteInvoiceItem(client: UpstreamClient, input: { invoiceItemId: string; idempotencyKey?: string }): Promise<unknown> {
  const itemPath = path('/v1/invoiceitems/{invoiceItemId}', ['invoiceItemId', input.invoiceItemId]);
  const item = await client.get<StatusObject>(itemPath);
  const invoiceId = idOf(item?.invoice);
  if (invoiceId !== undefined) {
    const invoice = await client.get<StatusObject>(path('/v1/invoices/{invoiceId}', ['invoiceId', invoiceId]));
    if (invoice?.status !== 'draft') {
      throw new RefusedError('the item is on an invoice that is no longer a draft; credit it with a credit note instead.');
    }
  }
  return client.delete(itemPath, writeOptions(input));
}

export function writeOptions(input: { idempotencyKey?: string }): WriteOptions {
  return input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey };
}
