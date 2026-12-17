# Sandbox, Worker Host, and Fencing Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the remaining sandbox escape-surface, worker host-call, plugin lifecycle, interaction-serialization, and leader-fencing gaps identified in the 2026-12-16 security review so third-party worker plugins run with a minimal host view, queue-worker command execution has working host APIs, plugin capability routing is correct on initial load, and gateway leadership fails closed on lease uncertainty.

**Architecture:** Keep the existing child-process + bwrap + sandbox-helper model, but tighten it to a minimal read-only mount set and mandatory network isolation for production third-party plugins. Unify worker host-call dependency wiring behind a small shared factory used by both gateway PluginManager and queue worker. Make worker activation/capability-index registration idempotent and shared across load/enable/restart paths. Introduce one canonical serialized interaction payload for both direct and queued worker command execution. Make Redis leader fencing fail closed by tracking confirmed renewal deadlines.

**Tech Stack:** TypeScript (Node.js 22+, ESM), discord.js v14, BullMQ/ioredis, Vitest, pino, existing worker RPC (`src/core/worker/rpc.ts`), bwrap, C sandbox helper (`src/core/worker/sandbox-helper.c`).

**Spec:** User-provided security review findings (2026-12-16): Finding 1-6 plus P2 items (cgroup attach/limits, Landlock fallback, seccomp arch, worker command lifecycle, install-record protection, restart behavior).

## Global Constraints

- Strict TypeScript ESM. Relative imports keep `.js` suffix. Use `import type` for type-only imports.
- No `any` in `src/`; no floating promises; 4-space indentation, single quotes, semicolons, no trailing commas, `eqeqeq`, `curly: all`.
- No emojis in source/tests/docs/commit messages. No code comments unless explicitly requested.
- Use pino structured loggers (`src/utils/logger.ts`), never console. User-facing errors must be safe summaries.
- Validate untrusted inputs (Discord, queue payloads, RPC, plugin files/manifests, paths, env/config). Bound timeouts/retries.
- Keep queue payloads serializable/minimal. Do not weaken capability checks, verification, idempotency, or audit logging.
- pnpm only. Tests under `tests/**/*.test.ts`. Use isolated temp DB/filesystem fixtures; never touch real runtime data.
- Third-party plugin production posture remains fail-closed (`ENABLE_THIRD_PARTY_PLUGINS`, sandbox backend selection, install verification).

## Review Focus

| Area | Expected behavior | Test location |
|------|-------------------|---------------|
| Sandbox filesystem surface | Worker cannot read host secrets outside explicitly mounted runtime paths; no full-host `/` bind | `tests/core/worker/sandboxLauncher.test.ts`, `tests/core/worker/sandboxBackend.test.ts`, Linux integration smoke (manual/CI-gated) |
| Network isolation | Production/auto bwrap does not silently downgrade to net-available sandbox; missing netns is a hard reject unless explicit dev-only unsafe mode is selected | `tests/core/worker/sandboxBackend.test.ts`, `tests/core/worker/workerHost.test.ts` |
| Queue worker host APIs | Plugin commands executed through real queue worker path can use granted host calls (`api:sendMessage/getOwnConfig/setOwnConfig/commandReply/i18n`) with safe errors when unavailable | `tests/queue/processCommand.workerPlugin.test.ts`, `tests/core/worker/workerHost.test.ts` |
| Capability index lifecycle | Installed plugin loaded/enabled/restarted receives capability-index registration; disable/unload/restart-failure cleanup removes registrations exactly once | `tests/core/PluginManager.workerCapabilities.test.ts` |
| Interaction payload | Direct and queue worker command execution use the same plain validated serialized interaction shape; no live Discord.js object crosses IPC | `tests/core/WorkerPluginProxy.test.ts`, `tests/queue/processCommand.workerPlugin.test.ts` |
| Leader fencing fail-closed | Redis heartbeat error/outage causes lease loss before/at TTL deadline; leader-only work stops; no silent dual-leader window after renewal proof expires | `tests/gateway/fencing.test.ts`, Redis integration test |
| Resource limits/restarts | Cgroup setup/attach failures are observable and policy-driven; restart loop has bounded policy/telemetry | `tests/core/worker/cgroupManager.test.ts`, `tests/core/worker/workerHost.test.ts`, `tests/core/PluginManager.restartPolicy.test.ts` |

