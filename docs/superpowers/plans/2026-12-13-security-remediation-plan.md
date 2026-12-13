# Security Remediation Plan (P0-P3 Audit Verification)

> **For agentic workers:** REQUIRED: Follow `AGENTS.md` before editing. This is a remediation plan, not an implementation record. Do not weaken tests, bypass verification gates, or claim checks passed without running them.

**Goal:** Remediate the verified P0-P3 security, correctness, and operational findings from the 2026-12-10 audit while preserving Apollo's existing plugin, queue, gateway, and database architecture.

**Architecture:** The fixes must make trust boundaries authoritative. Plugin verification must be fail-closed. Plugin execution must be mediated by a parent-controlled capability boundary with real isolation before untrusted code is enabled. Queue and gateway control paths must validate secrets, signatures, timestamps, and leases atomically. Built-in artifact integrity, installed-plugin integrity, and lifecycle/command registration must each have one source of truth.

**Tech Stack:** TypeScript (Node.js 22+, production target 26), ESM, discord.js v14, BullMQ/ioredis, Knex (PostgreSQL/SQLite), pino, Vitest, oxlint/tsgolint, pnpm, Docker/Compose, protobuf/buf, Rust NSFW service, Go interlink service.

**Audit basis:** Manual source verification at commit `e872ed3de1396fb753416e54c5bcc6aa19674f2e` (2026-12-10, clean worktree). Background subagent audit was unavailable due provider/routing limits; verification covered the reported code paths and representative tests.

## Verification Evidence

- `pnpm build`: passed (`fnm exec --using=.nvmrc pnpm build`).
- `pnpm typecheck`: failed on pre-existing baseline errors unrelated to the P0-P3 findings (examples: `scripts/generate-technical-debt-report.ts`, gateway fencing tests, Redis tests, Discord mock/command tests, integration tests including missing generated NSFW module). Do not claim typecheck is green until this baseline is fixed.
- Focused suite: `tests/architecture/plugin-sandbox-fitness.test.ts`, `tests/architecture/leader-election-fitness.test.ts`, `tests/architecture/queue-reliability-fitness.test.ts`, `tests/core/pluginSigstoreVerification.test.ts`, `tests/core/pluginDownloader.test.ts`, `tests/core/worker/workerHost.test.ts`, `tests/core/worker/workerChild.test.ts`, `tests/core/workerLifecycle.test.ts`, `tests/worker-i18n.test.ts`, `tests/unit/gateway-fencing.test.ts`, `tests/core/gateway/leader.test.ts`, `tests/chaos/leader-failover.test.ts` -> 91 passed, 2 skipped (chaos suite skipped by `CHAOS_TESTS` gate), 12 files.
- Production bypass reproduction:
  - Command: `NODE_ENV=production ALLOW_UNVERIFIED_PLUGINS=1 node --import tsx --input-type=module -e "import { verifyPluginManifest } from './src/utils/manifest.ts'; const result = await verifyPluginManifest({ pluginsRoot: '/tmp/opencode/apollo-missing-root', manifestData: {} }); process.stdout.write(JSON.stringify(result));"`
  - Result: `{"ok":true,"skipped":true,"checked":0}`
- Built artifact/manifest mismatch after successful build:
  - `dist/plugins/admin/plugin.js` exists.
  - `plugin-manifest.json` contains 221 entries and 0 `.js` entries.
  - No `src/plugins/admin/plugin.js` manifest hash is present.

## Verification Summary

| Priority | Confirmed | Partially confirmed | Not confirmed |
|---|---:|---:|---:|
| P0 | 9 | 0 | 0 |
| P1 | 12 | 0 | 0 |
| P2 | 13 | 1 | 0 |
| P3 | 6 | 0 | 0 |
| Total | 40 | 1 | 0 |

No finding was clearly outdated or contradicted by the implementation. Several reports need context: tests exist but encode or miss the broken behavior; worker startup exists in both `src/index.ts` (`RUN_MODE=worker`) and `src/worker.ts`; `PluginInstaller.ts` appears legacy beside `pluginDownloader.ts`; sigstore has two APIs (`verifySigstoreSignature()` and `verifySigstore()`); P2-04 is real but the timestamp problem is broader than future timestamps alone.

## Finding Verification

### P0: Critical security and correctness

