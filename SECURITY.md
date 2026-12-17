# Security

## Reporting

Report suspected vulnerabilities privately. Do not open public issues or pull requests with exploit details.

## Third-party plugin worker sandbox

- Third-party plugins run in child processes with host-authoritative RPC capability checks.
- Sandbox backend selection is fail-closed. Production requires an OS-enforced backend (`APOLLO_WORKER_SANDBOX=bwrap` or `auto`) and blocks startup when no enforceable backend is available.
- The bwrap launcher uses a minimal read-only mount set (runtime binaries/libs needed for Node, worker runtime files, and the plugin directory). It does not bind the host root filesystem.
- bwrap workers run with separate PID/IPC/UTS namespaces and `--unshare-net`. Missing network namespace isolation is rejected (no silent downgrade). A local non-production override exists only for explicit debugging (`ALLOW_UNSAFE_WORKER_NO_NETNS=1`).
- The sandbox helper applies `no_new_privs` and a seccomp filter and attempts Landlock. The seccomp filter is fail-closed for unsupported architectures (x86_64 policy enforced by the bundled helper). Landlock unavailability fails closed unless `ALLOW_UNSAFE_WORKER_NO_LANDLOCK=1` is explicitly set for degraded mode; seccomp/namespace isolation do not make the sandbox a complete security boundary.
- Resource limits are requested via Node heap limits and cgroups when available. Production fails closed when configured cgroup limits cannot be applied.
- Install records are verified before worker start. When an install-record HMAC secret is configured (`PLUGIN_INSTALL_RECORD_SECRET`, or fallback secrets), records must carry a valid HMAC and tampered records are rejected.
- Queue-delivered and direct worker command execution use validated serialized interaction payloads (no live Discord.js objects over IPC). Queue payloads remain HMAC-signed and replay-protected.