## Verification Gates (run before completion of relevant tasks)

- TypeScript/runtime code: `pnpm lint`, `pnpm typecheck`, relevant `pnpm vitest run <path>` files.
- Queue/worker/gateway/scheduler: queue + worker + gateway tests; integration tests for changed cross-process paths.
- Security-relevant changes: tests for validation, authz/capability checks, path containment, safe errors, and fail-closed behavior.
- Docs/plans touched: markdown consistency/link sanity check.

---
### Task 1: Enforce Minimal Sandbox Filesystem and Mandatory Network Isolation (Findings 1, 6)

**Files:**
- Modify: `src/core/worker/sandboxBackend.ts`
- Modify: `src/core/worker/sandboxLauncher.ts`
- Modify: `src/core/worker/workerHost.ts`
- Modify: `src/core/worker/sandbox-helper.c` (only if Landlock policy changes are needed for the new mount model)
- Test: `tests/core/worker/sandboxBackend.test.ts`
- Test: `tests/core/worker/sandboxLauncher.test.ts`
- Test: `tests/core/worker/workerHost.test.ts`
- Doc: `SECURITY.md`, `INSTALLATION.md`, `src/core/worker/codemap.md` (or relevant codemap), root `codemap.md` if behavior/constraints change

**Interfaces:**
- `probeBwrap()` returns network isolation capability; backend selection must not treat "bwrap without netns" as production-acceptable.
- `buildBwrapArgs()`/launcher receives an explicit, validated mount plan (no host-root bind).
- `WorkerHost.startPlugin()` passes sandbox policy (including required network isolation) and fails closed on weak backend.

- [ ] **Step 1: Write failing backend tests for network-isolation downgrade**

Add/adjust tests in `tests/core/worker/sandboxBackend.test.ts`:
```ts
it('rejects bwrap backend when network namespace isolation is unavailable in production', () => {
    // probeBwrap returns ok:true, details.networkIsolation:false
    // NODE_ENV=production, APOLLO_WORKER_SANDBOX=bwrap
    // expect allowed:false / reason mentions network isolation
});

it('rejects auto backend when only non-network-isolated bwrap is available in production', () => {
    // expect allowed:false, backend:none/bwrap as appropriate, no silent downgrade
});

it('allows non-network-isolated bwrap only with explicit local unsafe override in development', () => {
    // requires explicit env flag name decided in implementation; default remains reject
});
```

- [ ] **Step 2: Run focused test to confirm failure**

Run: `pnpm vitest run tests/core/worker/sandboxBackend.test.ts`
Expected: FAIL because current backend accepts netns-less bwrap.

- [ ] **Step 3: Implement fail-closed network isolation policy**

In `src/core/worker/sandboxBackend.ts`:
- Make `probeBwrap()` report `networkIsolation` precisely.
- In `resolveSandboxBackend()`, reject `bwrap`/`auto` when `networkIsolation !== true` for production third-party plugin execution (minimum: `NODE_ENV === 'production'`; also consider `options.isThirdParty` and explicit unsafe-dev override).
- Do not silently downgrade from isolated to non-isolated. Return a reason that names missing network namespace isolation.
- Keep `APOLLO_WORKER_SANDBOX=process` dev-only behavior unchanged.

- [ ] **Step 4: Write failing launcher tests for minimal filesystem view**

