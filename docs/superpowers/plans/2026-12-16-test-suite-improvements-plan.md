# Test Suite Improvement Plan (Vitest / Test Hygiene)

> **For agentic workers:** REQUIRED: Follow `AGENTS.md` before editing. Keep changes behavior-preserving unless a test is proving a real bug. Do not weaken tests, do not lower coverage thresholds, and do not claim checks passed without running them.

**Goal:** Improve Apollo's Vitest suite reliability, clarity, and feedback speed by standardizing mock lifecycle cleanup, fixing misleading DB reset behavior, making deterministic timing explicit, tightening config/style consistency, and ratcheting coverage safely.

**Architecture:** Keep the existing Vitest + forked-process + isolated in-memory SQLite test model. Prefer config-level lifecycle controls over per-test boilerplate. Preserve serial execution as the safe baseline until parallelism is measured and proven safe for shared-resource tests (real Redis/process/chaos lanes remain gated).

**Tech Stack:** Vitest 5.1.x (repo), TypeScript ESM, pnpm, Knex + better-sqlite3 (`:memory:` in tests), ioredis/BullMQ mocks and gated real-service integration tests, oxlint, `tsc --noEmit`.

**Context / evidence (2026-12-16):**
- `vitest.config.ts`: `pool: 'forks'`, `maxWorkers: 1`, `fileParallelism: false`, `isolate: true`, `globals: true`, `include: ['tests/**/*.test.{js,ts}']`, global thresholds 10%.
- `tests/setup.ts`: manual `vi.spyOn(console, ...)` in `beforeEach`; manual `vi.restoreAllMocks()` + `vi.clearAllMocks()` in `afterEach`; global `beforeAll` runs `resetTestDb()` + `runMigrations()` + i18n init; uses global lifecycle hooks but imports `vi` from `vitest`.
- `src/db/knex.ts`: test mode uses in-memory SQLite (`:memory:`); `resetTestDb()` closes DB and deletes `src/data/apollo.db` on disk (dead/misleading for the in-memory path).
- Many tests duplicate mock cleanup (`vi.clearAllMocks()` / `vi.resetAllMocks()`), e.g. `tests/utils/redis.test.ts`, `tests/events/messageUpdate.test.ts`, `tests/utils/integrationPoller.test.ts`.
- Some unit tests use real sleeps/timers (e.g. `tests/core/EventBus.test.ts` async API test uses `setTimeout(5ms)`); real-time waits in gated chaos/integration tests are expected.
- Context7 (Vitest `/vitest-dev/vitest`, v4 docs) confirms config options: `restoreMocks`, `clearMocks`, `mockReset`, `unstubEnvs`, `unstubGlobals`; notes concurrency caveat (not applicable under current serial config). Fake-timer guidance confirms `vi.useFakeTimers()` / timer advancement for deterministic time-based tests.

## Non-goals / constraints

- No wholesale migration to MeoCord/probe.ts/discord-digital-twin (separate decision). Existing `tests/mocks/discord.ts` remains.
- No weakening of assertions, no threshold reductions, no deleting flaky tests to "fix" CI.
- Do not enable parallelism broadly without measurement and a rollback path.
- Keep real Redis/process/chaos tests gated (`CHAOS_TESTS`, bwrap availability) and real-time where the behavior under test is real timing/process behavior.
- Do not touch `src/data/` runtime artifacts; test DB stays isolated.

## Verification gates (per AGENTS)

- TypeScript/test source changes: `pnpm lint`, `pnpm typecheck`, relevant `pnpm vitest run <path>` files.
- Run the smallest set needed to establish correctness, then quote output before claiming success.
- Do not run the full suite after every edit; batch checks after a coherent change.

## Phase 0 — Baseline and measurement

**Covers:** Item 3 prework, Item 6 prework

**Goal:** Establish current timing/coverage baselines before behavior-changing test config edits.

**Tasks:**
- [ ] Record baseline full-suite runtime and slowest files: `pnpm test -- --reporter=verbose` (or equivalent Vitest reporter) in a clean worktree state.
- [ ] Record baseline coverage summary: `pnpm coverage`.
- [ ] Identify tests that depend on real timers/processes/network/Redis/filesystem sockets (chaos/integration/worker sandbox) and classify as "must remain serial/real-time" vs "safe to parallelize candidate".
- [ ] Capture current count of redundant manual mock resets: `rg -n "restoreAllMocks|clearAllMocks|resetAllMocks" tests`.
- [ ] Confirm no existing CI/job assumptions require `maxWorkers: 1` / `fileParallelism: false` beyond safety.

