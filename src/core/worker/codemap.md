# src/core/worker/codemap.md

## Responsibility
Runs third-party plugins in forked child processes with host-authoritative RPC, crash supervision, and zod-validated message boundaries.

## Files

| File | Purpose |
|------|---------|
| `workerHost.ts` | Forks/supervises child processes, enforces sandbox backend selection, routes host calls |
| `workerChild.ts` | Child entry loading plugin code and handling lifecycle/command/event RPC |
| `rpc.ts` | Message helpers with correlation ids and oversize payload guard |
| `rpc-schemas.ts` | Zod RPC request/response schemas with validators |
| `pluginManifest.ts` | Parses/validates plugin manifest capabilities and dependencies |
| `hostCallDispatcher.ts` | Host-side allowlisted capability dispatch with zod payload validation |
| `sandboxBackend.ts` | Fail-closed sandbox backend selection (`none`/explicit local `process`) |

## Design
- `workerHost.ts`: owns worker state, crash/backoff/disable policy, install-record verification before start, sandbox backend check (`resolveSandboxBackend`), and host-call dispatch (`dispatchHostCall`) for child `host:call` requests. No queue/capability infrastructure secrets are passed to the child as a generic secret boundary.
- `workerChild.ts`: loads plugin in child process, exposes capability-checked host-call proxy to plugin code, routes lifecycle/command RPC. Capabilities granted to child are an allowlist contract; host remains authoritative for privileged operations.
- `hostCallDispatcher.ts`: allowlists supported host calls (`api:sendMessage`, `api:getOwnConfig`, `api:setOwnConfig`, `api:commandReply`, `api:i18n`) and validates payloads with zod before executing handlers.
- `sandboxBackend.ts`: fail-closed. Default `none` blocks third-party worker startup. `process` is only allowed for explicit local non-production opt-in (`APOLLO_WORKER_SANDBOX=process` + `ALLOW_UNSAFE_WORKER_SANDBOX=1`).
- Resource limits (`memoryMB`/`cpuPercent`/Node max-old-space-size, optional cgroup helpers) are configured/requested limits, not proof of OS-enforced containment.

## Flow
1. `PluginManager` calls `WorkerHost.startPlugin` with plugin id, dir, and manifest.
2. Host verifies install record, resolves sandbox backend (fail-closed), forks `workerChild` with selected exec/env settings.
3. Child loads plugin and handles lifecycle/command RPC requests.
4. Privileged plugin operations are sent as `host:call` RPC to host; host validates capability + schema + binding, executes, returns result.
5. Intentional stops are ignored for crash counting; real crashes use backoff/disable policy.

## Integration
- Consumed by `src/core/PluginManager.ts` and `src/core/WorkerPluginProxy.ts` for installed third-party plugins.
- Depends on `node:child_process`, `zod`, `src/utils/logger.ts`, `src/utils/securityLog.ts`, `src/core/pluginInstallRecord.ts`.
- Built-in plugins run in-process; third-party plugins are blocked in production unless explicitly enabled after isolation controls are verified.