Add tests in `tests/core/worker/sandboxLauncher.test.ts`:
```ts
it('does not bind the host root filesystem', () => {
    const args = buildBwrapArgs(opts);
    expect(args).not.toContain('/');
    // no ['--ro-bind','/','/'] pair
});

it('binds only required runtime paths and plugin path read-only', () => {
    const args = buildBwrapArgs(opts);
    expect(args).toContain('--ro-bind');
    expect(args).toContain(real(process.execPath));
    expect(args).toContain(real(opts.pluginDir));
    expect(args).toContain(real(opts.workerChildPath));
});

it('does not expose sensitive host paths by default', () => {
    // assert no bind for process.env.HOME, cwd/.git, cwd/data (except pluginDir handled explicitly), arbitrary host dirs
});

it('always includes --unshare-net when networkIsolation is required', () => {
    const args = buildBwrapArgs({ ...opts, networkIsolation: true });
    expect(args).toContain('--unshare-net');
});
```

- [ ] **Step 5: Run focused test to confirm failure**

Run: `pnpm vitest run tests/core/worker/sandboxLauncher.test.ts`
Expected: FAIL because current args include `--ro-bind / /`.

- [ ] **Step 6: Implement minimal mount plan**

In `src/core/worker/sandboxLauncher.ts`:
- Replace host-root bind with an explicit allowlist mount builder.
- Mount read-only only what is required:
  - resolved Node executable path (and its real directory / required runtime lib dirs as discovered);
  - resolved worker child entry (`workerChild.js/ts`) and its required runtime files (dist/src layout as needed);
  - resolved plugin directory;
  - sandbox helper binary when used;
  - minimal system library/device paths required by Node on supported Linux targets (`/usr`, `/lib`, `/lib64` only as required; prefer narrowest set that passes smoke tests).
  - `/proc`, `/dev` (or bwrap defaults) and tmpfs `/tmp`, `/var/tmp`.
- Do not mount host home, repo root secrets, `/var/run/docker.sock`, or unrelated host paths.
- Keep `--die-with-parent`, `--new-session`, pid/ipc/uts unshare, and `--unshare-net` mandatory when policy requires network isolation.
- Preserve path containment checks using realpath before binding.

- [ ] **Step 7: Align sandbox-helper/Landlock policy with the new model**

In `src/core/worker/sandbox-helper.c` and related tests/build:
- Re-evaluate Landlock rules after removing full-host root mount. If Landlock keeps `/` RO rule, document/justify why this is safe given bwrap mount namespace; otherwise narrow rule set to mounted runtime roots + `/tmp`.
- Keep seccomp/no_new_privs hard fail.
- Keep Landlock-unavailable behavior explicit (log/telemetry) and decide policy: either fail closed on production third-party plugins or mark backend as degraded/non-enforced. Do not claim equivalent isolation.

- [ ] **Step 8: Add workerHost wiring/policy tests**

In `tests/core/worker/workerHost.test.ts`:
- Assert worker start rejects when backend reports missing required network isolation.
- Assert launcher receives `networkIsolation: true` for normal production/auto bwrap path.

- [ ] **Step 9: Run focused verification**

Run:
- `pnpm vitest run tests/core/worker/sandboxBackend.test.ts tests/core/worker/sandboxLauncher.test.ts tests/core/worker/workerHost.test.ts`
- `pnpm typecheck`
Expected: PASS.

- [ ] **Step 10: Add/adjust sandbox smoke verification note**

Document a Linux smoke check (local/CI-gated) proving:
- plugin worker starts under bwrap;
- worker cannot read a known host secret path outside mounted allowlist;
- network access is unavailable when isolation is required.
Do not weaken existing production fail-closed defaults.

---
### Task 2: Provide Host-Call Dependencies to Queue Worker Plugin Execution (Finding 2)

**Files:**
- Modify: `src/queue/jobs/processCommand.ts`
- Modify: `src/core/worker/workerHost.ts` (only if helper API needed)
- Create/Modify: `src/core/worker/hostCallDeps.ts` (shared narrow dependency builder) or equivalent existing module
- Modify: `src/core/PluginManager.ts` (reuse shared builder where appropriate)
- Test: `tests/queue/processCommand.workerPlugin.test.ts`
- Test: `tests/core/worker/hostCallDispatcher.test.ts` (if payload/handler coverage gaps exist)
- Test: `tests/core/PluginManager.*worker*.test.ts` as needed

