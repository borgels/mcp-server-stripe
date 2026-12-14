/*
 * Two summing reads with a fixed answer form: sales_by_day (succeeded charges per day) and overdue_by_customer (open
 * invoices past their due date, per customer). Pure functions for the sums and the dates, so they can be tested with
 * any "today" and time zone, and two handlers that read Stripe page by page. Only sums, counts, dates, the customer
 * id and the customer name on the invoice leave here: no charge, invoice, line, e-mail, address or card detail.
 */
import { StripeHttpError } from '../errors.js';
import type { Query, UpstreamClient } from './client.js';
import { isIsoDate } from './values.js';

/** The time zone used when the account does not give one (or the key may not read the account). */
export const DEFAULT_TIME_ZONE = 'Europe/Copenhagen';
/** Objects read per page (Stripe's largest page). */
export const SUMMARY_PAGE_SIZE = 100;
/** The most pages read in one call; past it the answer says complete: false. */
export const SUMMARY_PAGES = 20;

export const SALES_MAX_DAYS = 31;
export const SALES_DEFAULT_DAYS = 7;
export const OVERDUE_MAX_LIMIT = 50;
export const OVERDUE_DEFAULT_LIMIT = 10;

/**
 * Currencies whose Stripe amount is in whole units (no minor unit). ISK and UGX are not here: Stripe's API gives them
 * in hundredths, like a two-decimal currency.
 */
const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
/** Currencies whose Stripe amount is in thousandths. */
const THREE_DECIMAL = new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd']);

/**
 * A Stripe amount (an integer in the currency's smallest unit) in whole hundredths of the main unit, rounded once per
 * charge or invoice, so every sum made of them adds up to the same total whichever way it is grouped.
 */
export function toCents(minor: number, currency: string): number {
  const code = currency.toLowerCase();
  if (ZERO_DECIMAL.has(code)) return minor * 100;
  if (THREE_DECIMAL.has(code)) return Math.round(minor / 10);
  return minor;
}

/** Whole hundredths as an amount in the main unit, with at most two decimals. */
export const fromCents = (cents: number): number => (cents === 0 ? 0 : cents / 100);

// ---------------------------------------------------------------------------------------------------------------
// Dates in a time zone

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

/** True for a time zone name the runtime knows (an IANA name such as Europe/Copenhagen). */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false;
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

function wallClock(epochSeconds: number, timeZone: string): { date: string; utcMs: number } {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(new Date(epochSeconds * 1000)).map(p => [p.type, p.value]));
  const [y, m, d, h, min, s] = [parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second].map(Number) as [
    number, number, number, number, number, number,
  ];
  return { date: `${parts.year}-${parts.month}-${parts.day}`, utcMs: Date.UTC(y, m - 1, d, h, min, s) };
}

/** The calendar date (YYYY-MM-DD) of a moment, in a time zone. */
export function localDate(epochSeconds: number, timeZone: string): string {
  return wallClock(epochSeconds, timeZone).date;
}

/**
 * Seconds since 1970 at the first moment of a date in a time zone: local midnight, or the first moment after it where
 * summer time skips midnight (as in some zones). Found by bisection over the 28 hours around UTC midnight of the date,
 * which covers every offset.
 */
export function startOfLocalDay(date: string, timeZone: string): number {
  const utcMidnight = Date.parse(`${date}T00:00:00Z`) / 1000;
  let before = utcMidnight - 15 * 3600; // still the day before everywhere
  let after = utcMidnight + 15 * 3600; // already the date (or later) everywhere
  while (after - before > 1) {
    const mid = Math.floor((before + after) / 2);
    if (localDate(mid, timeZone) < date) before = mid;
    else after = mid;
  }
  return after;
}

/** A date moved a number of days on the calendar. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Whole days from one date to another, counted on the calendar. */
export function daysBetween(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000);
}

// ---------------------------------------------------------------------------------------------------------------
// Reading

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const wholeNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;

