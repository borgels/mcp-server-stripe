# Adding to this server

The server was made from the MCP server template; the template's setup steps (rename, first release) are done. This page is what to keep in mind when adding a tool or changing one.

## A new tool

1. Add it to the table in `src/tools/stripe.ts` with a strict zod input, the right annotations (`READ_TOOL_ANNOTATIONS`, `APPEND_TOOL_ANNOTATIONS` for something new, `WRITE_TOOL_ANNOTATIONS` for something that changes or ends what exists) and `upstream`: every request the handler may make.
2. A change also gets `change`: its `action`, `record`, `movesMoney` and `logFields`. Mark `movesMoney: true` when Stripe can move money because of the call, also indirectly (a subscription change that invoices at once). `logFields` hold only ids, amounts in minor units, currencies, flags, words from fixed lists and the names of given fields, never names, e-mail addresses or free text.
3. A change goes through the client's fixed list: add its method and path to `ALLOWED_WRITES` in `src/stripe/client.ts`. The test in `test/gateway-tenants.test.ts` fails when a declared write is missing there, and it needs a sample input for the new tool.
4. Never take a field that chooses or changes who gets money, or touches bank details or payment methods. `FORBIDDEN_FIELDS` refuses them in the client as a second line; add a new such field there.
5. A change that moves money or deletes reads the object first and refuses, without sending anything, when it does not fit (`src/stripe/money.ts`). Delete only what has had no effect outside Stripe, with its status read right before.
6. Every POST carries an `Idempotency-Key`; the client never repeats a change. Keep each tool to one write request.
7. Combined reads keep a failed part as `nestedFailureText(error)` (the status or a fixed text), as `get_customer` does with `includeOpenInvoices`.
8. After changing any string in `src/`, run `node scripts/fixed-corpus.mjs` (a test checks it). Avoid texts that hold pieces of Stripe's key prefixes.
9. Update the README tool tables, `CHANGELOG.md`, and, for a release, the version in `package.json`, `server.json` and `src/version.ts`.

## Errors

An error carries the HTTP status, Stripe's error type and code only from the fixed lists in `src/errors.ts`, and our own text; never Stripe's message. Add a code to the list when a tool needs it. For a change, a 4xx means nothing was done, and a 5xx or a lost answer means it may have been; the texts say so.

## Releasing

See "Releasing" in [development.md](development.md): bump the version, update the changelog, merge, push a `vX.Y.Z` tag. The npm name belongs to another project, so nothing is published to npm.
