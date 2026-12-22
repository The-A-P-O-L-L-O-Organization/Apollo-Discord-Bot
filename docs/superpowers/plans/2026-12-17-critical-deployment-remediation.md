# Critical Deployment and Security Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remediate the verified P1/P2 deployment, data-integrity, security, and interlink defects so the documented single-instance and multi-instance topologies behave as implemented and advertised.

**Architecture:** Fix root causes in shared runtime boundaries (queue naming, DB config/path/encryption, safe fetch, schedulers, interlink auth/delivery) rather than patching symptoms in callers. Preserve existing module boundaries (`src/queue/*`, `src/utils/db.ts` + `src/db/*`, `src/utils/safeFetch.ts`, `src/plugins/interlink/*`, `services/interlink/*`) and keep changes fail-closed where security is involved.

**Tech Stack:** TypeScript/ESM (Node 22+), BullMQ/ioredis, Knex + better-sqlite3/PostgreSQL, discord.js v14, Vitest, Docker/Compose, Go (services/interlink), buf/protobuf toolchain.

## Global Constraints

- Use `pnpm` only; do not use npm/yarn/npx.
- Follow AGENTS.md: strict TS, `.js` import suffixes in TS sources, no `console.*` in runtime, no emojis, no code comments unless requested.
- Keep secrets out of logs, tests, commits, and plan text. Use EnvSitter tools for secret inspection/mutation.
- Do not weaken tests or bypass verification flags. `ALLOW_UNVERIFIED_PLUGINS=1` / unsafe sandbox overrides are local-dev only.
- For security-relevant changes add regression tests (auth/validation/SSRF/path/limits/idempotency as applicable).
- Run targeted checks during work; before completion run the required gates for touched areas (see Task 11).

## Review Focus

1. Queue producer/consumer/worker entrypoint agree on names and startup path in real gateway+worker mode.
2. SQLite data is written inside the persisted volume and receives the same field-level encryption guarantees as Postgres.
3. `DATABASE_URL` and documented DB env vars produce a working Postgres connection in Compose.
4. `safeFetch` blocks redirect-to-private, DNS rebinding/pin mismatch, and slow/oversized bodies end-to-end.
5. Interlink auth protocol is consistent across Node/Go; multi-replica delivery is not silently dropped.
6. Scheduler claim/delivery is crash-safe and idempotent (no lost or duplicated user-visible actions).

---

### Task 1: Make queue naming and worker startup coherent

**Files:**
- Modify: `src/queue/queue.ts`
- Modify: `src/queue/jobs/processCommand.ts`
- Modify: `src/queue/jobs/nsfwAnalyze.ts`
- Modify: `src/worker.ts`
- Modify: `src/index.ts` (only if queue registration/startup wiring needs alignment)
- Modify: `docker-compose.yml`
- Test: `tests/queue/queue.test.ts`
- Test: `tests/queue/commandJob.test.ts`
- Test: `tests/worker/worker.test.ts` (or nearest existing worker queue tests)
- Create/Modify: integration-style queue test under `tests/queue/` or `tests/integration/` as fits existing patterns

**Interfaces / behavior:**
- One canonical queue-name contract shared by producers and worker. Default command queue must be the same name the worker consumes.
- NSFW analysis queue must either have a real consumer or be explicitly disabled with no silent enqueue/accept path.
- Compose worker must start the actual worker runtime.

- [ ] **Step 1: Write failing tests for name parity**
  - Add a test that enqueues a command via `enqueueCommand()`/`createQueue()` and asserts the BullMQ queue name equals the worker-consumed name (`config.queue.prefix` contract, including shard prefix behavior where applicable).
  - Add a test that NSFW analyze enqueue targets a queue that has a registered consumer/startup path (or asserts explicit unsupported error when disabled).

- [ ] **Step 2: Run focused tests to confirm failure**
  - Run: `pnpm vitest run tests/queue/queue.test.ts tests/queue/commandJob.test.ts tests/worker/worker.test.ts`
  - Expected: FAIL on queue-name mismatch / missing NSFW consumer assertions.