**Interfaces:**
- Shared builder returns only supported host-call handlers (`api:sendMessage`, `api:getOwnConfig`, `api:setOwnConfig`, `api:commandReply`, `api:i18n`) with explicit runtime dependencies.
- Queue worker configures `WorkerHost` with these deps before servicing plugin commands.
- No full PluginManager copy into queue worker.

- [ ] **Step 1: Write failing queue-worker integration/unit test**

Add a test that executes a worker plugin command through `executeWorkerPluginCommand()` / processCommand path and asserts host calls succeed:
```ts
it('services worker plugin host API calls in queue worker execution path', async () => {
    // arrange workerHost with real dispatcher deps (or mock send/config/i18n services)
    // run executeWorkerPluginCommand() for a plugin command that invokes api:getOwnConfig/api:i18n/api:commandReply
    // expect ok result, not "Host call handler unavailable"
});
```

- [ ] **Step 2: Run focused test to confirm failure**

Run: `pnpm vitest run tests/queue/processCommand.workerPlugin.test.ts`
Expected: FAIL with `Host call handler unavailable`.

- [ ] **Step 3: Extract narrow shared host-call dependency factory**

Create a small module (for example `src/core/worker/hostCallDeps.ts`) that builds `HostCallHandlerDeps` from explicit inputs:
- message send function/channel lookup abstraction;
- plugin config read/write functions;
- command reply function (queue-safe variant);
- i18n translate function.
Keep handlers narrowly scoped and validate inputs (already schema-validated in dispatcher; keep runtime checks for IDs/content).

- [ ] **Step 4: Wire queue worker host to use factory**

In `src/queue/jobs/processCommand.ts`:
- Replace bare `new WorkerHost()` with lazy initialization that configures deps.
- Ensure deps work in worker process context (no Discord.js interaction object assumptions beyond serialized payload; use REST/channel/i18n/config services available to worker role).
- Keep per-command worker lifecycle deliberate; do not broaden capabilities.

- [ ] **Step 5: Reuse factory in PluginManager**

In `src/core/PluginManager.ts`:
- Reuse the shared builder (or equivalent shared pieces) to avoid drift between gateway and queue-worker host-call behavior.
- Preserve existing capability names and payload schemas.

- [ ] **Step 6: Add coverage for each permitted host call**

Add/extend tests to exercise every permitted method over the worker RPC path:
- `api:sendMessage`
- `api:getOwnConfig`
- `api:setOwnConfig`
- `api:commandReply`
- `api:i18n`
Include denied-capability and invalid-payload cases (safe errors).

- [ ] **Step 7: Run focused verification**

Run:
- `pnpm vitest run tests/queue/processCommand.workerPlugin.test.ts tests/core/worker/hostCallDispatcher.test.ts tests/core/worker/workerHost.test.ts`
- `pnpm typecheck`
Expected: PASS.

---
### Task 3: Fix Installed Plugin Capability-Index Registration Lifecycle (Finding 3)

**Files:**
- Modify: `src/core/PluginManager.ts`
- Modify: `src/core/worker/WorkerPluginProxy.ts` (only if active-state metadata is needed)
- Test: `tests/core/PluginManager.workerCapabilities.test.ts`
- Test: `tests/core/PluginManager.lifecycle.test.ts` (or nearest existing lifecycle tests)
- Test: `tests/index.*` / event-forwarding tests if present; otherwise add focused unit coverage around PluginManager/index wiring

**Interfaces:**
- One shared internal method manages capability-index add/remove for installed worker plugins.
- Activation paths (`loadInstalledPlugin`, `enablePlugin`, restart/reload reactivation) all register capabilities when worker becomes active.
- Disable/unload/terminate cleanup removes capabilities and command registrations idempotently.

