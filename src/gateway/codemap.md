# src/gateway/codemap.md

## Responsibility
Elects a single gateway leader with atomic Redis fenced leases so only the leader connects to Discord and runs schedulers. Followers stay idle until failover.

## Files

| File | Purpose |
|------|---------|
| `leader.ts` | Global/shard leader lease acquire APIs (`acquireGlobalLeaderLease`, `acquireShardLeaderLease`). |
| `fencing.ts` | Atomic owner+token fenced lease manager (acquire/renew/release scripts, heartbeat, lease-loss callback). |

No subdirectories; both modules are top-level files in `src/gateway/`.

## Design
- `fencing.ts`: `FencingTokenManager` uses atomic Lua scripts for acquire, renew/heartbeat, and release. Acquire increments a monotonic fencing counter only on successful lock acquisition and stores `{ podId, token }` in the lock key. Renew/release succeed only when owner+token match. Heartbeat tracks last successful renewal and fail-closes (demotes) when renewal uncertainty exceeds the TTL safety deadline; explicit loss (result 0) demotes immediately.
- `leader.ts`: builds lease managers per global/shard scope and exposes acquire helpers returning a lease handle (`token`, `release`, fencing verification helpers). Lock keys are `apollo:gateway:leader:global` and per-shard keys.
- Patterns: Leader Election (single gateway owner), Fencing Token (monotonic owner+token lease), Fail-Closed Demotion (lease loss triggers cleanup/exit path in caller).

## Flow
1. `RUN_MODE=gateway` startup builds a unique `podId` and reads leader-election config.
2. Pod attempts to acquire a fenced global/shard lease via atomic Redis script.
3. Winner starts heartbeat/lease monitoring, connects discord.js client, and starts schedulers (with lock coordination where required).
4. Losers retry and remain followers without Discord connections or schedulers.
5. On lease loss or shutdown, leader releases/loses lease and the process demotes/cleans up (fail-closed) so a follower can acquire after failover window.

## Integration
- Depends on `ioredis` client from `src/utils/redisCluster.ts`, `src/utils/logger.ts`.
- Consumed by `src/index.ts` and gateway startup. `src/index.ts` wires lease-loss callback to cleanup/demotion.
- Scheduler modules must still wrap recurring work in `withLock` from `src/utils/lock.ts` for idempotent single-execution.