| ID | Status | Evidence | Notes |
|---|---|---|---|
| P0-01 | Confirmed | `src/core/pluginDownloader.ts:38-40,71-89`; `src/utils/manifest.ts:49-58`; `src/utils/startupChecks.ts:14-23`; `src/index.ts:321-327` | Install-time verification is bypassed by `ALLOW_UNVERIFIED_PLUGINS=1`. Manifest verification returns skipped-success in all environments. Startup only warns. `tests/architecture/plugin-sandbox-fitness.test.ts` sets the env to `0` while claiming to test production bypass. |
| P0-02 | Confirmed | `src/core/worker/workerHost.ts:265-277` | Child env receives `PLUGIN_CAPABILITY_SECRET` and `QUEUE_HMAC_SECRET`. Signing falls back to queue secret, mixing domains. Child env is otherwise restricted, but these two infrastructure secrets are exposed. |
| P0-03 | Confirmed | `src/core/worker/workerChild.ts:94-113`; `src/core/worker/workerHost.ts:311-318` | Plugin receives mutable `allowedCapabilities`; host has no request dispatcher/authorization/schema enforcement/resource checks. `handleI18nCall()` exists but is unused. |
| P0-04 | Confirmed | `src/index.ts:297-306,413-438`; `src/worker.ts:69-84`; `src/queue/jobs/processCommand.ts:62-83` | Worker mode startup checks only operator agreement. Unsigned jobs are accepted when no HMAC secret exists, including production path. Worker Redis client omits username/TLS and warns on ping failure. Timestamp validation rejects stale only. |
| P0-05 | Confirmed | `scripts/generate-manifest.mjs:5-25`; `src/utils/manifest.ts:13-24,49-108`; `src/core/BuiltinPluginLoader.ts:15-44`; `Dockerfile.prod:41-43,71-82` | Manifest hashes `src` TS inputs; verifier skips compiled `.js`; loader prefers JS and imports when hash is missing; production image overlays compiled JS after manifest generation. Local evidence: compiled admin JS exists, manifest has 0 JS entries. |
| P0-06 | Confirmed | `src/utils/manifest.ts:49-65`; `src/core/PluginManager.ts:137-150,298-307,315-377,401-433` | Global verification scans `src/plugins` only. Installed plugins load from `data/plugins` with no post-install/restart/reload reverification against signed inventory/metadata. |
| P0-07 | Confirmed | `src/gateway/leader.ts:63-71,73-107` | Heartbeat renews with `SET ... PX ttl XX`, which checks existence but not owner/token. A stale leader can overwrite a new leader and extend TTL. No ownership-loss demotion path. |
| P0-08 | Confirmed | `src/core/worker/workerHost.ts:250-291`; `src/core/worker/cgroupManager.ts:12-40`; `Dockerfile.prod:88-93` | Forked child has V8 heap arg and best-effort cgroup after fork only. No OS sandbox namespace/seccomp/dedicated UID/network/fs isolation/Node permission model. Missing cgroups are tolerated. |
| P0-09 | Confirmed | `src/core/PluginInstaller.ts:16-53`; `src/core/pluginDownloader.ts:382-409` | Legacy verifier checks only manifest-listed files and misses unexpected files/symlink inventory policy. Downloader checks ZIP traversal and declared symlink entries but not complete extracted inventory against signed manifest. |

### P1: Plugin functionality and distributed coordination