- [ ] **Step 1: Write failing regression test for initial load**

Add test in `tests/core/PluginManager.workerCapabilities.test.ts`:
```ts
it('registers capability index when an installed plugin is loaded initially', async () => {
    // loadInstalledPlugin() path only (no explicit enablePlugin() after)
    // emit/inspect forwarded capability lookup
    expect(pluginManager._capabilityIndex.get('events:messageCreate')?.has('my-plugin')).toBe(true);
});
```

- [ ] **Step 2: Run focused test to confirm failure**

Run: `pnpm vitest run tests/core/PluginManager.workerCapabilities.test.ts`
Expected: FAIL because initial load does not register capabilities.

- [ ] **Step 3: Extract shared capability-index sync helpers**

In `src/core/PluginManager.ts`:
- Add private helpers such as `registerWorkerCapabilities(pluginId, granted)` and `unregisterWorkerCapabilities(pluginId, granted?)`.
- Ensure helpers are idempotent (Set-based, safe when called twice).
- Centralize index mutation (no duplicate loops).

- [ ] **Step 4: Call registration on every activation path**

Update activation flows:
- `loadInstalledPlugin()`: register granted capabilities after worker is ready/active and command registration is complete.
- `enablePlugin()` installed-plugin branch: use same helper (keep idempotent).
- Any restart/reload path that recreates worker/proxy: re-register based on current worker grants.

- [ ] **Step 5: Ensure cleanup on disable/unload/restart failure**

Update cleanup flows:
- `disablePlugin()`: unregister capabilities via helper.
- `unloadPlugin()` / uninstall / worker replacement: unregister stale grants before deleting worker/proxy references.
- On failed restart/reactivation, avoid leaving stale index entries for dead workers.

- [ ] **Step 6: Add lifecycle regression tests**

Cover:
- initial installed load registers capabilities;
- explicit enable after load does not duplicate;
- disable removes capabilities;
- reload/restart re-registers new active worker;
- event forwarding path (`_capabilityIndex.get`) sees loaded installed plugin.

- [ ] **Step 7: Run focused verification**

Run:
- `pnpm vitest run tests/core/PluginManager.workerCapabilities.test.ts tests/core/PluginManager*.test.ts`
- `pnpm typecheck`
Expected: PASS.

---
### Task 4: Canonicalize Worker Command Interaction Payloads (Finding 4)

**Files:**
- Create/Modify: `src/queue/serializeInteraction.ts` (or new shared serializer module used by both paths)
- Modify: `src/core/PluginManager.ts`
- Modify: `src/core/WorkerPluginProxy.ts`
- Modify: `src/queue/jobs/processCommand.ts`
- Modify: `src/core/worker/workerChild.ts` / plugin command handler contract as needed
- Test: `tests/core/WorkerPluginProxy.test.ts`
- Test: `tests/queue/serializeInteraction.test.ts`
- Test: `tests/queue/processCommand.workerPlugin.test.ts`

**Interfaces:**
- One canonical `SerializedWorkerInteraction` (plain JSON-safe object) used by direct execution and queue execution.
- Worker command RPC payload is `{ command: string; interaction: SerializedWorkerInteraction }`.
- No live Discord.js interaction object is sent over child-process IPC.

- [ ] **Step 1: Write failing direct-execution serialization test**

Add test in `tests/core/WorkerPluginProxy.test.ts`:
```ts
it('sends a plain serialized interaction payload for command execution', async () => {
    // pass a fake Discord interaction-like object with methods/circular refs
    // assert host.send receives JSON-safe plain payload with expected fields
    // assert no raw interaction object reference is forwarded
});
```

- [ ] **Step 2: Run focused test to confirm failure**

Run: `pnpm vitest run tests/core/WorkerPluginProxy.test.ts`
Expected: FAIL because current proxy forwards raw interaction.

- [ ] **Step 3: Define canonical serialized interaction shape**

