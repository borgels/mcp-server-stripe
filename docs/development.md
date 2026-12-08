# Development and releasing

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test             # against a fake Stripe; no key or network needed
npm run build
```

To try it against a Stripe sandbox, create a restricted key there and run `STRIPE_API_KEY=<sandbox key> npm run dev`; the key is read from the environment and never written to the repository.

| Path | Contents |
|---|---|
| `src/tools/stripe.ts` | Shared tool table (MCP and gateway), change specs, policy and audit wrapper. |
| `src/stripe/client.ts` | Stripe client: form encoding, Idempotency-Key, the allowed changes and forbidden fields. |
| `src/stripe/money.ts` | Refunds, captures, cancellations, invoice payment, disputes and deletions, each checked right before. |
| `src/stripe/resources.ts` | Lists, paging and simple calls. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. `release.yml` tests and packs the tarball and attaches it to a GitHub release for the tag; `publish.yml` pushes the `vX.Y.Z` image. Publishing to npm and the MCP Registry is off until the package is on npm (under another name, as `mcp-server-stripe` is taken there); the header of `.github/workflows/release.yml` says how to turn it on.

See also [CONTRIBUTING.md](../CONTRIBUTING.md) and [NEW-SERVER.md](NEW-SERVER.md).
