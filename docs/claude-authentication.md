# Claude authentication selection

Sign in directly from **Settings → Agents** (or **Add & log in** when adding an
account, or Onboarding):

- **Local desktop:** clicking **Log in** launches `claude auth login` with the
  account's resolved environment and opens your browser directly to Anthropic's
  OAuth page with automatic localhost callback completion, then invalidates
  local capability/environment probe caches and refreshes provider status.
- **Remote servers, Console, or SSO:** clicking **Log in** on a remote
  connection (or choosing **Sign in with Console, SSO, or code** from the card
  menu locally) starts `claude auth login` with `BROWSER=none`, validates the
  `claude.ai` / `claude.com` / `platform.claude.com` authorization link, and
  streams it privately to the in-app sign-in dialog so you can choose
  **Claude.ai**, **Anthropic Console** (`--console`), or **SSO** (`--sso`) and
  paste the authorization code back to `claude`'s stdin.

A successful in-app login retires the previous native quota reading immediately,
even if the following status check cannot identify the account. An inconclusive
refresh of an unchanged login can still show its last reading as historical.

When you set `CLAUDE_CONFIG_DIR` explicitly, Cafe expands a leading `~/` against
the server user's home. Login, chat startup and native history lookup use that
same folder. If you previously used a literal `~` directory under Cafe's working
directory, use its absolute path to select it again. Cafe does not move your files.

