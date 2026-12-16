# 0010: Production Artifact Integrity Model

- Status: Accepted
- Date: 2026-12-15
- Deciders: Apollo maintainers
- Supersedes: parts of [0004](0004-plugin-sandbox-manifest-verification.md)

## Context

Third-party plugin installs previously had drift between archive verification and actual on-disk bytes. Production startup also allowed verification bypasses in some paths.

## Decision

- Built-in plugin source verification uses `plugin-manifest.json` (`scripts/generate-plugin-manifest.mjs`, `src/utils/manifest.ts`) and runs at startup; production fails closed on missing/invalid hashes.
- Installed third-party plugins are verified from signed/trusted archive bytes at install time (`src/core/pluginDownloader.ts`) and recorded in a per-plugin install record (`src/core/pluginInstallRecord.ts`).
- Runtime loading/reloading of installed plugins re-verifies on-disk files against the install record before worker start.
- `ALLOW_UNVERIFIED_PLUGINS` is not permitted in production; non-production bypasses are explicit and audited.
- Third-party plugin install/load is blocked in production unless explicitly enabled (`ENABLE_THIRD_PARTY_PLUGINS=1`) after isolation controls are verified.

## Consequences

- Install and runtime use the same integrity source for installed plugins (install record + verified archive metadata).
- Production cannot silently run unverified or tampered installed plugin bytes.
- Docs must distinguish built-in manifest verification from installed signed-archive/install-record verification.