**Acceptance criteria:**
- Baseline numbers are written into the PR/commit notes (not guessed).
- Parallelism candidates and exclusions are explicitly listed before config changes.

## Phase 1 — Config-driven mock lifecycle cleanup

**Covers:** Item 1, Item 4 (part)

**Goal:** Make mock cleanup uniform and reduce per-test boilerplate/leak risk.

**Changes:**
- [ ] Update `vitest.config.ts` `test` config to enable lifecycle cleanup explicitly:
  - `restoreMocks: true` (restores `vi.spyOn`/spies; safe under serial execution).
  - `clearMocks: true` (clears call history between tests).
  - Evaluate `mockReset: true` carefully: only adopt if existing tests do not rely on mock implementations persisting across tests in the same file except where explicitly re-established in `beforeEach`; otherwise prefer restore+clear.
  - `unstubEnvs: true` and `unstubGlobals: true` for defensive cleanup.
- [ ] Simplify `tests/setup.ts` to avoid redundant manual cleanup once config owns it. Keep only setup that config cannot express (DB migration/init, EmbedBuilder prototype shim, console policy decision from Phase 4).
- [ ] Remove duplicated per-test `vi.clearAllMocks()` / `vi.restoreAllMocks()` / `vi.resetAllMocks()` where it is now redundant. Keep manual resets only when a test intentionally mid-test resets state and the intent is clearer locally (rare; document with a short reason only if needed by code clarity, not comments unless requested).
- [ ] Standardize Vitest API style in touched files: prefer explicit imports from `vitest` (`import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'`) when editing a file already, since `tests/setup.ts` currently mixes imported `vi` with global hooks. Do not churn untouched files solely for style.

**Primary files:**
- `vitest.config.ts`
- `tests/setup.ts`
- Representative cleanup sites: `tests/utils/redis.test.ts`, `tests/events/messageUpdate.test.ts`, `tests/events/messageCreate.test.ts`, `tests/utils/integrationPoller.test.ts`, `tests/events/interactionCreate.test.ts` (sample; use ripgrep for full set).

**Acceptance criteria:**
- No duplicate global+manual cleanup pattern remains without a specific reason.
- `vi.spyOn` console setup does not conflict with config restore behavior.
- Tests relying on per-test mock reconfiguration still pass.

**Tests / verification:**
- `pnpm vitest run tests/core/EventBus.test.ts tests/utils/redis.test.ts tests/events/messageCreate.test.ts tests/events/messageUpdate.test.ts tests/utils/integrationPoller.test.ts`
- Then `pnpm lint` and `pnpm typecheck`.

## Phase 2 — Clarify/fix test DB reset contract

**Covers:** Item 2

**Goal:** Make the test DB lifecycle obvious and truthful for the in-memory SQLite path.

**Changes:**
- [ ] Update `src/db/knex.ts` `resetTestDb()` to make intent explicit:
  - Always close/destroy existing DB handle in test mode.
  - For the in-memory test DB path, do not pretend to delete an on-disk test DB file; resetting is achieved by closing the old in-memory handle and allowing `getDb()` to create a fresh `:memory:` DB.
  - If a file-backed test DB path is ever used, keep/delete that specific file only for that path.
- [ ] Keep `tests/setup.ts` `beforeAll` flow (`resetTestDb()` then `runMigrations()`) unless measurement shows a better lifecycle; ensure it matches the actual in-memory behavior.
- [ ] Add/adjust a focused DB lifecycle test if needed to pin the contract (fresh schema after reset, migrations runnable on fresh in-memory DB).

**Primary files:**
- `src/db/knex.ts`
- `tests/setup.ts`
- Possible new/updated test near existing DB tests (`tests/utils/` or `tests/core/db/` depending on existing conventions).

**Acceptance criteria:**
- No dead/confusing on-disk delete in the `:memory:` test path.
- `resetTestDb()` behavior is deterministic and documented by code shape/naming.
- Existing DB-backed tests still run against an isolated migrated DB.

**Tests / verification:**
- `pnpm vitest run tests/utils/dataStore.test.ts tests/utils/db-bridge.test.ts` (or the nearest existing DB-focused tests)
- Any new DB reset contract test.
- `pnpm lint` and `pnpm typecheck`.

## Phase 3 — Tighten Vitest config and test style consistency

**Covers:** Item 4

**Goal:** Align config and test conventions with the TS-only test suite.

