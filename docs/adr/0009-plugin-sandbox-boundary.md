# 0009: Plugin Sandbox Boundary and Deployment Prerequisites

- Status: Accepted
- Date: 2026-12-15
- Deciders: Apollo maintainers
- Supersedes: parts of [0004](0004-plugin-sandbox-manifest-verification.md)

## Context

ADR 0004 described a Unix-socket sandbox model and stronger isolation than the code actually enforced. Security review and remediation (Phases 0-4) required the docs to match the real boundary.

Current implementation facts:

- Third-party plugin code is loaded in a separate Node.js child process (`src/core/worker/workerHost.ts`, `workerChild.ts`).
- Worker IPC is parent-mediated request/response RPC over Node child-process messaging (`process.send`/`child.send`) with correlation IDs and timeouts. It is not a Unix socket RPC protocol.
- The host is authoritative for privileged operations (`api:sendMessage`, `api:getOwnConfig`, `api:setOwnConfig`, `api:commandReply`, `api:i18n`) via allowlist + zod schema validation + plugin/worker binding (`src/core/worker/hostCallDispatcher.ts`).
- Worker child processes do not receive queue/capability infrastructure secrets as a generic host-secret boundary; host-side dispatch performs authorized actions.
- Resource limits are configured/requested (`memoryMB`/`cpuPercent`/Node max-old-space-size, optional cgroup helpers) but are not, by themselves, proof of OS-enforced containment.
- Sandbox backend selection is fail-closed (`src/core/worker/sandboxBackend.ts`): default `none` blocks third-party worker startup. `bwrap` provides OS-enforced Linux isolation (mount/pid/ipc/uts namespaces, read-only root remount, masked `.env*`/`data/`, optional network namespace isolation) and is probed before use. `process` is explicit local non-production opt-in only with `APOLLO_WORKER_SANDBOX=process` and `ALLOW_UNSAFE_WORKER_SANDBOX=1`. Production also blocks third-party plugins unless explicitly enabled after isolation controls are verified.

## Decision

- Treat the current boundary as **process-isolated, host-authoritative RPC with fail-closed enablement**, not as a complete OS sandbox.
- Keep third-party plugins disabled/fail-closed in production until a real OS-enforced launcher/backend (namespace/seccomp/container or equivalent) is implemented and proven by containment tests.
- Require deployment prerequisites before enabling third-party plugins: verified install artifacts, explicit sandbox backend, no host-secret exposure to workers, and tested RPC deny/timeout/malformed-input behavior.

## Consequences

- Documentation must not claim Unix-socket worker IPC or proven OS sandbox containment.
- Security/runtime changes must preserve host-side RPC validation and fail-closed sandbox selection.
- Enabling third-party plugins in production requires an explicit follow-up implementation and evidence, not config-only bypass.