- [ ] **Step 3: Implement minimal fix**
  - Decide and codify one rule: either `createQueue` takes a logical queue suffix and always prefixes once, or producers pass logical names and worker consumes the same resolved name. Apply consistently to command and NSFW queues.
  - Update `worker.ts` to consume every supported queue (or run dedicated workers) matching producers; keep handler registration.
  - Update `docker-compose.yml` worker service command to `node dist/index.js` with `RUN_MODE=worker` (or add a real executable worker entrypoint that calls `startWorker()` and handles signals; prefer the existing index entrypoint unless there is a strong reason not to).

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/queue/queue.test.ts tests/queue/commandJob.test.ts tests/worker/worker.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Add/adjust deployment verification note**
  - Update `README.md`/`INSTALLATION.md` only if operator-facing queue/worker commands changed (Task 10).

---

### Task 2: Fix SQLite persistence path and volume alignment

**Files:**
- Modify: `src/utils/db.ts`
- Modify: `Dockerfile.prod`
- Modify: `docker-compose.yml`
- Test: `tests/utils/db.test.ts` (or nearest db util tests)
- Test: add/adjust a path-resolution unit test if pattern exists; otherwise add focused test near db tests

**Interfaces / behavior:**
- Default SQLite file location resolves to a stable persisted path in both `tsx` dev and compiled `dist` runtime.
- Compose/Docker volume mount matches the actual DB path used by the application.
- No change to Postgres mode.

- [ ] **Step 1: Write failing test for compiled-runtime path contract**
  - Add a test that asserts the selected SQLite filename is under the intended data directory contract (single source of truth), not a `dist`-relative accidental path.

- [ ] **Step 2: Run focused test to confirm failure**
  - Run: `pnpm vitest run tests/utils/db.test.ts`
  - Expected: FAIL on path expectation.

- [ ] **Step 3: Implement minimal fix**
  - Centralize SQLite data-dir resolution (e.g. env/config-aware absolute data dir defaulting to `/app/data` in container or repo-root `data/` locally) and use it in `src/utils/db.ts` (and align any Knex/sqlite path if needed).
  - Update `Dockerfile.prod` and `docker-compose.yml` to create/mount the same directory. Prefer one canonical path (`/app/data` or existing `/app/src/data`) and make code+image+compose agree.

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/utils/db.test.ts`
  - Expected: PASS.

---

### Task 3: Apply field-level encryption to SQLite data-access path

**Files:**
- Modify: `src/utils/db.ts`
- Modify (if needed): `src/utils/encryption.ts` (no behavior change unless required)
- Modify (if needed): `src/db/adapter.ts` (only to share constants/helpers, avoid duplication)
- Test: `tests/utils/db.test.ts`
- Test: `tests/utils/encryption.test.ts`
- Test: adapter/db parity tests under `tests/db/` as applicable

**Interfaces / behavior:**
- Sensitive fields (`SENSITIVE_GUILD_FIELDS` / `SENSITIVE_USER_FIELDS` parity) are encrypted before SQLite writes and decrypted after reads, matching Postgres adapter behavior.
- Existing plaintext legacy rows remain readable (decrypt failure fallback behavior preserved where safe).
- No double-encryption of already encrypted values.

- [ ] **Step 1: Write failing parity tests**
  - Add tests proving SQLite `setGuildData/getGuildData` and `setUserData/getUserData` encrypt/decrypt sensitive keys the same as adapter behavior.
  - Add a legacy-plaintext read test to ensure backward-compatible reads.

- [ ] **Step 2: Run focused tests to confirm failure**
  - Run: `pnpm vitest run tests/utils/db.test.ts tests/utils/encryption.test.ts tests/db/adapter.test.ts`
  - Expected: FAIL because SQLite path stores plaintext.

- [ ] **Step 3: Implement minimal fix**
  - Reuse/shared sensitive-field lists (or keep identical lists in one place) and apply `encryptFields`/`decryptFields` in SQLite get/set/update/getAll paths, including global store.
  - Preserve schema validation and transaction semantics (`updateGuildData`/`updateUserData`).

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/utils/db.test.ts tests/utils/encryption.test.ts tests/db/adapter.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Add migration/re-encryption note if needed**
  - If existing plaintext rows are left as-is until next write, document operator impact in README/INSTALLATION/SECURITY notes as appropriate (Task 10). Do not silently claim existing rows were rewritten.

---

### Task 4: Support documented PostgreSQL configuration (`DATABASE_URL`) and fix Compose wiring

**Files:**
- Modify: `src/config/config.ts`
- Modify: `src/db/knex.ts`
- Modify: `src/utils/startupChecks.ts` (only if pool validation needs URL-aware handling)
- Modify: `docker-compose.yml`
- Modify: `.env.example`
- Modify: `INSTALLATION.md`
- Test: `tests/utils/startupChecks.test.ts`
- Test: config/knex-focused tests (add under `tests/utils/` or `tests/db/` following existing patterns)

**Interfaces / behavior:**
- When `DB_TYPE=postgres`, app accepts `DATABASE_URL` (documented) and/or discrete `DB_*` vars with a clearly defined precedence.
- Compose multi-instance gateway/worker can connect to `postgres` service using documented env.
- Pool-max validation works with the chosen connection configuration.

- [ ] **Step 1: Write failing tests**
  - Config test: `DATABASE_URL` is read into postgres connection config.
  - Knex/startup test: Postgres connection uses URL when provided.
  - Compose/docs expectation encoded in a small config-shape test where practical.

- [ ] **Step 2: Run focused tests to confirm failure**
  - Run: `pnpm vitest run tests/utils/startupChecks.test.ts` (+ new config/knex test file)
  - Expected: FAIL because `DATABASE_URL` is ignored.

- [ ] **Step 3: Implement minimal fix**
  - Add `DATABASE_URL` support in config and Knex connection builder. Keep backward compatibility for existing `DB_*` settings.
  - Update `docker-compose.yml` gateway/worker to pass the actual connection settings (`DATABASE_URL` or DB_HOST/DB_USER/DB_PASSWORD/DB_NAME/DB_PORT) matching the postgres service.
  - Ensure `.env.example` and `INSTALLATION.md` match real behavior.

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/utils/startupChecks.test.ts` (+ new tests)
  - Expected: PASS.

