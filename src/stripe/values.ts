import { z } from 'zod/v4';

/**
 * Values the tools take, checked before anything is sent.
 *
 * Stripe ids are opaque words of letters, digits and underscores, most with a
 * prefix that names the kind of object (a customer's starts with "cus_"). The
 * prefix is not checked, so an id with another prefix is sent and Stripe
 * answers 404; the characters are, so an id can never leave its path segment.
 */

/** A Stripe id: letters, digits, underscores and dashes, 1 to 255 characters. */
export const STRIPE_ID_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;

/** The largest amount Stripe takes in one charge or refund, in minor units (eight digits). */
export const MAX_AMOUNT_MINOR = 99_999_999;

/** An ISO 4217 currency code as Stripe writes it: three lower-case letters. */
export const CURRENCY_PATTERN = /^[a-z]{3}$/;

/** A date written YYYY-MM-DD. */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Idempotency-Key: Stripe allows up to 255 characters; we take a strict subset. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;

export function idSchema(what: string) {
  return z
    .string()
    .trim()
    .regex(STRIPE_ID_PATTERN, `must be a Stripe id (letters, digits, underscores)`)
    .describe(what);
}

export const amountSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_AMOUNT_MINOR)
  .describe('Amount in minor units (øre, cent): 125.50 DKK is 12550.');

export const currencySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(CURRENCY_PATTERN, 'must be a three-letter ISO 4217 currency code')
  .describe('ISO 4217 currency code, e.g. dkk or eur.');

export const limitSchema = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe('How many to return, 1-100 (default 20). Use startingAfter for the next page.');

export const startingAfterSchema = z
  .string()
  .trim()
  .regex(STRIPE_ID_PATTERN)
  .optional()
  .describe('Return the objects after this id (nextStartingAfter of the previous page).');

export const dateSchema = z.string().trim().refine(isIsoDate, 'must be a date written YYYY-MM-DD');

/** Metadata Stripe keeps on an object: at most 50 keys of 40 characters, values of 500. */
export const metadataSchema = z
  .record(z.string().min(1).max(40), z.string().max(500))
  .refine(value => Object.keys(value).length <= 50, 'at most 50 keys')
  .optional()
  .describe('Key-value pairs kept on the object (an empty value removes the key). Not logged.');

export const idempotencyKeySchema = z
  .string()
  .regex(IDEMPOTENCY_KEY_PATTERN)
  .optional()
  .describe(
    'Optional operation key (8-100 letters, digits, underscores or dashes), sent as Idempotency-Key. When a change may have failed, look it up first; to repeat the same change, send the same key, and Stripe carries it out only once. Without it a new key is made for each call.',
  );

/** The operation key of a tool that moves money: without one, the server derives it from the input. */
export const moneyIdempotencyKeySchema = z
  .string()
  .regex(IDEMPOTENCY_KEY_PATTERN)
  .optional()
  .describe(
    'Optional operation key (8-100 letters, digits, underscores or dashes), sent as Idempotency-Key. Without it the key is derived from the input (the tool, the payment or object, the amount and reference), so the same request sent again within 24 hours is carried out only once. To make a deliberately separate one with the same input, give a different reference.',
  );

/** What a caller writes to tell two deliberately separate money changes with the same input apart. */
export const REFERENCE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

export const referenceSchema = z
  .string()
  .trim()
  .regex(REFERENCE_PATTERN, 'must be 1-64 letters, digits, dots, colons, underscores or dashes')
  .optional()
  .describe(
    'Optional reference of this request (1-64 letters, digits, dots, colons, underscores or dashes), e.g. a case or order number. The same input with the same reference is carried out only once; give a different reference only for a deliberately separate change of the same amount on the same object. Not sent to Stripe.',
  );

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return date.getUTCFullYear() === Number(y) && date.getUTCMonth() === Number(m) - 1 && date.getUTCDate() === Number(d);
}

/** Seconds since 1970 at the start of a date (UTC). */
export function startOfDay(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
}

/** Seconds since 1970 at the start of the day after a date (UTC): the end of the date, exclusive. */
export function endOfDay(date: string): number {
  return startOfDay(date) + 86_400;
}

export function isAmountMinor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_AMOUNT_MINOR;
}

export function isCurrency(value: unknown): value is string {
  return typeof value === 'string' && CURRENCY_PATTERN.test(value);
}

export function isStripeId(value: unknown): value is string {
  return typeof value === 'string' && STRIPE_ID_PATTERN.test(value);
}