Implement/extend serializer (shared module) to produce a plain payload containing only required fields, e.g.:
- `id`, `commandName`, `guildId`, `channelId`, `userId`
- `locale`/`guildLocale` as available
- minimal `options` data needed by worker commands
- any explicit reply/response metadata required by host-call reply path
Validate/sanitize fields (snowflakes/strings) and drop functions/circular objects.

- [ ] **Step 4: Use serializer in direct command path**

In `PluginManager.registerWorkerCommands()` / `WorkerPluginProxy.executeCommand()`:
- Serialize interaction before RPC.
- Keep method signature ergonomic at call site but do not pass raw object to worker.
- Ensure queued and direct paths call the same serializer.

- [ ] **Step 5: Use same serializer in queue worker path**

In `processCommand.ts`:
- Replace ad-hoc interaction object construction with canonical serializer output.
- Keep queue payload minimal and validated on worker side.

- [ ] **Step 6: Validate worker-side payload handling**

In worker child/command handling:
- Validate payload shape before dispatching to plugin command handler.
- Return safe structured error for invalid payloads.

- [ ] **Step 7: Run focused verification**

Run:
- `pnpm vitest run tests/core/WorkerPluginProxy.test.ts tests/queue/serializeInteraction.test.ts tests/queue/processCommand.workerPlugin.test.ts`
- `pnpm typecheck`
Expected: PASS.

---
### Task 5: Make Leader Fencing Fail Closed on Heartbeat Uncertainty (Finding 5)

**Files:**
- Modify: `src/gateway/fencing.ts`
- Modify: `src/gateway/leader.ts` (ensure lost-lease callback stops leader-only work cleanly)
- Modify: `src/index.ts` / gateway scheduler startup paths only if needed for demotion handling
- Test: `tests/gateway/fencing.test.ts`
- Test: `tests/gateway/leader.test.ts` (or nearest existing leader tests)
- Integration test (Redis): `tests/integration/gateway-fencing-redis.test.ts` (new, gated when Redis available)

**Interfaces:**
- Fencing manager tracks `lastSuccessfulRenewalAt` (or equivalent deadline) for active lease.
- Heartbeat errors do not keep leadership alive past TTL-derived safety deadline.
- On uncertainty/loss: mark lost, stop heartbeat, invoke `onLost`, and expose lost state to leader loop.

- [ ] **Step 1: Write failing unit tests for heartbeat failure window**

Add tests in `tests/gateway/fencing.test.ts`:
```ts
it('marks lease lost when heartbeat errors exceed renewal deadline', async () => {
    // acquire lease, force redis eval/evalsha to throw
    // advance timers past deadline (< ttl but beyond safe renewal window)
    // expect isLost() true and onLost called once
});

it('does not demote on a transient error when a later heartbeat succeeds before deadline', async () => {
    // one failure, then success, before deadline
    // expect lease still owned
});
```

- [ ] **Step 2: Run focused test to confirm failure**

Run: `pnpm vitest run tests/gateway/fencing.test.ts`
Expected: FAIL because current catch block only logs.

- [ ] **Step 3: Implement renewal deadline tracking**

In `src/gateway/fencing.ts`:
- Record last successful acquire/heartbeat timestamp.
- Compute a fail-closed deadline from `ttlMs` (for example `lastSuccessfulRenewalAt + ttlMs - safetyMargin`, with bounded safety margin; never exceed TTL).
- On heartbeat exception, check deadline; if expired/unsafe, mark lost, stop heartbeat, call `onLost` once.
- On success, refresh last successful timestamp.
- Ensure timer/refresh races cannot call `onLost` multiple times.

- [ ] **Step 4: Ensure leader demotion path stops leader-only work**

In `src/gateway/leader.ts` (and any scheduler startup integration):
- Confirm `onLost` triggers full leader demotion (stop heartbeat already done, release/close as safe, stop schedulers/gateway leadership duties).
- Make demotion idempotent and observable via structured logs/metrics.

