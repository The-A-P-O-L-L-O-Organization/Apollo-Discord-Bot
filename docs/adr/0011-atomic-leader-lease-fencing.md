# 0011: Atomic Leader Lease and Fencing

- Status: Accepted
- Date: 2026-12-15
- Deciders: Apollo maintainers

## Context

The previous gateway leader election used separate Redis operations and a heartbeat refresh pattern that could not prove safe ownership under contention/failover. A stale leader could continue acting after lease loss.

## Decision

- Use atomic Redis Lua scripts for lease acquire, renew/heartbeat, and release (`src/gateway/fencing.ts`).
- Leases are owner+token fenced: acquisition returns a monotonic fencing token only on successful acquire; renew/release require matching owner and token.
- `src/gateway/leader.ts` and `src/index.ts` use the fenced lease for initial and promoted leader paths.
- On lease loss, the process triggers cleanup/demotion and exits the leader role path (fail closed) rather than continuing as an unverified leader.

## Consequences

- Failed contenders do not advance fencing tokens.
- Stale leaders cannot renew/release a lock they no longer own.
- Operational docs must describe fenced lease ownership, not plain SET NX PX heartbeats.
- Real Redis/Testcontainers chaos/integration tests are required for leader failover claims.
