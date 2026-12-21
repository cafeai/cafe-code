# Vite, desktop tooling and session cookie security review

Created: 2026-12-21 05:47:35 JST (UTC+0900)
Last updated: 2026-12-22 01:55:59 JST (UTC+0900)

The baseline was `f6130cc2` on `dev`, `main` and `release/0.2.18`. A push to
`dev` leaves existing releases, running processes and default-branch alerts
unchanged. Restart any exposed Vite development server after installing the
updated lockfile.

## Development and packaging

- [Vite](https://github.com/advisories/GHSA-p4f5-76q4-ffq7) moves from 8.3.3
  to 8.3.8. The affected development server requires network exposure. Cafe
  defaults to localhost but supports a custom `HOST`. The desktop renderer
  ships built files. Vite, the web workspace and tsdown now resolve Rolldown
  1.2.19 with matching native bindings. PostCSS 8.5.35 and picomatch 4.0.7
  meet Vite's new minimums. PostCSS also requires source-map-js 1.3.0.
- [Tar](https://github.com/isaacs/node-tar/security/advisories/GHSA-7c32-79xj-j3jp)
  moves from 7.5.22 to 8.1.8 for archive handling. Both native build paths
  resolve [node-gyp 13.2.0](https://github.com/nodejs/node-gyp/releases/tag/v13.2.0)
  because tar 8 takes a download as an input option
  and the older installers expected a writable stream.
- Desktop packaging uses [glob](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g)
  14.0.9 and [minimatch](https://github.com/advisories/GHSA-c859-jr93-m5j4)
  11.0.13. ASAR 4.3.4 awaits the new glob API and Universal 3.0.6 supports
  ASAR's named exports. The separate minimatch 5.1.9 consumer falls outside
  the [affected ranges](https://github.com/advisories/GHSA-g3hv-75wg-m249).
- [Semver](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) is also used
  by the desktop updater. Its three installed majors now resolve to 5.7.3,
  6.3.2 and 7.8.6. The narrow override covers the old 7.7-only request.

The lock comparison adds 40 registry packages and removes 54, counting
individual platform bindings. Each addition passed registry signature,
archive SHA-512 and SHA-1, Node 24.22.1 engine and seven-day age checks.
Retained registry package checksums were unchanged. Local synthetic archive
checks cover filtering, streaming, directory crawling and extraction. Actual
foreign-platform installers still require native CI qualification.

## Initial Effect backport on December 21

[GHSA-chp3-j5qr-2vfr](https://github.com/advisories/GHSA-chp3-j5qr-2vfr)
affected the previous Effect base version. Cafe calls this API for browser
session cookies with server-selected names, a fixed root path and no domain.
The review found no request-controlled name, path or domain on those routes.

The December 21 Yarn patch included the [upstream validation
fix](https://github.com/Effect-TS/effect/commit/4a57af24011db1d66e947289d2f7ffc2074696d2)
in the runtime JavaScript and TypeScript source. It checked the cookie name
on parsing, validated each field at construction and rechecked retained
options before serialization. Regression tests exercise both refusals and
successful session cookies. The original RPC patch needed to be rebased for
beta.103 and checked for routing, cancellation and reconnection regressions.

The full recursive registry audit went from 29 distinct advisory URLs to one.
Yarn still flagged 4.0.0-beta.59, so the reliability workflow's audit
command continued to fail for Effect. No advisory exception was added.
The shared CI workflow also has a conditional audit step. An ordinary
`dev` push and the current Release workflow leave its `release_candidate`
input off. A green run there cannot establish a clean audit.

## Effect upgrade on December 22

Effect and the five catalog packages that follow its runtime version now
use [4.0.0-beta.103](https://github.com/Effect-TS/effect/releases/tag/effect%404.0.0-beta.103).
This release includes the cookie checks for
[GHSA-chp3-j5qr-2vfr](https://github.com/advisories/GHSA-chp3-j5qr-2vfr).
The Effect patch now covers only RPC. It registers the receive loop before
exposing a client, so a protocol error on its first write reaches that
client even when there is no request ID to route it by.

The separate Vitest patch keeps the cancellation finalizer and the exact
5.0.5 peer exception. Yarn evaluates the original Vitest 4.1 peer range
before patching and still reports YN0060.

The upgrade preserves decimal string IDs for older Cafe servers and numeric
requests for native ACP peers. Callback aliases preserve the original peer
ID type. Invalid environment variables, interaction fields and unanswered
question keys must fail the whole submission because constrained record
keys in this release silently filter out nonmatching properties.

The lockfile change from `91ddde1f` adds 41 registry packages and removes 17.
The 1,097 retained registry entries have unchanged checksums. The new archives
passed registry signature and integrity checks. The existing fast-check 4.9.0
satisfies the new minimum and stays locked. The release audit command
`corepack yarn npm audit --all --recursive --no-deprecations` reports no
advisories. GitHub evaluates its alerts on the default branch separately.