- [ ] **Step 5: Add Redis outage/recovery integration coverage**

Add integration test gated by Redis availability:
- start two leader contenders with short TTL;
- make Redis unavailable for contender A after acquisition;
- assert A loses leadership before/at deadline and B can acquire after expiry;
- restore Redis and assert no split-brain leader-only action in test harness.

- [ ] **Step 6: Run focused verification**

Run:
- `pnpm vitest run tests/gateway/fencing.test.ts tests/gateway/leader.test.ts`
- Redis-gated integration test command used by repo conventions (document command in PR/notes if gated)
- `pnpm typecheck`
Expected: PASS (integration skipped only when Redis unavailable).

---
### Task 6: Address P2 Hardening Items (Resource Limits, Seccomp/Landlock Policy, Lifecycle, Install Record, Restart Policy)

**Files:**
- Modify: `src/core/worker/cgroupManager.ts`
- Modify: `src/core/worker/workerHost.ts`
- Modify: `src/core/worker/sandboxBackend.ts`
- Modify: `src/core/worker/sandbox-helper.c`
- Modify: `src/queue/jobs/processCommand.ts`
- Modify: `src/core/pluginInstallRecord.ts` and/or install/download flow (`src/core/pluginDownloader.ts`, `PluginManager.ts`) as needed
- Modify: `src/core/PluginManager.ts`
- Test: `tests/core/worker/cgroupManager.test.ts` (new)
- Test: `tests/core/worker/workerHost.test.ts`
- Test: `tests/core/PluginManager.restartPolicy.test.ts` (new)
- Test: `tests/core/pluginInstallRecord.test.ts` / installer tests

**Interfaces:**
- Cgroup setup/attach outcomes are explicit (`applied`, `unavailable`, `failed`) with logs/metrics; production policy is configurable but defaults to safe/observable behavior.
- Seccomp/Landlock policy is explicit per platform/backend; unsupported/degraded modes are surfaced, not silently equivalent.
- Queue worker command lifecycle is complete for plugin contract (`load`/`enable`/command/disable/unload as appropriate).
- Install record has tamper-evidence stronger than plain colocated JSON when feasible.
- Restart attempts are bounded and observable.

- [ ] **Step 1: Cgroup failures become observable/policy-driven**

- Add tests for setup/attach failure handling.
- In `workerHost.startPlugin()`, do not ignore attach result silently; log structured warning/error with plugin id and cgroup path.
- Decide policy: in production, fail closed when configured limits are required but cannot be applied; in dev, allow explicit degraded mode with clear warning/metric.
- Expose cgroup status in worker metadata/logs for operators.

- [ ] **Step 2: Make Landlock/seccomp policy explicit**

- For Landlock unavailable: keep runtime fallback only for explicitly allowed degraded mode; otherwise fail closed for third-party production plugins (or mark backend not enforced).
- For seccomp architecture handling: add architecture-aware behavior. At minimum, refuse to claim seccomp-enforced sandbox on unsupported architectures; prefer deny-by-default strategy where BPF allows.
- Add tests for backend/helper policy selection where feasible (unit tests around decision logic; helper behavior documented/smoke-tested on Linux CI).

- [ ] **Step 3: Fix queue worker command lifecycle**

- Update `executeWorkerPluginCommand()` to run plugin lifecycle in expected order (`lifecycle:load`, `lifecycle:enable`, `command:run`, then `lifecycle:disable`/`lifecycle:unload` as appropriate).
- Ensure lifecycle is idempotent and safe when worker is reused/cached in future changes.
- Add tests asserting lifecycle sequence.

- [ ] **Step 4: Harden install-record protection**

- Keep install record outside plugin payload but treat it as security-sensitive metadata.
- Add authenticated integrity (e.g. HMAC/signature using server-side secret/key material) or move verification source of truth to trusted store; at minimum detect tampering beyond colocated hash replacement.
- Ensure verification fails closed on missing/invalid auth metadata.
- Add tests for record tampering (hash replaced + files replaced).