const currencyOf = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[a-z]{3}$/i.test(value) ? value.toLowerCase() : undefined;

/** What the account says about itself: its default currency (lower case) and its time zone, as far as known. */
export interface AccountSettings {
  currency: string | null;
  timeZone: string;
}

/**
 * The account's default currency and its dashboard time zone (GET /v1/account). When the key may not read the account
 * (403, or 404 for some keys), neither is known: the time zone is then Europe/Copenhagen and the currency null.
 */
export async function readAccount(client: UpstreamClient): Promise<AccountSettings> {
  let answer: unknown;
  try {
    answer = await client.get('/v1/account');
  } catch (error) {
    if (error instanceof StripeHttpError && (error.status === 403 || error.status === 404)) {
      return { currency: null, timeZone: DEFAULT_TIME_ZONE };
    }
    throw error;
  }
  // An answer that is not an account is an error, never "nothing known": that would move days and drop sums.
  const account = asObject(answer);
  if (typeof account.id !== 'string') throw new Error(NOT_AN_ACCOUNT);
  const timeZone = asObject(asObject(account.settings).dashboard).timezone;
  return {
    currency: currencyOf(account.default_currency) ?? null,
    timeZone: isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE,
  };
}

/** When Stripe's answer to GET /v1/account is not an account: nothing is summed. */
export const NOT_AN_ACCOUNT = 'Stripe gave an answer about the account that is not an account, so nothing was summed. Try again in a moment.';

/** When Stripe's answer to a list request is not a list: nothing is summed. */
export const NOT_A_LIST = 'Stripe gave an answer that is not a list, so nothing was summed. Try again in a moment.';

/** When a row Stripe gave lacks what is needed to count it: nothing is summed. */
export const UNREADABLE_ROW = 'Stripe gave a row that cannot be counted (no amount, currency or date), so nothing was summed.';

/** Stripe's customer id. */
const CUSTOMER_ID = /^cus_[A-Za-z0-9]{1,64}$/;

/** Every object of a list, page by page, up to SUMMARY_PAGES pages; complete is false when more were left. */
export async function readPages(client: UpstreamClient, listPath: string, query: Query): Promise<{ items: unknown[]; complete: boolean }> {
  const items: unknown[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < SUMMARY_PAGES; page += 1) {
    const list = asObject(await client.get(listPath, { ...query, limit: SUMMARY_PAGE_SIZE, starting_after: startingAfter }));
    // An answer that is not a Stripe list is an error, never an empty (and complete) result.
    if (!Array.isArray(list.data) || typeof list.has_more !== 'boolean') throw new Error(NOT_A_LIST);
    const data: unknown[] = list.data;
    // Every row must be an object with an id: a broken row is an error, never a sale or invoice silently skipped.
    if (data.some(row => typeof asObject(row).id !== 'string')) throw new Error(NOT_A_LIST);
    items.push(...data);
    const last = asObject(data.at(-1)).id;
    if (list.has_more !== true) return { items, complete: true };
    if (typeof last !== 'string') return { items, complete: false };
    startingAfter = last;
  }
  return { items, complete: false };
}

// ---------------------------------------------------------------------------------------------------------------
// sales_by_day

export interface SalesByDay {
  currency: string | null;
  asOf: string;
  fromDate: string;
  toDate: string;
  complete: boolean;
  notInCurrency: number;
  totals: { amount: number; count: number };
  byDay: Array<{ date: string; amount: number; count: number }>;
}