---

### Task 5: Harden `safeFetch` against SSRF/rebinding/resource exhaustion

**Files:**
- Modify: `src/utils/safeFetch.ts`
- Modify (if needed): `src/utils/integrationClients.ts` (only for option wiring/error handling)
- Test: `tests/utils/safeFetch.test.ts`
- Test: `tests/utils/integrationClients.test.ts` (regression coverage for RSS path)

**Interfaces / behavior:**
- Validate every redirect target (scheme + DNS/public-IP check) or disable automatic redirects and handle manually with bounded hops.
- Prevent DNS rebinding by pinning the validated resolved address for the actual connection (implementation approach must be compatible with Node fetch/undici constraints; document chosen method in code-adjacent tests/docs, not comments).
- Enforce end-to-end timeout and streaming/max-byte cap while reading body.

- [ ] **Step 1: Write failing security regression tests**
  - Redirect from HTTPS public URL to private/internal URL is rejected.
  - Rebinding case: lookup returns safe then unsafe (or connect target differs) is rejected/pinned safely.
  - Oversized chunked/streamed body is rejected without full unbounded buffering.
  - Slow body exceeding deadline is aborted.

- [ ] **Step 2: Run focused tests to confirm failure**
  - Run: `pnpm vitest run tests/utils/safeFetch.test.ts tests/utils/integrationClients.test.ts`
  - Expected: FAIL on new cases.