- [ ] **Step 5: Bound worker restart loops**

- Add max restart attempts/window policy (configurable) in `PluginManager.scheduleWorkerRestart()`.
- On policy exhaustion, disable plugin, record security/operability event, emit metric/log, and stop rescheduling.
- Reset counters only after a healthy stability window.
- Add tests for repeated restart failure and for recovery after stable period.

- [ ] **Step 6: Run focused verification**

Run:
- `pnpm vitest run tests/core/worker/cgroupManager.test.ts tests/core/worker/workerHost.test.ts tests/core/PluginManager.restartPolicy.test.ts tests/core/pluginInstallRecord.test.ts tests/queue/processCommand.workerPlugin.test.ts`
- `pnpm typecheck`
Expected: PASS.

---
### Task 7: Documentation, Codemaps, and Final Verification

**Files:**
- Modify: `SECURITY.md`
- Modify: `INSTALLATION.md`
- Modify: `README.md` (only if operator-facing behavior/env vars changed)
- Modify: `CONTRIBUTING.md` (if dev/test workflow changed)
- Modify: `codemap.md`
- Modify: relevant folder codemaps (`src/core/codemap.md`, `src/core/worker/codemap.md` if present, `src/queue/codemap.md`, `src/gateway/codemap.md`, `tests/codemap.md` as applicable)

**Steps:**

- [ ] **Step 1: Update security/deployment docs**

Document:
- sandbox is minimal-mount + bwrap namespaces + seccomp (+ Landlock when available/enforced);
- network isolation is mandatory in production for third-party plugins (no silent downgrade);
- cgroup/resource-limit behavior and operator prerequisites;
- host-call boundary remains capability-checked and queue worker uses narrow deps;
- fencing fail-closed behavior on Redis heartbeat uncertainty.

- [ ] **Step 2: Update codemaps**

Update root and affected folder codemaps for any new modules/flow changes (host-call deps factory, interaction serializer, fencing deadline, sandbox mount planner).

- [ ] **Step 3: Run required verification gates**

Run minimal relevant gates, then broader as touched:
- `pnpm lint`
- `pnpm typecheck`
- `pnpm vitest run tests/core/worker/sandboxBackend.test.ts tests/core/worker/sandboxLauncher.test.ts tests/core/worker/workerHost.test.ts tests/core/WorkerPluginProxy.test.ts tests/core/PluginManager.workerCapabilities.test.ts tests/queue/processCommand.workerPlugin.test.ts tests/queue/serializeInteraction.test.ts tests/gateway/fencing.test.ts tests/gateway/leader.test.ts`
- any new P2 tests added
- Redis-gated integration test(s) when environment available

- [ ] **Step 4: Record residual risks**

If any item cannot be fully closed in one pass (e.g., OS-specific Landlock/seccomp/cgroup guarantees), record explicit residual risk and required operator/CI environment in the PR/plan notes. Do not describe sandbox as a complete security boundary unless filesystem exposure, network isolation, and limit enforcement are verified by tests/smoke checks.

## Done Criteria

- [ ] Finding 1: no host-root mount; sandbox receives only required runtime/plugin/temp paths; sensitive host paths not mounted.
- [ ] Finding 6: no silent no-netns downgrade; production third-party plugin sandbox requires network isolation.
- [ ] Finding 2: queue-worker plugin execution has working, capability-checked host-call deps; integration test covers real path.
- [ ] Finding 3: capability index registered on initial load/activation and cleaned on disable/unload/restart.
- [ ] Finding 4: both direct and queued worker command execution use canonical serialized interaction payload.
- [ ] Finding 5: heartbeat uncertainty causes fail-closed demotion before split-brain window.
- [ ] P2 items: cgroup failures observable/policy-driven; Landlock/seccomp policy explicit; lifecycle complete; install record tamper-evident/authenticated; restart loop bounded.
- [ ] Relevant docs/codemaps/tests updated and passing.