| ID | Status | Evidence | Notes |
|---|---|---|---|
| P1-01 | Confirmed | `src/core/worker/workerChild.ts:96-113`; `src/core/worker/workerHost.ts:311-359` | Child sends `host.call` RPC; host has no dispatcher and never wires `handleI18nCall()`. Pending child calls have no timeout/abort/cleanup. |
| P1-02 | Confirmed | `src/core/PluginManager.ts:246-275,358-377` | Installed plugin load enables proxy but `enablePlugin()` returns early when already enabled, so capability index/event forwarding registration is skipped. |
| P1-03 | Confirmed | `src/core/WorkerPluginProxy.ts:162-164`; `src/index.ts:228-269`; `src/queue/jobs/processCommand.ts:254-287` | `executeCommand()` has no production caller. Worker commands are not registered in `client.commands`. Queue has a direct `data/plugins` import path that would bypass the worker boundary and must not become the fix. |
| P1-04 | Confirmed | `src/core/CommandSync.ts:20-27`; `src/core/PluginManager.ts:99-135,211-216,315-356` | Per-plugin bulk PUT overwrites guild commands with partial lists. Final sync uses only `client.commands`, excluding worker-backed commands. |
| P1-05 | Confirmed | `src/core/PluginManager.ts:158-163,278-296,401-433`; `src/index.ts:228-269` | Disable does not remove local/remote command registrations or block dispatch. Uninstall deletes plugin before syncing removed commands; sync returns early for missing plugin. |
| P1-06 | Confirmed | `src/core/PluginDisabler.ts:27-39`; `src/core/PluginManager.ts:260-264`; `src/core/WorkerPluginProxy.ts:180-184` | Disabler terminates worker but leaves proxy registered; re-enable targets dead proxy and fails with `WorkerUnavailableError`. No explicit lifecycle state machine. |
| P1-07 | Confirmed | `src/config/config.ts:213-219`; `src/core/PluginManager.ts:108-125,358-377` | `config.plugins.disabled` is unused. Installed plugins discovered on disk are loaded and enabled immediately; no durable enabled/disabled state. |
| P1-08 | Confirmed | `src/core/worker/workerHost.ts:84-85,131-139,224-244` | `onScheduleRestart` and `onPluginDisabled` are never wired. `markHealthy()` is not used in production lifecycle. No real restart/re-register/stable-operation flow. |
| P1-09 | Confirmed | `src/core/worker/workerHost.ts:293-309,365-378` | Any child exit records a crash. `terminateWorker()` has no intentional-termination marker, so admin disable/reload/uninstall can poison crash accounting. |
| P1-10 | Confirmed | `src/core/worker/workerHost.ts:265-277`; `src/core/worker/workerChild.ts:64` | Host signs with `capabilitySecret || queueHmacSecret` but passes `PLUGIN_CAPABILITY_SECRET: ''`. Child uses `?? ''`, selecting empty string and rejecting valid fallback signatures. |
| P1-11 | Confirmed | `src/core/worker/pluginManifest.ts:34-58`; `src/core/worker/workerChild.ts:86-92`; `src/core/pluginDownloader.ts:57-65`; `src/core/PluginManager.ts:145-150,341-377` | Child hardcodes `plugin.js`; downloader honors manifest entry; discovery requires `plugin.js`. ID checks are nonempty/presence only; registry/dir/manifest/runtime IDs are not bound; no strict ID grammar. |
| P1-12 | Confirmed | `src/gateway/fencing.ts:9-81`; `src/gateway/leader.ts:117-136`; `src/index.ts:29,461-495`; `tests/core/gateway/leader.test.ts:50-68` | Token increments before successful acquisition; heartbeat ignores token and verifies pod only; manager is discarded by convenience helpers; production uses old leader API with no fencing integration. Existing tests encode unsafe behavior. |

### P2: Production hardening and verification

| ID | Status | Evidence | Notes |
|---|---|---|---|
| P2-01 | Confirmed | `src/core/worker/pluginManifest.ts:34-58`; `src/core/worker/workerHost.ts:255-291`; `src/core/worker/cgroupManager.ts:12-40` | Manifest omits resource limits; no mandatory defaults. Cgroup setup/attach is best-effort and occurs after fork. |
| P2-02 | Confirmed | `src/core/pluginDownloader.ts:159-191,233-255,338-367` | DNS is checked before fetch/redirect but fetch resolves again (no pinning). Redirects are rechecked. Reserved range coverage is incomplete (notably IPv6 special ranges beyond existing checks). |
| P2-03 | Confirmed | `src/core/worker/pluginManifest.ts:45-57`; `src/core/PluginManager.ts:329-333`; `src/core/PluginInstaller.ts:76-84`; `src/core/worker/cgroupManager.ts:21-23` | Plugin IDs flow into paths/cgroups without strict format or resolved containment checks. |
| P2-04 | Confirmed | `src/queue/jobs/processCommand.ts:72-83` | Rejects stale timestamps only; missing future/non-finite/fractional/malformed timestamp validation. |
| P2-05 | Confirmed | `src/utils/startupChecks.ts:180-218`; `src/worker.ts:69-84`; `src/utils/redisCluster.ts:122-141`; `src/index.ts:406-411` | `validateRedisAuth()` is unused. Worker/index direct Redis clients ignore username/TLS; worker warns on ping failure. |
| P2-06 | Confirmed | `src/utils/db.ts:52-66`; `src/db/knex.ts:58-62` | SQLite dir/db created with default perms; WAL enabled; no explicit chmod for db/WAL/SHM. No concrete backup implementation found to assess. |
| P2-07 | Confirmed | `src/core/PluginManager.ts:113-125,358-377`; `src/core/worker/pluginManifest.ts:34-58` | Installed manifest has no dependencies. Installed plugins are enabled before dependency ordering; resolver reads built-in constructors only. |
| P2-08 | Confirmed | `src/index.ts:461-497` | Promoted follower starts gateway without leader cleanup/lease-loss demotion; only initial leader installs cleanup wrapper. |
| P2-09 | Confirmed | `src/core/pluginDownloader.ts:30-35,71-118`; `src/core/PluginManager.ts:341` | Install result omits signed manifest/archive hash/key/signature metadata needed for local reverify; manager ignores returned metadata. |
| P2-10 | Partially confirmed | `.github/workflows/ci.yml`; `.github/workflows/ci-integration.yml`; `.github/workflows/docker-release.yml` | Main CI has no `pnpm build`/`pnpm typecheck` jobs, but integration and Docker workflows do build. Local build passes; local typecheck fails on baseline. |
| P2-11 | Confirmed | `.github/workflows/ci.yml:628-642` | `ci-success` fails only when a dependency result is `failure`; cancelled/skipped can pass. |
| P2-12 | Confirmed | `.github/workflows/security.yml:49-56,101-180` | `pnpm audit || true`, OSV continue-on-error, Trivy exit-code 0, summary warns but does not fail. |
| P2-13 | Confirmed | `tests/chaos/leader-failover.test.ts:12,192,249-252` | Chaos tests gated by `CHAOS_TESTS=1`; no dedicated CI job sets it. Existing chaos assertion accepts defective failed-contender token increment. |
| P2-14 | Confirmed | `vitest.config.ts:10-22` | Coverage reporters configured, but no thresholds. No codecov threshold config found. |

