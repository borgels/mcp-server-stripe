// A Stripe key in the current format begins with the account id, and Stripe puts the same account id in the ids
// of prices, payments, charges, refunds and invoices. Redaction must keep those ids whole (they are used in the
// next call), and still redact the whole key and every piece of its secret part. The key here is made up, built
// from parts at run time so no key-shaped literal sits in the source.
import { describe, expect, it } from 'vitest';
import { FRAGMENT_LENGTH, fragmentStart, MIN_SECRET_TAIL, redactDeep, SecretRedactor, STRIPE_ACCOUNT_SPAN } from '../src/errors.js';
import { createStripeGateway } from '../src/gateway.js';
import { BASE } from './helpers.js';

const ACCOUNT = 'Fk3uVb8RzQa2Ws9'; // a made-up account id, after its leading `1` (15 characters, as Stripe's)
const TAIL = 'Hn4Jm7Pq2Xc5Lr8Gd3Kv6Bw9Zt1Ny4Ue7Ic2Ob5Ah8Sf3Dg6Ej9Rk2Tl5Wm8Yp1Qs4Vx7Cz0Mu3Io6';
const KEY = ['rk', 'test', `51${ACCOUNT}${TAIL}`].join('_');
const PREFIX_LENGTH = 'rk_test_'.length;
/** The part of the key whose pieces are redacted. */
const SECRET = KEY.slice(PREFIX_LENGTH + STRIPE_ACCOUNT_SPAN);

// Ids that share the account id (and so many 6-character pieces) with the key, as Stripe issues them.
const IDS = {
  price: `price_1${ACCOUNT}a1b2C3d4`,
  payment: `pi_3${ACCOUNT}e5F6g7H8`,
  charge: `ch_3${ACCOUNT}i9J0k1L2`,
  refund: `re_3${ACCOUNT}m3N4o5P6`,
  invoice: `in_1${ACCOUNT}q7R8s9T0`,
  account: `acct_1${ACCOUNT}`,
};

/** Every FRAGMENT_LENGTH-character piece of the key that is found in `text`. */
function sharedPieces(text: string, from: string): string[] {
  const pieces: string[] = [];
  for (let i = 0; i + FRAGMENT_LENGTH <= from.length; i += 1) {
    const piece = from.slice(i, i + FRAGMENT_LENGTH);
    if (text.includes(piece)) pieces.push(piece);
  }
  return pieces;
}

describe('redaction keeps Stripe ids that share the account id with the key', () => {
  const redactor = new SecretRedactor().addSecret(KEY);

  it('the made-up ids really share pieces with the key', () => {
    for (const id of Object.values(IDS)) {
      expect(sharedPieces(id, KEY).length).toBeGreaterThan(0);
    }
  });

  it('takes pieces only from the secret part after the prefix and the account span', () => {
    expect(fragmentStart(KEY)).toBe(PREFIX_LENGTH + STRIPE_ACCOUNT_SPAN);
    expect(SECRET.length).toBeGreaterThanOrEqual(MIN_SECRET_TAIL);
    // Live and secret keys follow the same rule.
    expect(fragmentStart(KEY.replace('rk_test_', 'sk_live_'))).toBe('sk_live_'.length + STRIPE_ACCOUNT_SPAN);
  });

  it('passes the ids through unchanged, as text and in a structured answer', () => {
    for (const id of Object.values(IDS)) {
      expect(redactor.redact(id)).toBe(id);
      expect(redactor.matches(id)).toBe(false);
    }
    const answer = {
      id: IDS.price,
      object: 'price',
      unit_amount: 12_400,
      data: [{ id: IDS.payment, latest_charge: IDS.charge, refunds: [IDS.refund], invoice: IDS.invoice }],
      [IDS.invoice]: IDS.account,
    };
    expect(redactDeep(answer, redactor)).toEqual(answer);
  });

  it('still redacts the whole key, in any form', () => {
    const quoted = JSON.stringify({ message: `Invalid API Key provided: ${KEY}` });
    expect(redactor.redact(`key ${KEY} end`)).toBe('key ‹redacted› end');
    expect(redactor.redact(encodeURIComponent(KEY))).toBe('‹redacted›');
    expect(redactor.redact(quoted)).not.toContain(SECRET.slice(0, FRAGMENT_LENGTH));
    expect(redactDeep({ echo: KEY, [KEY]: 1, nested: [KEY] }, redactor)).toEqual({
      echo: '‹redacted›',
      '‹redacted›': 1,
      nested: ['‹redacted›'],
    });
  });

  it('still redacts every piece of the secret part, wherever it stands', () => {
    for (let i = 0; i + FRAGMENT_LENGTH <= SECRET.length; i += 1) {
      const piece = SECRET.slice(i, i + FRAGMENT_LENGTH);
      const out = redactor.redact(`before ${piece} after`);
      expect(out).toBe('before ‹redacted› after');
      expect(redactor.matches(`x${piece}x`)).toBe(true);
    }
    // The whole tail, and the key cut short anywhere in its secret part.
    expect(redactor.redact(SECRET)).toBe('‹redacted›');
    expect(redactor.redact(KEY.slice(0, -3))).not.toContain(SECRET.slice(0, -3));
    expect(sharedPieces(redactor.redact(`${IDS.price} ${KEY.slice(0, 60)}`), SECRET)).toEqual([]);
  });

  it('keeps redacting every piece of a key in any other format', () => {
    const other = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU';
    expect(fragmentStart(other)).toBe(0);
    // A Stripe-shaped key with too short a secret part also gives pieces from its whole length.
    const short = ['sk', 'test', `51${ACCOUNT}Ab3Cd`].join('_');
    expect(fragmentStart(short)).toBe(0);
    const otherRedactor = new SecretRedactor().addSecret(other);
    expect(otherRedactor.redact(`x ${other.slice(4, 10)} y`)).toBe('x ‹redacted› y');
  });
});

describe('a gateway with such a key returns ids the next call can use', () => {
  it('gives the price and payment ids back whole, and redacts an answer that holds the key', async () => {
    const upstream = async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (path === `/v1/prices/${IDS.price}`) return json({ id: IDS.price, object: 'price', unit_amount: 12_400, currency: 'dkk' });
      if (path === `/v1/payment_intents/${IDS.payment}`) {
        return json({ id: IDS.payment, object: 'payment_intent', status: 'succeeded', latest_charge: IDS.charge });
      }
      if (path === '/v1/prices/price_echo') return json({ id: 'price_echo', object: 'price', nickname: KEY });
      return new Response(JSON.stringify({ error: { type: 'invalid_request_error' } }), { status: 404 });
    };
    const gw = createStripeGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl: upstream as typeof fetch, maxAttempts: 1 });

    const price = await gw.callTool('get_price', { priceId: IDS.price });
    expect(price.isError).toBeUndefined();
    expect(price.structuredContent).toMatchObject({ id: IDS.price });

    const payment = await gw.callTool('get_payment_intent', { paymentIntentId: IDS.payment });
    expect(payment.isError).toBeUndefined();
    expect(payment.structuredContent).toMatchObject({ id: IDS.payment, latest_charge: IDS.charge });

    const echo = await gw.callTool('get_price', { priceId: 'price_echo' });
    const serialised = JSON.stringify(echo);
    expect(serialised).not.toContain(KEY);
    expect(sharedPieces(serialised, SECRET)).toEqual([]);
  });
});