New Claude instances added in Settings default to a Cafe-owned home. Find that
directory in the account's Settings. For manual login, run `claude auth login`
with `HOME` set to the shown directory and `CLAUDE_CONFIG_DIR` set to its
`.claude` subdirectory. The existing-home option preserves access to a custom
home or the normal Claude home. When an unresolved default macOS instance starts
an in-app login before either Keychain store is pinned, Cafe omits
`CLAUDE_CONFIG_DIR` so the new sign-in lands in the standard macOS Keychain
entry shared with ordinary terminal `claude` sessions.
[Claude settings files](https://code.claude.com/docs/en/settings#find-or-create-your-settings-files)

On macOS, Claude Code can select different Keychain entries depending on whether `CLAUDE_CONFIG_DIR` is explicitly set, even when its value equals the default `~/.claude` directory. Cafe previously always set that variable, so an ordinary terminal login could work while Cafe reported "Not logged in". The discrepancy was reproduced locally with Claude Code 2.1.291 and is also reported in [upstream issue 92252](https://github.com/anthropics/claude-code/issues/92252). See [Claude's credential management](https://code.claude.com/docs/en/authentication#credential-management).

For an enabled default macOS Claude account with no explicit authentication overrides, Cafe uses the configured Claude executable's structured `auth status` command to select its environment:

1. Check Cafe's previous environment, with `CLAUDE_CONFIG_DIR` set to the default directory. A confirmed login keeps that environment, including when both stores have logins belonging to different accounts.
2. Only if Cafe's environment conclusively reports no login, check the ordinary terminal environment with `CLAUDE_CONFIG_DIR` unset. Use it when that check confirms a login.
3. If neither store has a login, or either required check is inconclusive, preserve Cafe's previous environment.

Each check has a four-second deadline and retains at most 16 KiB of stdout. Selection requires an exact `loggedIn` Boolean and the matching documented exit code: zero for logged in, one for logged out. Missing executables, unsupported commands, malformed or oversized output, mismatched exit codes and timeouts are inconclusive. Probe children are scoped and receive bounded termination cleanup. The check sends no model prompt, and Cafe never logs or persists raw status output, reads or copies Keychain credentials, or changes provider credential files.

Selection is shared by the account's health checks, newly created SDK queries and one-shot metadata helpers. The first confirmed login is pinned for the configured instance's lifetime so later refreshes cannot silently switch accounts. Unresolved results are coalesced and cached for five seconds; a later status refresh or new launch can observe a subsequent login without reloading the instance. Existing queries retain their captured environments. Reload the configured instance to choose a different store after a selection has been pinned.

Explicit account homes, `CLAUDE_CONFIG_DIR`, secure-storage overrides (including an explicit empty value), API keys, bearer/OAuth tokens, cloud-provider selectors and Anthropic profile/federation selectors bypass automatic selection. Non-macOS launches retain the existing environment policy. This resolver is instance-local and never mutates global environment variables.

Local `auth status` establishes that login material is available; it does not prove that a remote service will accept an expired or revoked credential. A real turn's authentication failure retains Cafe's existing error/session-retirement behavior. Cafe does not replay the prompt or automatically switch to another account after a model request fails.

The SDK initialization handshake also succeeds when signed out. Its first-party
account metadata must report login material before Settings can show
"Authenticated"; an explicit `tokenSource: "none"` without an API key reports
"Not signed in". Missing legacy account evidence remains unknown, and external
backends such as Bedrock or Vertex retain their separate authentication. A
primary assistant's typed `authentication_failed` error updates the provider
status immediately. A subsequent failed result retains that evidence and
retires the stale query even when it has no HTTP 401 status.

Cafe checks Claude every five minutes. If the eight-second SDK initialization
deadline expires, the same running provider can keep its last authenticated
status, original check time, models, option restrictions and commands for two
consecutive timeouts. The third timeout shows **Sign-in not verified** and
restores the version-appropriate fallback models. A successful check resets
the count. Each timeout requires a fresh attempt. No additional model request
or automatic sign-in is involved.

This grace period requires a successful check in the current login environment
and the same CLI version. A new login, an explicit sign-out, a rejected turn,
an SDK error or a completed check with missing login evidence cannot borrow the
old account. Provider diagnostics record the duration and outcome of the
version and sign-in checks without SDK output or credential data.

The selected configuration scope also determines whether Claude reads `~/.claude/.claude.json` or `~/.claude.json`. Cafe's MCP installer retains both default targets. It does not merge unrelated user configuration between those files.

## Reported sign-in expiry

SDK318 can report an estimated claude.ai sign-in refresh-chain end on numbered
results from a current primary native query. The date can be a server value or
a 30-day estimate, and the real end can be up to three days earlier. A past date
is not a conclusive remote authentication failure; early revocation is also
possible. Cafe's ten-day advance warning is a nonblocking observation
from active native sessions, not account-selection or login authority.

The advisory must remain volatile and exact-owner bound. Missing/legacy data
stays unknown; cache hydration or retained authenticated labels cannot revive
a deadline after a runtime replacement. It does not add another status probe,
read credential files, change account selection or block sends. See the
[metadata advisory decision](decisions/claude-provider-metadata-advisories.md)
and [current implementation/verification record](provider-updates-2026-11-04.md).

The same update adds fixed diagnostic guidance for a genuine native
`config_file_invalid` startup result. Correct the provider configuration;
retries alone cannot repair invalid JSON. Cafe does not overwrite that file or
replace the prior durable session cursor with the failed startup's identity.

## Quota diagnostics

Quota presentation uses the selected instance's control-only native `get_usage`
reader without a model prompt, transcript scan or SDK query. It shares the
instance-local authentication environment selection described above; Cafe does
not read credentials or choose another login store during a quota read. Bounded
single-flight caching and exact-instance checks prevent view refreshes from
launching duplicate readers or publishing replaced instances' reports.

Older runtimes retain the passive structured report from an existing query's
user-requested `/usage`, when available. Missing, timed-out or unsupported quota
metadata does not establish authentication failure or refill an allowance. See
the [quota report decision](decisions/claude-account-quota-report.md) for the
reader, compatibility, freshness and privacy boundaries.

Default tests use synthetic status output and in-memory child handles. Focused qualification:

```sh
corepack yarn workspace @cafeai/cafe-code test src/provider/Drivers/ClaudeAuthenticationEnvironment.test.ts src/provider/Drivers/ClaudeHome.test.ts src/provider/Layers/ClaudeAdapter.test.ts src/textGeneration/ClaudeTextGeneration.test.ts src/provider/Layers/ProviderRegistry.test.ts
```

Actual installed-CLI checks are separate, read-only local diagnostics. They do not belong on the default test path and require no paid inference.