### P3: Documentation and maintainability

| ID | Status | Evidence | Notes |
|---|---|---|---|
| P3-01 | Confirmed | `TECHNICAL_DEBT_REPORT.md:3,119-125`; `scripts/generate-technical-debt-report.ts` | Report is stale (2026-11-06) and contradicts current test tree. Generator is part of current typecheck baseline failure. |
| P3-02 | Confirmed | `docs/adr/0004-plugin-sandbox-manifest-verification.md:17-29`; `docs/security/threat-model.md:175-190` | ADR/threat model claim isolation/secrets/resource controls that do not match current worker implementation. |
| P3-03 | Confirmed | `package.json:37`; `.oxlintrc.json`; `README.md`; `CONTRIBUTING.md`; `SECURITY.md`; `AGENTS.md`; `codemap.md` | Tooling is oxlint/tsgolint; docs still reference ESLint. |
| P3-04 | Confirmed | `src/core/PluginManager.ts:23-36`; `src/core/worker/pluginManifest.ts:6-19`; `src/core/worker/workerHost.ts:15-21`; `src/types/capabilities.ts`; `src/types/shared.ts`; `src/types/plugin.ts` | Capability allowlists/types are duplicated and partially unused/inconsistent. |
| P3-05 | Confirmed | `README.md`; `docs/security/threat-model.md`; worker runtime files listed above | Docs conflate configured/requested limits with enforced limits. Cgroup enforcement is optional and post-fork. |
| P3-06 | Confirmed | `README.md:341`; `src/utils/manifest.ts`; `src/core/PluginManager.ts` | Docs conflate built-in source/artifact manifest integrity with installed third-party signed archive inventory verification. |

## Remediation Plan

### Phase 0: Immediate containment and fail-closed startup

**Covers:** P0-01, P0-04, P2-04, P2-05

**Goal:** Prevent unsafe production startup and unsafe queue execution before deeper plugin/runtime refactors land.

**Changes:**
- Create a shared plugin verification policy used by `src/utils/startupChecks.ts`, `src/utils/manifest.ts`, and `src/core/pluginDownloader.ts`.
  - Reject `ALLOW_UNVERIFIED_PLUGINS=1` when `NODE_ENV=production` (and for any non-development/test runtime where policy requires verification).
  - Allow bypass only for explicit local development/test flows.
  - Emit `logSecurityEvent` for every bypass with environment, operation, plugin ID when known, and reason.
  - Make install/download verification and manifest verification independently fail closed; startup checks are not sufficient.
- Add a production third-party plugin kill switch defaulting to disabled until Phase 2 isolation and Phase 4 lifecycle are complete. Keep built-in plugins available.
- Add a shared runtime validation path used by both `src/index.ts` gateway/worker modes and `src/worker.ts`.
  - Validate Discord token, encryption key, operator agreement/contact as applicable, production tokens, queue HMAC secret for queued production roles, and Redis auth/connectivity.
- Make queue job verification fail closed in `src/queue/jobs/processCommand.ts`.
  - Reject missing `QUEUE_HMAC_SECRET` for production/required modes.
  - Require signature when secret is configured.
  - Validate timestamp as finite integer within a bounded past/future skew window.
- Centralize Redis config construction (host/port/db/username/password/TLS/options) and use it in gateway, worker, EventBus, nonce store, locks, and health checks.
  - Replace ad hoc `new Redis(process.env.REDIS_URL)` usage where it drops ACL/TLS settings.
  - Make `validateRedisAuth()` part of startup or remove it by folding into the new builder/probe.

**Acceptance criteria:**
- Production startup fails with a safe error when `ALLOW_UNVERIFIED_PLUGINS=1` is set.
- Production install/manifest verification cannot return skipped-success.
- Worker-mode startup fails without required token/encryption/HMAC/Redis auth settings.
- Unsigned or malformed-timestamp jobs are rejected in production.
- Redis ACL/TLS settings are applied consistently.