- [ ] **Step 3: Implement minimal fix**
  - Use manual redirect handling (`redirect: 'manual'` or equivalent) with max redirect count and revalidation per hop.
  - Pin DNS/connection target safely (e.g. custom dispatcher/lookup strategy supported by runtime) and keep HTTPS-only.
  - Apply total deadline (AbortSignal/timeout) across headers+body and stream-read with byte limit.

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/utils/safeFetch.test.ts tests/utils/integrationClients.test.ts`
  - Expected: PASS.

---

### Task 6: Fix Interlink cross-replica delivery and lifecycle race (Go service)

**Files:**
- Modify: `services/interlink/internal/server/server.go`
- Modify/Add: registry/redis delivery support under `services/interlink/internal/registry/` or new internal package (follow existing Go layout)
- Modify: `services/interlink/cmd/interlink-server/main.go` (wiring)
- Modify: `docker-compose.yml` only if env/wiring needed
- Test: Go tests under `services/interlink/internal/server/` and/or registry package
- Test/Doc: integration note in plan/README as needed

**Interfaces / behavior:**
- A message accepted by any replica can be delivered to a bot connected to another replica (Redis pub/sub or durable broker pattern; choose simplest correct option for at-most-once semantics already documented).
- `Send` response semantics are explicit/accurate (accepted for delivery attempt vs delivered to live stream) and consistent with docs.
- `sendToBot` must not send to a closed channel (race fixed).

- [ ] **Step 1: Write failing Go tests**
  - Two server instances (or simulated registry/pubsub) where target stream is attached to instance A and send arrives at instance B -> message delivered.
  - Regression test for detach/close race around `sendToBot` (no panic/race under `-race` where feasible).

- [ ] **Step 2: Run focused Go tests to confirm failure**
  - Run: `(cd services/interlink && go test ./internal/server/... ./internal/registry/... )`
  - Expected: FAIL for cross-replica delivery; race test demonstrates unsafe behavior.

- [ ] **Step 3: Implement minimal fix**
  - Add cross-replica forwarding (Redis Pub/Sub channel keyed by target bot / broadcast) and subscribe on each server instance; keep local fast path.
  - Make acceptance semantics truthful (e.g. accepted=queued/published for delivery, not guaranteed live receipt) and update docs if wording changes.
  - Fix send/close race by synchronizing send with lifecycle (send while holding lock/non-closing guard, or snapshot-safe channel ownership pattern).

- [ ] **Step 4: Re-run Go tests**
  - Run: `(cd services/interlink && go test ./... )`
  - Expected: PASS.

---

### Task 7: Make Interlink JWT/HMAC protocol consistent

**Files:**
- Modify: `src/plugins/interlink/connectClient.ts`
- Modify: `src/plugins/interlink/auth.ts` (only if token/claims need alignment)
- Modify: `src/plugins/interlink/plugin.ts` (only if config/behavior messaging changes)
- Modify: `services/interlink/internal/auth/auth.go` (if implementing JWT verification server-side) and/or server wiring
- Modify: `src/config/config.ts` / `.env.example` / docs for selected contract
- Test: `tests/plugins/interlink/connectClient.test.ts` (or nearest)
- Test: `tests/plugins/interlink/plugin.test.ts`
- Test: Go auth tests `services/interlink/internal/auth/auth_test.go`

**Interfaces / behavior:**
- Node and Go support the same configured auth mode(s). No config silently switches to an unsupported protocol.
- Recommended safe path: keep HMAC as default/required for current Go implementation; only enable JWT when both sides verify same claims/identity, with tests. Do not auto-switch unary to JWT solely because a JWT secret exists unless server supports it.

- [ ] **Step 1: Write failing tests**
  - Node client with JWT secret configured does not send unsupported Bearer auth to HMAC-only server path (or, if JWT implemented end-to-end, both sides accept JWT and reject bad claims).
  - Go rejects invalid JWT/missing claims when JWT mode enabled (if implementing JWT). 

- [ ] **Step 2: Run focused tests to confirm failure**
  - Run: `pnpm vitest run tests/plugins/interlink/connectClient.test.ts tests/plugins/interlink/plugin.test.ts`
  - Run: `(cd services/interlink && go test ./internal/auth/... ./internal/server/...)`
  - Expected: FAIL for current mismatch.

- [ ] **Step 3: Implement minimal fix**
  - Prefer minimal safe fix: gate JWT usage behind explicit mutual support flag/protocol negotiation, default to HMAC for all methods (including subscribe/connect already HMAC) until Go JWT verification exists.
  - If product decision is JWT support now, implement Go JWT verification with bot identity binding, issuer/audience/expiry/nonce/timestamp rules, and update Node to use it consistently for unary+stream handshakes.

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/plugins/interlink/connectClient.test.ts tests/plugins/interlink/plugin.test.ts`
  - Run: `(cd services/interlink && go test ./internal/auth/... )`
  - Expected: PASS.

---

### Task 8: Fix encryption-key rotation startup validation

