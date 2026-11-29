import { encodePathParam } from '../path-params.js';
import type { Query, UpstreamClient, WriteOptions } from './client.js';
import { endOfDay, startOfDay } from './values.js';

/**
 * Calls to the Stripe API. Thin: build the path and parameters from
 * validated input, call the client, return Stripe's object as it came.
 * Every caller-supplied path segment goes through encodePathParam.
 */

/** A page of a Stripe list, as the tools return it. */
export interface Page {
  data: unknown[];
  hasMore: boolean;
  /** Give this as startingAfter for the next page; null on the last page. */
  nextStartingAfter: string | null;
}

interface StripeList {
  data?: unknown;
  has_more?: unknown;
}

export const DEFAULT_LIMIT = 20;

export function path(template: string, ...segments: Array<readonly [string, string]>): string {
  let result = template;
  for (const [name, value] of segments) result = result.replace(`{${name}}`, encodePathParam(value, name));
  return result;
}

/** One page of a list endpoint, with Stripe's own paging (limit, starting_after). */
export async function listPage(
  client: UpstreamClient,
  listPath: string,
  query: Query,
  input: { limit?: number; startingAfter?: string },
): Promise<Page> {
  const list = await client.get<StripeList>(listPath, {
    ...query,
    limit: input.limit ?? DEFAULT_LIMIT,
    starting_after: input.startingAfter,
  });
  return asPage(list);
}

/** A Stripe search page (search endpoints page with `page`, not starting_after). */
export async function searchPage(
  client: UpstreamClient,
  searchPath: string,
  query: string,
  input: { limit?: number; page?: string },
): Promise<{ data: unknown[]; hasMore: boolean; nextPage: string | null }> {
  const result = await client.get<StripeList & { next_page?: unknown }>(searchPath, {
    query,
    limit: input.limit ?? DEFAULT_LIMIT,
    page: input.page,
  });
  return {
    data: Array.isArray(result?.data) ? result.data : [],
    hasMore: result?.has_more === true,
    nextPage: typeof result?.next_page === 'string' ? result.next_page : null,
  };
}

export function asPage(list: StripeList | null | undefined): Page {
  const data = Array.isArray(list?.data) ? list.data : [];
  const last = data.at(-1) as { id?: unknown } | undefined;
  const hasMore = list?.has_more === true;
  return { data, hasMore, nextStartingAfter: hasMore && typeof last?.id === 'string' ? last.id : null };
}

/** `created` filters from dates (YYYY-MM-DD, both days included, UTC). */
export function createdRange(input: { createdFrom?: string; createdTo?: string }, field = 'created'): Query {
  return {
    [`${field}[gte]`]: input.createdFrom ? startOfDay(input.createdFrom) : undefined,
    [`${field}[lt]`]: input.createdTo ? endOfDay(input.createdTo) : undefined,
  };
}

/** A Stripe search query that matches a value exactly: quotes and backslashes are escaped. */
export function searchTerm(field: string, value: string, operator: ':' | '~' = ':'): string {
  return `${field}${operator}"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export async function getObject(client: UpstreamClient, template: string, name: string, id: string, query?: Query) {
  return client.get(path(template, [name, id]), query);
}

export async function postObject(
  client: UpstreamClient,
  template: string,
  segments: Array<readonly [string, string]>,
  body: Record<string, unknown>,
  options: WriteOptions,
) {
  return client.post(path(template, ...segments), body, options);
}

export async function createCustomer(client: UpstreamClient, body: Record<string, unknown>, options: WriteOptions) {
  return client.post('/v1/customers', body, options);
}

/** Leave out the fields that are undefined, so only what the caller gave is sent. */
export function defined(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

export interface AddressInput {
  line1?: string;
  line2?: string;
  postalCode?: string;
  city?: string;
  state?: string;
  country?: string;
}

export function address(input: AddressInput | undefined): Record<string, unknown> | undefined {
  if (!input) return undefined;
  return defined({
    line1: input.line1,
    line2: input.line2,
    postal_code: input.postalCode,
    city: input.city,
    state: input.state,
    country: input.country,
  });
}
