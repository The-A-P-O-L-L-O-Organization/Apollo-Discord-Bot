# src/core/worker

## Responsibility
Runs installed third-party plugins in child processes with host-authoritative RPC. Enforces fail-closed sandbox backend selection, minimal bwrap mounts, and capability-checked host calls.

## Design
- `workerHost.ts`: spawns worker child (bwrap or explicit dev process backend), verifies install record, applies resource limits, routes host RPC calls via dispatcher, tracks crashes/ready state.
- `workerChild.ts`: loads plugin inside worker, handles lifecycle/command/event RPC, validates command payload shape, proxies allowed host calls.
- `sandboxBackend.ts`: resolves backend (`none`/`process`/`bwrap`/`auto`), probes bwrap, rejects missing network namespace isolation (no silent downgrade) except explicit non-production override.
- `sandboxLauncher.ts`: builds bwrap args with minimal read-only mounts (no host root bind), unshares pid/ipc/uts/net, tmpfs scratch, and runs node worker child (optionally via sandbox-helper).
- `hostCallDispatcher.ts` + `rpc-schemas.ts`: zod-validated capability-checked host call methods (`api:sendMessage`, `api:getOwnConfig`, `api:setOwnConfig`, `api:commandReply`, `api:i18n`).
- `hostCallDeps.ts`: shared factory for narrow host-call dependency wiring used by PluginManager and queue worker execution.
- `cgroupManager.ts`: best-effort cgroup v2 setup/attach/cleanup; host policy decides fail-closed vs degraded.
- `sandbox-helper.c`: applies no_new_privs, seccomp filter, and Landlock before exec.

## Flow
Host verifies plugin record -> resolves sandbox backend -> launches worker child -> child announces ready -> host sends lifecycle/command RPC -> child requests host calls through validated dispatcher -> host returns bounded responses.

## Integration
Used by `src/core/PluginManager.ts` (gateway-side) and `src/queue/jobs/processCommand.ts` (queue worker command execution). Plugin install integrity comes from `src/core/pluginInstallRecord.ts`.