**Changes:**
- [ ] Change `vitest.config.ts` `include` to TS-only: `['tests/**/*.test.ts']` (matches AGENTS/repo reality).
- [ ] Remove or narrow irrelevant coverage exclude `src/**/*.test.{js,ts}` if no such files exist under `src/`.
- [ ] Keep `globals: true` only if retained consistently; preferred direction is explicit Vitest imports in tests/setup for clarity (TS types already include `vitest/globals`, so either is safe). If switching style, do it incrementally in touched files first; avoid repo-wide churn in the same PR unless mechanical and verified.
- [ ] Ensure `tests/setup.ts` imports the lifecycle hooks it uses (`beforeAll`, `beforeEach`, `afterEach`, `afterAll`) if explicit-import style is chosen.

**Primary files:**
- `vitest.config.ts`
- `tests/setup.ts`
- `tsconfig.test.json` (only if type changes are required; currently already includes `vitest/globals`).

**Acceptance criteria:**
- Config patterns match actual test file conventions.
- No JS test glob is required.
- Setup file has consistent import/global style.

**Tests / verification:**
- `pnpm vitest run tests/core/EventBus.test.ts`
- `pnpm typecheck`.

## Phase 4 — Reduce console suppression blind spot

**Covers:** Item 5

**Goal:** Keep test output readable without hiding unexpected diagnostics.

**Changes:**
- [ ] Reassess global console stubbing in `tests/setup.ts`.
- [ ] Preferred options (pick one, based on Vitest version/support in this repo):
  - Use Vitest config output controls (e.g. `silent: 'passed-only'` / reporter options) instead of stubbing console globally; or
  - Keep console stubbing only for known-noisy sources; or
  - Stub `console.log` but preserve `console.error` (or print through on unexpected failures).
- [ ] Avoid per-test console noise by fixing the noisiest known offenders only where evidence shows them.
- [ ] Do not add debug logging to production code.

**Primary files:**
- `vitest.config.ts`
- `tests/setup.ts`
- Only targeted noisy tests if identified during baseline.

**Acceptance criteria:**
- Passing runs are not flooded with noise.
- Failing tests still surface actionable error output.
- No blanket loss of `console.error` diagnostics unless replaced by an equivalent reporter-level control.

**Tests / verification:**
- Run a small noisy subset and one intentionally failing local probe during development (do not commit the probe).
- `pnpm vitest run tests/core/EventBus.test.ts tests/events/messageCreate.test.ts`.

## Phase 5 — Deterministic timers for unit-level timing tests

**Covers:** Item 7

**Goal:** Remove avoidable real-time sleeps from unit tests while preserving real-time checks where they are the behavior.

**Changes:**
- [ ] Convert unit tests that use small sleeps/delays for fake async behavior to Vitest fake timers.
  - Example candidate: `tests/core/EventBus.test.ts` "async API functions" test currently uses real `setTimeout(5ms)`; replace with `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync(5)` (or equivalent) and proper timer restore.
- [ ] Audit other non-gated tests using `setTimeout` sleeps for determinism opportunities (`rg -n "setTimeout\(|sleep\(" tests --glob '*.test.ts'`).
- [ ] Do **not** convert gated real-service/process chaos tests (`tests/chaos/*` with `CHAOS_ENABLED` / bwrap-gated integration tests) unless the timer is purely local and does not represent real integration timing.
- [ ] For converted tests, ensure cleanup uses config-level restore/unstub or local `vi.useRealTimers()` in `finally`/`afterEach` as appropriate.

**Primary files:**
- `tests/core/EventBus.test.ts`
- Selected non-gated unit tests found by ripgrep.

**Acceptance criteria:**
- Converted tests do not depend on wall-clock sleeps.
- Real integration/chaos timing tests remain real-time.
- No fake-timer leakage across tests.

**Tests / verification:**
- `pnpm vitest run tests/core/EventBus.test.ts`
- Any other touched timer tests.

## Phase 6 — Strengthen smoke-only tests where easy

**Covers:** Item 8

**Goal:** Replace low-signal existence checks with small behavior assertions where the harness already supports them.

**Changes:**
- [ ] Upgrade `tests/utils/db-bridge.test.ts` from export-only smoke checks to include minimal behavior coverage using the isolated migrated in-memory DB.
  - Examples (pick based on actual API/contracts): `generateId()` returns expected shape/uniqueness, `get/setGuildData` or `get/setUserData` round-trip, array append/remove helpers behave on empty/existing data.
- [ ] Keep tests deterministic and isolated; do not depend on production data or external services.
- [ ] Apply the same pattern only to other obviously smoke-only tests touched during this work; do not broaden scope into unrelated feature tests.

**Primary files:**
- `tests/utils/db-bridge.test.ts`
- Possibly adjacent DB utility tests if duplication makes consolidation clearer.

**Acceptance criteria:**
- The test fails on broken behavior, not only missing exports.
- Test remains fast and uses existing isolated DB setup.