**Files:**
- Modify: `src/utils/startupChecks.ts`
- Modify (if needed): `src/config/config.ts` (normalization only; avoid behavior drift)
- Test: `tests/utils/startupChecks.test.ts`
- Test: `tests/utils/encryption.test.ts` (rotation coverage already present; keep)

**Interfaces / behavior:**
- Startup accepts documented comma-separated key rotation format.
- Each key is validated independently as base64-decoded 32-byte key.
- Empty segments/whitespace are rejected clearly.

- [ ] **Step 1: Write failing startup test**
  - `assertEncryptionKey('current,legacy')` style case using two valid base64 32-byte keys passes.
  - Invalid segment length/invalid base64 fails with clear error.

- [ ] **Step 2: Run focused test to confirm failure**
  - Run: `pnpm vitest run tests/utils/startupChecks.test.ts tests/utils/encryption.test.ts`
  - Expected: FAIL on multi-key format.

- [ ] **Step 3: Implement minimal fix**
  - Split on comma, trim, reject empty list/segments, validate each decoded length == 32.

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/utils/startupChecks.test.ts tests/utils/encryption.test.ts`
  - Expected: PASS.

---

### Task 9: Make production sandbox support explicit and real

**Files:**
- Modify: `Dockerfile.prod` (if supporting third-party plugins in official image)
- Modify: `src/core/worker/sandboxBackend.ts` / `sandboxLauncher.ts` / worker host only as needed
- Modify: `README.md`, `INSTALLATION.md`, `SECURITY.md` (capability/support statement)
- Test: `tests/core/worker/sandboxBackend.test.ts` / worker host tests
- Test: container-level smoke check in CI/release workflow only if repo already has pattern

**Interfaces / behavior:**
- Either: official production image includes `bwrap` + compiled `sandbox-helper` and passes backend probe; OR docs/config explicitly mark third-party plugins unsupported in that image.
- No silent insecure fallback in production.

- [ ] **Step 1: Write failing test / smoke assertion**
  - Unit test for backend resolution expectations (image/runtime assumption documented). If adding image support, add a build-stage check/script that `bwrap` and helper exist.

- [ ] **Step 2: Run focused tests to confirm failure/gap**
  - Run: `pnpm vitest run tests/core/worker/sandboxBackend.test.ts tests/core/workerHost.test.ts`
  - Expected: PASS/FAIL depending on existing coverage; use result to drive missing assertion.

- [ ] **Step 3: Implement minimal fix**
  - If supporting plugins: install bubblewrap runtime deps, build/copy sandbox-helper into image, ensure executable permissions/path match launcher.
  - If not supporting: make startup/plugin-manager error/docs explicit and consistent.

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/core/worker/sandboxBackend.test.ts tests/core/workerHost.test.ts`
  - Expected: PASS.

---

### Task 10: Make reminder/poll schedulers atomic and crash-safe

**Files:**
- Modify: `src/utils/reminderScheduler.ts`
- Modify: `src/utils/pollScheduler.ts`
- Modify (if needed): `src/utils/db.ts` / `src/db/adapter.ts` (only for reusable atomic claim helpers)
- Test: `tests/utils/reminderScheduler.test.ts`
- Test: `tests/utils/pollScheduler.test.ts`

**Interfaces / behavior:**
- Due reminders/polls are claimed atomically (not lost on crash; no duplicate user-visible delivery on retry where practical).
- add/cancel/removal operations are atomic (no lost updates under concurrency).
- Requeue path is idempotent and bounded.

- [ ] **Step 1: Write failing tests**
  - Concurrent add/cancel does not lose entries.
  - Crash/failure window simulation: item removed before delivery is not permanently lost (claim+ack model) or is safely retryable.
  - Duplicate delivery guard (stable reminder/poll delivery key) prevents double-send on retry where feasible.

- [ ] **Step 2: Run focused tests to confirm failure**
  - Run: `pnpm vitest run tests/utils/reminderScheduler.test.ts tests/utils/pollScheduler.test.ts`
  - Expected: FAIL on new atomicity/crash-safety assertions.