**Primary tests:**
- Update `tests/architecture/plugin-sandbox-fitness.test.ts` to assert production rejection, not bypass.
- Add/adjust manifest verification tests for prod/dev behavior and audit logging.
- Add plugin downloader tests for production bypass rejection and audit event.
- Add `processCommand` tests for missing secret, missing signature, invalid/future/stale/non-integer timestamps.
- Add worker startup/config tests covering `src/worker.ts` and `RUN_MODE=worker`.
- Add Redis config builder tests for URL/host/username/password/TLS parity.

### Phase 1: Supply-chain and artifact integrity

**Covers:** P0-05, P0-06, P0-09, P1-11, P2-02, P2-03, P2-09

**Goal:** Make built-in and installed plugin code verifiable against the exact bytes that will execute.

**Changes:**
- Define one strict plugin identity/path contract.
  - Allowed ID grammar: reject separators, traversal, dots-only, empty, and unsafe characters; enforce max length.
  - Apply the same validation in downloader, installer, manager, cgroup manager, and worker host/child.
  - Resolve paths and prove containment under `src/plugins` or `data/plugins`.
- Define one canonical plugin manifest schema for installed plugins.
  - Include `id`, `name`, `version`, `entry`, `capabilities`, `dependencies`, `resourceLimits`, and file inventory.
  - Require `entry` to be `plugin.js` (or support a manifest-declared entry consistently in discovery, downloader, and worker child; do not mix).
  - Bind registry ID, directory ID, manifest ID, and runtime exported ID.
- Fix archive verification to require exact inventory.
  - Every manifest file must exist and hash-match.
  - Every extracted regular file must be present in the manifest.
  - Reject unexpected files, directories with file collisions, symlinks/hardlinks/devices, and traversal.
  - Persist signed manifest metadata and verification record (archive hash, manifest hash, file hashes, signer/key identity, timestamp, source URL/id/version) in a local install record.
- Reverify installed plugins from the local install record before load, reload, and worker restart. No remote registry dependency for local integrity checks.
- Split built-in verification by lifecycle.
  - Development: verify source inputs used by tsx.
  - Production: generate manifest after build/layout is final and hash the actual JS files that `BuiltinPluginLoader` imports.
  - Remove the `.js` exclusion from the production verifier path.
  - Make missing production hashes fatal in `BuiltinPluginLoader`.
- Harden downloader network fetch.
  - Pin connections to validated addresses while preserving TLS SNI/Host.
  - Revalidate every redirect target.
  - Expand reserved/special IP blocking (IPv4/IPv6 link-local, multicast, unspecified, NAT64/documentation ranges as appropriate).
  - Keep streaming size caps and content-type/response sanity checks.
  - Add explicit DNS rebinding regression tests.

**Acceptance criteria:**
- Modifying built-in compiled JS, installed plugin files, or signed inventory metadata causes load/start/reload to fail closed.
- Extra unsigned files in install directories are rejected.
- Plugin IDs cannot escape plugin roots or cgroup path boundaries.
- DNS rebinding cannot bypass private-network checks.

**Primary tests:**
- New/updated tests for `pluginDownloader`, `PluginInstaller` (or remove legacy path), `manifest`, and `BuiltinPluginLoader`.
- Regression tests for extra-file archive, symlink, traversal, wrong entry, ID mismatch, and post-install file mutation.
- Tests proving production loader rejects missing compiled hash.
- Network tests for redirect-to-private and DNS rebinding cases.

### Phase 2: Authoritative worker boundary and real isolation

**Covers:** P0-02, P0-03, P0-08, P1-01, P1-10, P2-01, P3-04, P3-05

**Goal:** Make the host process the security boundary and ensure third-party code cannot execute before containment is active.

**Changes:**
- Introduce a single capability registry/module.
  - Define operation name, risk, request schema, response schema, timeout, payload limits, and host handler.
  - Replace duplicated allowlists in `PluginManager`, `workerHost`, `workerChild`, and stale types.
- Make host-side IPC authoritative.
  - Bind message handlers to a worker record/generation and expected plugin ID.
  - Validate message envelope shape and size before dispatch.
  - Authorize by host-owned grants, not child mutable state.
  - Dispatch only registered operations; reject unknown/denied/malformed requests.
  - Add bounded timeouts and cleanup for pending host calls on response, timeout, worker exit, and shutdown.