**Tests / verification:**
- `pnpm vitest run tests/utils/db-bridge.test.ts tests/utils/dataStore.test.ts`
- `pnpm typecheck`.

## Phase 7 — Coverage signal ratchet (incremental)

**Covers:** Item 6

**Goal:** Increase regression detection without creating a brittle threshold jump.

**Changes:**
- [ ] Use Phase 0 coverage baseline to set realistic new thresholds.
- [ ] Raise global thresholds modestly above current baseline (not to an arbitrary number), or add targeted per-directory/per-file thresholds for critical runtime surfaces already under active change (DB reset/bridge, worker host/dispatcher, queue command processing, gateway fencing/leader) where coverage is stable.
- [ ] Keep existing per-file thresholds for `src/core/worker/hostCallDispatcher.ts`, `src/core/worker/workerHost.ts`, `src/gateway/fencing.ts`, `src/utils/manifest.ts`.
- [ ] Do not include generated code, scripts, dist, or excluded entrypoints in coverage gamesmanship.

**Primary files:**
- `vitest.config.ts`
- Coverage-sensitive tests only if needed to support a small, justified ratchet.

**Acceptance criteria:**
- Thresholds are >= baseline and > previous 10% global floor where safe.
- `pnpm coverage` passes locally with the new thresholds.
- No threshold decrease.

**Tests / verification:**
- `pnpm coverage`

## Phase 8 — Parallelism trial (measure first, then gate)

**Covers:** Item 3

**Goal:** Reduce suite wall-clock time without introducing cross-test interference.

**Changes:**
- [ ] Start with measurement from Phase 0 (serial baseline).
- [ ] Trial 1 (low risk): keep forks, increase `maxWorkers` modestly (e.g. 2) while retaining `fileParallelism` default/controlled setting; run full suite multiple times to check for flakes.
- [ ] Trial 2 (only if Trial 1 stable): enable limited file parallelism with conservative worker count.
- [ ] If flakes appear, classify by shared resource:
  - DB: confirm in-memory per-fork isolation (expected safe).
  - Filesystem temp dirs: ensure unique paths.
  - Ports/sockets: avoid fixed ports.
  - Redis/external services: keep gated or serialized via project config.
  - Global env/module singletons: isolate via setup or run those files serially.
- [ ] If instability remains, keep serial default and document the blocking shared-resource tests; optionally add a separate non-default faster local profile only if it does not confuse CI.

**Primary files:**
- `vitest.config.ts`
- Any flaky shared-resource tests discovered during trials.

**Acceptance criteria:**
- Chosen setting is backed by repeated local runs (minimum 3 consecutive full runs, or equivalent confidence for this suite size).
- No new flakes in CI-gated tests.
- Real Redis/chaos/process tests remain correctly gated.

**Tests / verification:**
- `pnpm test` (repeated)
- `pnpm coverage` after final config

## Suggested implementation order

1. Phase 0 (baseline) — no behavior change.
2. Phase 1 + Phase 3 together (config/lifecycle consistency) — small, mechanical.
3. Phase 2 (DB reset clarity) — isolated.
4. Phase 5 (deterministic timers) — targeted.
5. Phase 6 (smoke test strengthening) — targeted.
6. Phase 4 (console policy) — after seeing baseline noise.
7. Phase 7 (coverage ratchet) — after baseline is known.
8. Phase 8 (parallelism trial) — last, with rollback.

## Risks and rollback

- **Risk:** `mockReset`/`restoreMocks` changes break tests that accidentally depend on leaked mock state.
  - **Mitigation:** prefer `restoreMocks` + `clearMocks` first; run touched subsets and then full suite.
- **Risk:** parallelism exposes hidden shared-state coupling.
  - **Mitigation:** measure-first, small worker increase, repeated runs, rollback to serial.
- **Risk:** console suppression changes make CI logs noisy.
  - **Mitigation:** use reporter-level controls or narrow suppression.
- **Risk:** DB reset refactor accidentally changes production DB behavior.
  - **Mitigation:** constrain behavior to test-mode/in-memory path and cover with focused tests.

## Done definition

- [ ] Config-driven mock lifecycle is in place; redundant manual cleanup removed where safe.
- [ ] `resetTestDb()` semantics are explicit and correct for in-memory tests.
- [ ] Vitest config/style inconsistencies identified above are resolved or explicitly deferred with reason.
- [ ] At least the identified easy smoke test (`db-bridge`) has meaningful behavior assertions.
- [ ] Coverage thresholds are ratcheted upward based on measured baseline.
- [ ] Parallelism decision is evidence-based (enabled with proof, or deferred with documented blockers).
- [ ] Required verification gates for touched files are run and quoted.