/** The checked span of sales_by_day: fromDate/toDate (both counted), or days back to and including today. */
export function salesSpan(
  input: { fromDate?: string; toDate?: string; days?: number },
  today: string,
): { fromDate: string; toDate: string } | { error: string } {
  const { fromDate, toDate, days } = input;
  if (days !== undefined && (fromDate !== undefined || toDate !== undefined)) return { error: 'Give days or fromDate/toDate, not both.' };
  if (fromDate !== undefined && !isIsoDate(fromDate)) return { error: 'fromDate must be a date (YYYY-MM-DD).' };
  if (toDate !== undefined && !isIsoDate(toDate)) return { error: 'toDate must be a date (YYYY-MM-DD).' };
  let from: string;
  let to: string;
  if (fromDate === undefined && toDate === undefined) {
    to = today;
    from = addDays(today, -((days ?? SALES_DEFAULT_DAYS) - 1));
  } else {
    // fromDate alone: through today. toDate alone: the default number of days ending on it.
    to = toDate ?? today;
    from = fromDate ?? addDays(to, -(SALES_DEFAULT_DAYS - 1));
  }
  if (to < from) return { error: 'toDate must not be before fromDate.' };
  if (daysBetween(from, to) + 1 > SALES_MAX_DAYS) return { error: `The span may be at most ${SALES_MAX_DAYS} days.` };
  return { fromDate: from, toDate: to };
}

const nonNegative = (value: unknown): number | undefined => {
  const n = wholeNumber(value);
  return n !== undefined && n >= 0 ? n : undefined;
};

/**
 * The amount a succeeded charge sold for: what was captured (all of it for a full capture), refunds not taken off.
 * undefined for a charge that is not a sale. A sale whose amount cannot be read is an error, never a sale left out
 * or another amount guessed: amount is used only when amount_captured is absent altogether.
 */
function soldAmount(charge: Record<string, unknown>): number | undefined {
  if (charge.status !== 'succeeded' || charge.captured === false) return undefined;
  const amount = charge.amount_captured === undefined || charge.amount_captured === null
    ? nonNegative(charge.amount)
    : nonNegative(charge.amount_captured);
  if (amount === undefined) throw new Error(UNREADABLE_ROW);
  return amount;
}

/**
 * Sums succeeded, captured charges per day in the time zone, in the currency with the most of them (on a tie: the
 * account's default currency, then the first code alphabetically). Charges in other currencies are counted in
 * notInCurrency only. Refunds are not taken off: the amount is the gross sale as Stripe shows it.
 */
export function salesByDay(
  charges: readonly unknown[],
  options: { today: string; fromDate: string; toDate: string; timeZone: string; defaultCurrency: string | null; complete: boolean },
): SalesByDay {
  const sales: Array<{ currency: string; minor: number; date: string }> = [];
  for (const raw of charges) {
    const charge = asObject(raw);
    const minor = soldAmount(charge);
    const currency = currencyOf(charge.currency);
    const created = wholeNumber(charge.created);
    if (minor === undefined) continue;
    // A sale without a currency or a time cannot be counted honestly: an error, never a sale left out.
    if (currency === undefined || created === undefined) throw new Error(UNREADABLE_ROW);
    const date = localDate(created, options.timeZone);
    if (date < options.fromDate || date > options.toDate) continue;
    sales.push({ currency, minor, date });
  }

  const counts = new Map<string, number>();
  for (const sale of sales) counts.set(sale.currency, (counts.get(sale.currency) ?? 0) + 1);
  const ranked = [...counts.entries()].sort(
    (a, b) =>
      b[1] - a[1]
      || Number(b[0] === options.defaultCurrency) - Number(a[0] === options.defaultCurrency)
      || a[0].localeCompare(b[0]),
  );
  const currency = ranked[0]?.[0] ?? options.defaultCurrency;

  const days = new Map<string, { cents: number; count: number }>();
  for (let date = options.fromDate; date <= options.toDate; date = addDays(date, 1)) days.set(date, { cents: 0, count: 0 });
  let notInCurrency = 0;
  let total = 0;
  let count = 0;
  for (const sale of sales) {
    if (sale.currency !== currency) {
      notInCurrency += 1;
      continue;
    }
    const cents = toCents(sale.minor, sale.currency);
    const day = days.get(sale.date)!;
    day.cents += cents;
    day.count += 1;
    total += cents;
    count += 1;
  }

  return {
    currency: currency === null ? null : currency.toUpperCase(),
    asOf: options.today,
    fromDate: options.fromDate,
    toDate: options.toDate,
    complete: options.complete,
    notInCurrency,
    totals: { amount: fromCents(total), count },
    byDay: [...days.entries()].map(([date, day]) => ({ date, amount: fromCents(day.cents), count: day.count })),
  };
}