- [ ] **Step 3: Implement minimal fix**
  - Use DB atomic update helpers (`updateGuildData`/`updateUserData`/equivalent store transaction path) for add/cancel/claim/ack.
  - Move to claim-then-deliver-then-ack (or equivalent): mark in-flight/claimed with timestamp/idempotency token before external side effect; clear/mark sent only after success; recover stale claims.
  - Keep lock-based scheduler coordination.

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/utils/reminderScheduler.test.ts tests/utils/pollScheduler.test.ts`
  - Expected: PASS.

---

### Task 11: Fix integrations CLI socket handlers (or make unsupported explicit)

**Files:**
- Modify: `src/plugins/integrations/plugin.ts`
- Modify (if needed): `src/plugins/integrations/cli/index.ts`
- Modify (if needed): shared integration persistence helper extracted from command code
- Test: `tests/plugins/integrations/plugin.test.ts` (or nearest)
- Test: CLI/plugin integration tests as present

**Interfaces / behavior:**
- `integrations.add/remove` socket handlers perform real validated state changes (same rules as slash command) or return explicit unsupported error. No false-success response.

- [ ] **Step 1: Write failing test**
  - Socket add persists subscription; socket remove deletes it; invalid input returns error.

- [ ] **Step 2: Run focused test to confirm failure**
  - Run: `pnpm vitest run tests/plugins/integrations` (or specific files)
  - Expected: FAIL because handlers return success without mutation.

- [ ] **Step 3: Implement minimal fix**
  - Reuse command validation/persistence logic via shared helper.
  - Enforce guild/channel/target validation and permission/ownership constraints appropriate to socket surface.

- [ ] **Step 4: Re-run focused tests**
  - Run: `pnpm vitest run tests/plugins/integrations`
  - Expected: PASS.

---

### Task 12: Documentation, codemaps, and verification

**Files:**
- Modify: `README.md`
- Modify: `INSTALLATION.md`
- Modify: `SECURITY.md` (SSRF/encryption-at-rest/interlink auth/trust-boundary notes as applicable)
- Modify: `codemap.md` and relevant folder `codemap.md` files for touched areas (`src/queue`, `src/db`, `src/utils`, `src/plugins/interlink`, `services/interlink`, `tests` as needed)
- Modify: `docs/adr/` or add ADR if a trust-boundary/protocol/architecture decision is made (JWT mode, interlink delivery semantics, sandbox support decision) per `docs/adr/CONTRIBUTING.md`

**Verification (run before completion; quote outputs):**

- [ ] **Step 1: Lint/typecheck**
  - Run: `pnpm lint`
  - Run: `pnpm typecheck`

- [ ] **Step 2: Targeted tests for touched areas**
  - Run: `pnpm vitest run tests/queue tests/worker tests/utils/db.test.ts tests/utils/encryption.test.ts tests/utils/startupChecks.test.ts tests/utils/safeFetch.test.ts tests/utils/integrationClients.test.ts tests/utils/reminderScheduler.test.ts tests/utils/pollScheduler.test.ts tests/plugins/integrations tests/plugins/interlink`
  - Adjust exact paths to actual files touched.

- [ ] **Step 3: Go interlink verification (if Tasks 6/7 touched Go)**
  - Run: `(cd services/interlink && go test ./...)`
  - Run: `(cd services/interlink && go vet ./...)` (and lint if configured)

- [ ] **Step 4: Docker/compose validation (if Tasks 1/2/4/9 touched deployment)**
  - Run: `docker compose config` (and image build smoke as appropriate)
  - Run: a multi-instance smoke (gateway+worker+postgres+redis) proving: worker starts, consumes command job from gateway, and SQLite/prod volume path is correct for single-instance image.

- [ ] **Step 5: Regenerate/validate artifacts when required**
  - Run: `pnpm manifest` if plugin source/verification data changed (commit separately).
  - Run: `pnpm proto:lint` and `pnpm proto:breaking` if protobuf changed.

## Execution Notes

- Land as focused commits by concern (queue/worker, db/config, safeFetch, interlink, schedulers, docs/manifest) to keep reviewable history.
- Do not claim multi-instance support fixed until Task 1 + Task 4 + Task 7/6 integration paths are validated together.
- For interlink delivery semantics, update README/INSTALLATION/SECURITY to match the actual at-most-once/accepted-for-delivery behavior after the fix.