- Implement the missing host handlers for `api:sendMessage`, `api:getOwnConfig`, `api:setOwnConfig`, `api:commandReply`, and `api:i18n`.
  - Reuse existing DB/config/i18n abstractions; do not give workers direct DB/Discord client access.
  - Enforce resource ownership (plugin can access only its own config namespace).
  - Sanitize/validate outbound Discord payloads and audit high-risk actions.
- Remove infrastructure secrets from child env.
  - Preferred: remove child-side capability signature checks and the `PLUGIN_CAPABILITY_SECRET`/queue-secret fallback entirely.
  - If a child-visible grant list remains, treat it as informational only; host authorization is mandatory.
- Implement real isolation before enabling untrusted third-party plugins.
  - Add a sandbox backend contract with a fail-closed "unsupported" result.
  - Required controls: dedicated unprivileged identity, restricted filesystem view, no default network, syscall/process restrictions where feasible, and mandatory CPU/memory limits.
  - Apply containment before plugin import (launcher/handshake or pre-exec wrapper). Do not fork then attach as the only control.
  - Read back applied limits to confirm enforcement.
  - Keep third-party plugins disabled in production until the selected backend is implemented and tested.
- Make resource limits explicit.
  - Add manifest/config schema for `memoryMb`, `cpuQuota`, `timeoutMs`, and restart policy with safe defaults and hard maximums.
  - Reject invalid or excessive values.

**Acceptance criteria:**
- A plugin process cannot observe `QUEUE_HMAC_SECRET` or a capability-signing secret.
- Mutating child-side capability state does not grant host operations.
- Unknown/malformed/unauthorized host calls are denied and audited safely.
- Host calls time out and do not leak pending promises across worker exit.
- Third-party plugin code does not execute before isolation/limits are active, or the plugin is refused.

**Primary tests:**
- Unit tests for capability registry/schema validation.
- Worker host/child tests for unauthorized call, malformed payload, wrong plugin ID, timeout, and worker-exit cleanup.
- Security tests proving env does not contain infrastructure secrets.
- Integration tests using real child processes for denied filesystem/network access and enforced memory/CPU limits.
- Update threat model/ADR after the actual backend is selected.

### Phase 3: Atomic leadership and gateway demotion

**Covers:** P0-07, P1-12, P2-08

**Goal:** Ensure there is at most one active leader gateway and stale leaders cannot renew or act.

**Changes:**
- Replace split/legacy leader APIs with one lease implementation.
  - Lease record/value includes pod identity and fencing token.
  - Lua scripts for acquire/renew/release/check return explicit states.
  - Increment fencing token only on successful acquisition.
  - Renew and release require owner + token match.
- Expose a lease handle from acquisition.
  - Contains token, expiry metadata, heartbeat stop, release, and loss callback.
  - Do not discard the fencing manager.
  - Do not close shared Redis clients unexpectedly.
- Integrate lease with gateway lifecycle in `src/index.ts`.
  - Initial leader and promoted follower use the same start/cleanup path.
  - On ownership loss: stop heartbeat, stop schedulers, stop leader-only work, disconnect/destroy Discord client, and release/cleanup idempotently.
  - Ensure follower promotion installs cleanup and demotion hooks.
- Keep single-instance/local behavior explicit and tested.

**Acceptance criteria:**
- A stale leader cannot renew or overwrite a new leader.
- Failed contenders do not advance fencing tokens.
- Promoted followers have the same cleanup/demotion guarantees as initial leaders.
- Lease loss causes gateway demotion.

**Primary tests:**
- Rewrite `tests/core/gateway/leader.test.ts` to assert owner/token-checked renewal.
- Rewrite `tests/unit/gateway-fencing.test.ts` for atomic acquire/renew/release semantics.
- Update chaos leader failover tests to require no token advance on failed contention.
- Add integration tests for promoted-follower cleanup and forced lease loss demotion.
- Run leader failover integration/chaos suites with real Redis.

### Phase 4: Plugin lifecycle, command registration, and recovery

**Covers:** P1-02, P1-03, P1-04, P1-05, P1-06, P1-07, P1-08, P1-09, P1-11, P2-07

**Goal:** Make installed worker plugins load, register, execute, disable, restart, and uninstall predictably.

**Changes:**
- Add explicit plugin runtime states and transitions.
  - `discovered -> verified -> loaded -> starting -> active -> disabling -> disabled`.
  - Track worker generation to ignore stale exit events.
  - Separate "loaded/registered" from "enabled/active".
- Centralize installed worker startup.
  - `loadInstalledPlugin()` should verify, create proxy/worker, run load/enable handshake, populate capability index, and register commands/events exactly once.
  - `enablePlugin()` should handle disabled-but-loaded plugins without skipping required registration.