export async function readSalesByDay(
  client: UpstreamClient,
  input: { fromDate?: string; toDate?: string; days?: number },
  now: number = Date.now(),
): Promise<SalesByDay> {
  const account = await readAccount(client);
  const today = localDate(Math.floor(now / 1000), account.timeZone);
  const span = salesSpan(input, today);
  if ('error' in span) throw new Error(`Refused: ${span.error}`);
  const { items, complete } = await readPages(client, '/v1/charges', {
    'created[gte]': startOfLocalDay(span.fromDate, account.timeZone),
    'created[lt]': startOfLocalDay(addDays(span.toDate, 1), account.timeZone),
  });
  return salesByDay(items, { today, ...span, timeZone: account.timeZone, defaultCurrency: account.currency, complete });
}

// ---------------------------------------------------------------------------------------------------------------
// overdue_by_customer

export interface OverdueCustomerRow {
  customerId: string | null;
  name: string | null;
  overdueRemainder: number;
  invoiceCount: number;
  oldestDueDate: string | null;
  daysOverdue: number | null;
}

export interface OverdueByCustomer {
  currency: string | null;
  asOf: string;
  complete: boolean;
  notInBaseCurrency: number;
  totals: { overdueRemainder: number; invoiceCount: number; customerCount: number };
  byAge: Array<{ fromDays: number; toDays: number | null; overdueRemainder: number; invoiceCount: number }>;
  ageUnknown: { overdueRemainder: number; invoiceCount: number };
  customers: OverdueCustomerRow[];
}

/** The age brackets, in days since the due date: 1-30, 31-60, 61-90 and over 90. */
export const OVERDUE_AGE_BRACKETS: readonly { fromDays: number; toDays: number | null }[] = [
  { fromDays: 1, toDays: 30 },
  { fromDays: 31, toDays: 60 },
  { fromDays: 61, toDays: 90 },
  { fromDays: 91, toDays: null },
];

function ageBracket(days: number): number {
  const i = OVERDUE_AGE_BRACKETS.findIndex(b => b.toDays === null || days <= b.toDays);
  return i === -1 ? OVERDUE_AGE_BRACKETS.length - 1 : i;
}

interface Group {
  customerId: string | null;
  name: string | null;
  nameCreated: number;
  cents: number;
  count: number;
  oldest: string;
}

/**
 * Groups open invoices with something left to pay (amount_remaining > 0) and a due date before today (in the time
 * zone) per customer. Invoices in a currency other than the base currency are counted in notInBaseCurrency and left
 * out of every sum and count; with no base currency known (the key may not read the account), every overdue invoice
 * is counted there and the currency is null.
 * The name is customer_name on the customer's newest overdue invoice.
 */
