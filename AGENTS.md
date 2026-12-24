# AGENTS.md

Keep this file concise and under **10 KiB** (enforced by `corepack yarn audit:repository`). Put only repo-wide operational rules, security red lines, and documentation pointers here. Put subsystem designs, platform quirks, and test-fixture rules in `docs/` or code comments next to the owning implementation—never append PR summaries or "supersedes earlier rules below" patches here; delete obsolete text when policy changes.

## Project Snapshot & Priorities

Cafe Code is a desktop GUI for coding agents (Codex, Claude, Gemini, OpenCode, Grok Build, Muse Code, and Axiom). Cursor and Glide are retired: keep historical decoding/cleanup safe, and do not resurface them as active providers. Full access is the single chat workflow; do not reintroduce Build/Plan or access-mode selectors.

Core priorities:

1. Performance first.
2. Reliability first.
3. Security first.
4. Treat **16+ hour provider prompts** as a normal target workload, not an edge case.
5. Prefer root-cause fixes, strong diagnostics, and maintainable designs over symptom patches.

## Operational Guardrails

- **Do not restart Cafe Code** unless the user explicitly requests a restart. Building or fixing the app does not authorize restarting it. When explicitly asked to restart a Debug desktop build, prefer Cafe management MCP `restart_cafe_code({})` (or `corepack yarn restart:desktop`), leaving provider sessions running; never use `killall` or a provider restart as a substitute.
- **Do not push to `dev`** without the user's specific confirmation for the current set of changes.
- **Commit subjects**: Use `type(scope): summary` for every commit you author (including merge/squash titles): lowercase type (`feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`), concise lowercase kebab-case scope, and imperative summary. Verify your new commits before pushing; do not rewrite existing history solely to rename commits.
- **Toolchain**: Yarn 4.17.1 via Corepack and the repository-pinned Node LTS (`.node-version`) only. Do not add or invoke alternate JavaScript runtimes or package managers in source, tests, fixtures, docs, scripts, or CI.
- **CPU & Rust politeness**: On macOS and Linux, run agent-initiated CPU-heavy verification (tests, browser tests, format, lint, typecheck, bundling, builds) at lowered priority with `nice -n 10`. Never use `sudo`, negative niceness, or renice existing processes. Do not prematurely kill slow Rust/cargo builds.
- **Explorations**: Keep design-only mockups and experimental explorations under the Git-ignored `.explorations/` root. Never stage, commit, or treat them as production code.
- **Search discipline**: Prefer `rg` and `rg --files`. Keep searches scoped to the repository or a known subtree—never run broad `find` from `/`, `/usr`, `/opt`, or `/Users`, and exclude `node_modules`, `.git`, `dist`, `build`, `target`, `.turbo`, `.astro`, and `__pycache__`.

## Verification & Releases

- Scope local verification to affected behavior and callers: review the diff, format touched files (`corepack yarn fmt`), run `corepack yarn lint`, run `corepack yarn audit:repository` for policy/toolchain changes, typecheck affected workspaces, and run the smallest affected Node (`corepack yarn test`) and browser tests.
- When UI copy changes, regenerate and validate locale catalogs (`corepack yarn i18n:extract` / `corepack yarn i18n:check`).
- Run `corepack yarn build:desktop --force --concurrency=1` as the final step when changing desktop bundling, packaging, native startup, or build version identity, or when explicitly requested. Use `corepack yarn verify:local` for full local qualification.
- Keep tests requiring live provider binaries, real credentials, process reaping, or detached daemon handoff in explicit `*.e2e.test.ts` or opt-in commands—never on the default test path.
- During full test-suite runs, emit roughly once-a-minute progress updates using reliable test or stage percentages (never invented), and report which checks ran plus any failures or gaps.
- Releases follow `docs/desktop-releases-and-updates.md`: every desktop release needs a matching `release/<version>` branch pinned to the same commit as its `v<version>` tag plus reviewed diff-based release notes.

## Security Red Lines

- Treat local transports, provider sessions, credentials, persisted command ledgers, and debug surfaces as adversarial targets.
- Local provider daemon and supervisor transports must be loopback-only or IPC and authenticated with high-entropy capability tokens.
- Store secrets and provider auth in private files (`0600` on POSIX; inherited user ACLs on Windows). Copy private auth files into shadow homes rather than symlinking, and reject unsafe symlinks. Never persist secrets, bearer tokens, raw prompts, full outputs, or unrestricted paths in logs, debug JSON, argv, browser storage, or user-visible error strings.
- Pass repository/folder arguments to `git`, `gh`, `glab`, and `az` after `--` or `--option=value`. Keep desktop IPC origin-, frame-, and surface-bound.
- Changes touching process ownership, daemon handoff, provider homes, approvals, command execution, or debug output require failure-mode tests and an explicit note to the user.

## Code, UI & Platform Conventions

- Keep provider streaming, event ingestion, projection, WebSocket fanout, and renderer updates independently bounded for 16+ hour runs. Do not leave stubs or duplicate lifecycle logic; comment non-obvious state transitions, timeouts, security checks, and upstream protocol workarounds directly near the code.
- Route Cafe-authored interface copy through `uiText`/`UiMessage` (i18n), follow `docs/style-guide.md`, and verify new or changed UI in light/dark themes, at 80% and 130% interface size, at narrow widths, and with reduced motion.
- Treat Windows as lower priority than macOS/Linux: never regress macOS/Linux behavior for a Windows fix, and record Windows-specific caveats in `docs/windows.md`.

## Key Documentation

- `docs/windows.md` — Windows runtime, process, path, packaging, and test gotchas
- `docs/source-development.md` & `docs/data-profiles.md` — Source dev setup and Debug vs Production profiles
- `docs/desktop-releases-and-updates.md` & `docs/dependency-updates.md` — Release runbook and Renovate/manual audit policy
- `docs/test-suite-policy.md`, `docs/test-performance.md`, & `docs/browser-test-input-isolation.md` — Verification policy, local caching, and browser isolation
- `docs/style-guide.md` & `docs/internationalization.md` — UI tokens, primitives, and localization
- `docs/` & `docs/decisions/` — Per-provider guides (Codex, Claude, Gemini, Grok, Muse, Axiom), MCP, Cafe Secrets, dictation, relay, and ADRs
