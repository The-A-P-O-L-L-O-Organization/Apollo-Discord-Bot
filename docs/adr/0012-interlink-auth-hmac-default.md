# Interlink Auth Uses HMAC by Default Until Server Verifies JWT

- Status: Accepted
- Date: 2026-12-17

## Context and Problem Statement

The Node interlink client could auto-select JWT for unary RPCs when `INTERLINK_JWT_SECRET` was configured, while the Go interlink server only verifies HMAC headers. This created a silent protocol mismatch and delivery/auth failures.

## Decision Drivers

- Fail closed and avoid silent auth mismatches across a trust boundary.
- Keep Node and Go interlink protocol behavior consistent.
- Preserve a migration path if JWT verification is implemented end-to-end.

## Considered Options

- Keep auto-JWT selection in Node and implement JWT verification in Go now.
- Default Node to HMAC for all interlink RPCs; allow JWT only as an explicit opt-in when server support exists.
- Remove JWT configuration surface entirely.

## Decision Outcome

Chosen option: "Default Node to HMAC for all interlink RPCs; allow JWT only as an explicit opt-in when server support exists", because it is the safest minimal fix without inventing unsupported server-side JWT verification.

### Consequences

- Good, because Node and Go use the same supported auth mechanism by default.
- Good, because operators cannot accidentally trigger an unsupported JWT path by merely setting a secret.
- Bad, because JWT end-to-end auth remains unavailable until implemented in both Node and Go with claim/identity/expiry/nonce verification and tests.
- Bad, because `INTERLINK_JWT_SECRET`/JWT mode remains a future migration surface and must not be treated as supported server auth today.

### Confirmation

- `src/plugins/interlink/connectClient.ts` defaults to HMAC; JWT is selected only when `INTERLINK_AUTH_MODE=jwt` is explicitly set.
- Node tests assert HMAC is used even when a JWT secret is present unless JWT mode is explicitly selected.
- Go interlink server continues to verify HMAC.

## Pros and Cons of the Options

### Keep auto-JWT selection in Node and implement JWT verification in Go now

- Good, because it would provide a modern token-based option.
- Bad, because it requires coordinated trust-boundary protocol work and tests across Node and Go.

### Default Node to HMAC for all interlink RPCs; allow JWT only as an explicit opt-in when server support exists

- Good, because it removes the silent mismatch now.
- Bad, because JWT is not available by default.

### Remove JWT configuration surface entirely

- Good, because it removes ambiguity.
- Bad, because it makes future migration harder.

## More Information

If JWT is added later, update Go server verification, Node client selection, docs, env examples, and tests together and record the change in a new ADR.