- Create one command registry/source of truth for built-in and worker-backed commands.
  - Worker commands register executable wrappers that call `WorkerPluginProxy.executeCommand()`.
  - `CommandSync` reconciles the full enabled command set; no per-plugin partial bulk overwrite.
  - Disable/uninstall removes local and remote registrations deterministically.
- Fix dispatch paths.
  - Interaction command handling checks plugin enabled state before execution.
  - Queue path must not dynamically import `data/plugins` code. Either mark worker commands non-queueable or route queued execution through the worker proxy boundary.
- Fix lifecycle cleanup and recovery.
  - Disable/uninstall marks termination as intentional before stopping worker.
  - Stale exit after intentional stop does not increment crash counters.
  - Crash restart uses backoff scheduler, re-verifies plugin, recreates proxy if needed, reruns load/enable, re-registers commands/events, and clears crash state after stable period.
  - `onPluginDisabled` is invoked on crash-threshold disable.
- Persist plugin enabled/disabled state.
  - Respect config and durable state on restart.
  - Do not auto-enable disabled installed plugins.
- Add installed-plugin dependency metadata/resolution.
  - Validate missing/cyclic/incompatible dependencies before enable.
  - Ensure dependency order applies to installed plugins.

**Acceptance criteria:**
- Installed worker commands appear, execute, disable, re-enable, reload, and uninstall correctly.
- No unrelated plugin commands are dropped during sync.
- Disabled plugins cannot execute via stale interaction handlers.
- Intentional stops do not count as crashes.
- Crash recovery restores a healthy worker without duplicate handlers.
- Disabled plugins remain disabled after restart.

**Primary tests:**
- PluginManager lifecycle tests for load/enable/disable/re-enable/reload/uninstall.
- CommandSync tests proving full-set reconciliation.
- Worker proxy/interaction tests for real command execution.
- Queue tests proving worker commands do not bypass sandbox.
- Restart/recovery tests with real child process exit and generation checks.
- Config/state persistence tests for disabled installed plugins.

### Phase 5: Operational hardening and CI/CD gates

**Covers:** P2-01, P2-06, P2-10, P2-11, P2-12, P2-13, P2-14

**Goal:** Make regressions visible and block unsafe merges/deploys.

**Changes:**
- Harden SQLite file permissions.
  - Create data dir with owner-only mode.
  - Set DB/WAL/SHM permissions after creation.
  - Apply same policy to future backup artifacts.
  - Add POSIX-only tests with explicit skip rationale on unsupported platforms.
- Fix CI gate semantics.
  - Add main CI jobs for `pnpm build` and `pnpm typecheck`.
  - Resolve the existing typecheck baseline before making it required.
  - Make `ci-success` fail on `failure`, `cancelled`, or unexpected `skipped` for required jobs.
- Fix security workflow enforcement.
  - Remove `|| true` and non-blocking exit codes for mandatory scans.
  - Make audit/OSV/Trivy thresholds explicit and policy-driven.
  - Fail security-summary when mandatory scan jobs fail or are inconclusive.
  - Use time-bounded, documented exceptions only when needed.
- Add chaos/coverage gates.
  - Add a required chaos job running with `CHAOS_TESTS=1` and real Redis.
  - Expand chaos coverage for partition/stale leader/promoted follower/lease-loss demotion.
  - Add Vitest coverage thresholds (global baseline ratchet plus critical-path floors).
  - Add/adjust Codecov config only if it matches the enforced policy.

**Acceptance criteria:**
- Required build/typecheck jobs run in main CI.
- Aggregate CI cannot pass when required jobs are cancelled/skipped.
- Mandatory security scans block merges on configured severity/policy.
- Chaos tests run in CI and no longer encode broken fencing semantics.
- Coverage thresholds protect critical security/runtime paths.

**Primary tests/checks:**
- Workflow lint/review and dry-run where possible.
- `pnpm build`, `pnpm typecheck`, `pnpm lint`, focused Vitest suites.
- Chaos suite with `CHAOS_TESTS=1`.
- Coverage run verifying thresholds.

### Phase 6: Documentation, ADRs, and debt cleanup

**Covers:** P3-01, P3-02, P3-03, P3-04, P3-05, P3-06

**Goal:** Make documentation match the real trust boundaries and maintenance workflows.

**Changes:**
- Update docs to match implementation.
  - `README.md`, `INSTALLATION.md`, `CONTRIBUTING.md`, `SECURITY.md`, `AGENTS.md`, root and affected folder codemaps.
  - Replace ESLint references with oxlint/tsgolint.
  - Document worker IPC as parent-mediated RPC, not Unix socket.
  - Distinguish configured/requested vs enforced resource limits.
  - Distinguish built-in source/artifact verification from installed signed-archive verification.