export function overdueByCustomer(
  invoices: readonly unknown[],
  options: { today: string; timeZone: string; baseCurrency: string | null; complete: boolean; limit: number },
): OverdueByCustomer {
  const overdue: Array<{ invoice: Record<string, unknown>; currency: string; remaining: number; dueDate: string }> = [];
  for (const raw of invoices) {
    const invoice = asObject(raw);
    if (invoice.status !== 'open') continue;
    const remaining = wholeNumber(invoice.amount_remaining);
    const due = wholeNumber(invoice.due_date);
    const currency = currencyOf(invoice.currency);
    // An open invoice without an amount left or a currency cannot be counted honestly: an error, never left out.
    if (remaining === undefined || currency === undefined) throw new Error(UNREADABLE_ROW);
    // No due date (null) is not overdue; a due date that is missing or cannot be read is an error, never left out.
    if (invoice.due_date !== null && due === undefined) throw new Error(UNREADABLE_ROW);
    if (remaining <= 0 || due === undefined) continue;
    const dueDate = localDate(due, options.timeZone);
    if (dueDate >= options.today) continue;
    overdue.push({ invoice, currency, remaining, dueDate });
  }

  // With no base currency known, no invoice is known to be in it: all are counted in notInBaseCurrency, none guessed.
  const base = options.baseCurrency;

  const groups = new Map<string, Group>();
  const ages = OVERDUE_AGE_BRACKETS.map(() => ({ cents: 0, count: 0 }));
  let notInBaseCurrency = 0;
  for (const { invoice, currency, remaining, dueDate } of overdue) {
    if (currency !== base) {
      notInBaseCurrency += 1;
      continue;
    }
    const cents = toCents(remaining, currency);
    const rawCustomer = typeof invoice.customer === 'string' ? invoice.customer : asObject(invoice.customer).id;
    // Only a Stripe customer id leaves here; anything else in the field is not passed on.
    const customerId = typeof rawCustomer === 'string' && CUSTOMER_ID.test(rawCustomer) ? rawCustomer : null;
    const key = customerId ?? '';
    const created = wholeNumber(invoice.created) ?? 0;
    const name = typeof invoice.customer_name === 'string' && invoice.customer_name.trim() ? invoice.customer_name.trim() : null;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { customerId, name, nameCreated: created, cents, count: 1, oldest: dueDate });
    } else {
      group.cents += cents;
      group.count += 1;
      if (dueDate < group.oldest) group.oldest = dueDate;
      // The name on the newest invoice, also when that invoice has none: then the name is not known (null).
      if (created > group.nameCreated) {
        group.name = name;
        group.nameCreated = created;
      }
    }
    const bracket = ages[ageBracket(daysBetween(dueDate, options.today))]!;
    bracket.cents += cents;
    bracket.count += 1;
  }

  const rows: OverdueCustomerRow[] = [...groups.values()].map(group => ({
    customerId: group.customerId,
    name: group.name,
    overdueRemainder: fromCents(group.cents),
    invoiceCount: group.count,
    oldestDueDate: group.oldest,
    daysOverdue: daysBetween(group.oldest, options.today),
  }));
  rows.sort(
    (a, b) =>
      b.overdueRemainder - a.overdueRemainder
      || Number(a.customerId === null) - Number(b.customerId === null)
      || (a.customerId ?? '').localeCompare(b.customerId ?? ''),
  );

  return {
    currency: base === null ? null : base.toUpperCase(),
    asOf: options.today,
    complete: options.complete,
    notInBaseCurrency,
    totals: {
      overdueRemainder: fromCents([...groups.values()].reduce((sum, group) => sum + group.cents, 0)),
      invoiceCount: rows.reduce((sum, row) => sum + row.invoiceCount, 0),
      customerCount: rows.length,
    },
    byAge: OVERDUE_AGE_BRACKETS.map((b, i) => ({ ...b, overdueRemainder: fromCents(ages[i]!.cents), invoiceCount: ages[i]!.count })),
    // Stripe lists only invoices with a due date here, so none is without an age.
    ageUnknown: { overdueRemainder: 0, invoiceCount: 0 },
    customers: rows.slice(0, options.limit),
  };
}

export async function readOverdueByCustomer(
  client: UpstreamClient,
  input: { limit?: number },
  now: number = Date.now(),
): Promise<OverdueByCustomer> {
  const account = await readAccount(client);
  const today = localDate(Math.floor(now / 1000), account.timeZone);
  const { items, complete } = await readPages(client, '/v1/invoices', {
    status: 'open',
    'due_date[lt]': startOfLocalDay(today, account.timeZone),
  });
  return overdueByCustomer(items, {
    today,
    timeZone: account.timeZone,
    baseCurrency: account.currency,
    complete,
    limit: input.limit ?? OVERDUE_DEFAULT_LIMIT,
  });
}