- Add/update ADRs.
  - New ADR for the actual sandbox boundary and deployment prerequisites.
  - New ADR for production artifact integrity model.
  - New ADR or superseding update for atomic leader lease/fencing.
  - Supersede or correct ADR 0004 statements that no longer match reality.
- Refresh threat model.
  - Mark previously claimed mitigations as planned until implemented.
  - Re-rate residual risk after controls land.
- Regenerate technical debt report.
  - Fix `scripts/generate-technical-debt-report.ts` type issues.
  - Regenerate report only after code/test baseline is accurate.

**Acceptance criteria:**
- Docs do not claim controls that are not enforced.
- ADR/threat-model status matches code and tests.
- Technical debt report generation passes typecheck and reflects current test inventory.

## Implementation Order and Dependencies

1. Phase 0 first: blocks obvious production misuse.
2. Phase 1 next: establishes trustworthy bytes before lifecycle hardening.
3. Phase 2 before enabling third-party plugins: required for real sandbox/RPC safety.
4. Phase 3 in parallel with late Phase 1/Phase 2 work only where files do not conflict: gateway lease model is independent but high risk.
5. Phase 4 after Phase 1 and Phase 2 contracts are stable: lifecycle depends on verified manifests, stable IDs, and authoritative worker RPC.
6. Phase 5 throughout, but enforce build/typecheck/chaos/coverage gates only after baseline fixes land.
7. Phase 6 as part of each phase exit; do not defer security-critical doc corrections.

## Verification Gates

Run the smallest relevant set during implementation, then run full required gates before completion of each phase.

| Change | Required verification |
|---|---|
| Plugin verification/startup/queue auth | `pnpm lint`, `pnpm typecheck` (or record baseline blocker), `pnpm build`, focused Vitest for manifest/downloader/startup/processCommand/worker |
| Built-in or installed plugin integrity | `pnpm lint`, `pnpm build`, focused Vitest for manifest/loader/downloader/installer/pluginManager, manifest generation check |
| Worker sandbox/RPC/lifecycle | `pnpm lint`, `pnpm build`, focused Vitest for workerHost/workerChild/WorkerPluginProxy/PluginManager/CommandSync, real child-process integration tests |
| Gateway leader/fencing | `pnpm lint`, `pnpm build`, focused Vitest for leader/fencing/chaos/integration; `CHAOS_TESTS=1` for chaos suite |
| Redis/DB hardening | `pnpm lint`, `pnpm build`, focused Vitest for config/redis/db/startup; SQLite POSIX permission tests |
| CI/workflows | workflow review, `pnpm build`, `pnpm typecheck`, `pnpm lint`, targeted tests; confirm aggregate gate behavior |
| Docs/ADRs/codemaps | markdown/link consistency review, command/path verification against code |

**Do not weaken tests.** Existing tests that encode unsafe behavior must be rewritten to assert the safe behavior.

## Mandatory Acceptance Suite

Before declaring third-party plugins or multi-instance leadership hardened:

- Production override cannot bypass verification in startup, manifest checks, or install paths.
- Real plugin child process cannot read queue/capability infrastructure secrets.
- Child-side capability mutation and forged IPC cannot execute unauthorized host operations.
- All supported host RPC operations succeed when authorized and fail safely when denied/malformed/timed out.
- Plugin code cannot access unauthorized filesystem/network resources; CPU/memory limits are enforced before import.
- Modified built-in artifacts, modified installed files, and extra unsigned archive files are rejected.
- Worker-backed commands/events execute through the worker boundary and are removed/blocked when disabled or uninstalled.
- Command reconciliation preserves unrelated plugins.
- Disable/re-enable/restart preserves durable state; intentional stops do not count as crashes; crash recovery restores service.
- Stale leaders cannot renew/overwrite; failed contenders do not advance tokens; lease loss demotes gateway.
- Unsigned/missing-secret/malformed/future/stale queue jobs are rejected.
- DNS rebinding, path traversal, Redis ACL/TLS, SQLite permission, and dependency-order regressions are covered.
- Cancelled/skipped required CI jobs fail aggregate CI.

## Notes For Implementers

- Do not fix P1-03 by importing `data/plugins` directly in the queue worker; that bypasses the sandbox.
- Do not fix P1-10 by merely copying the fallback secret into the child; remove secret-sharing from the child boundary.
- Do not fix P0-07/P1-12 by tweaking the existing `SET NX PX` heartbeat; replace with atomic owner+token lease operations.
- Do not treat `PluginInstaller.ts` as the only install path; verify whether it is dead code and either remove it or bring it under the same invariants.
- Do not claim sandboxing is effective until containment is active before import and verified by tests.
- Keep third-party plugins disabled in production until Phase 2 isolation is proven.
