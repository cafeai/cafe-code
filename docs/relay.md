# Encrypted relay access

Last updated: 2026-12-07 18:20:00 PST (UTC-0800)

Cafe supports outbound relay hosting, relay connections in Saved environments,
and a trusted browser viewer. Direct connections keep their existing pairing
codes and password flow. The relay membership mesh remains operator controlled.

The implementation is in `packages/relay`, `apps/relay`,
`apps/server/src/relay`, and `apps/web/src/environments/relay`. See
[the trust and protocol decision](decisions/encrypted-relay-pilot.md).

Node readiness is published after its reload and retirement handlers are installed.
Node shutdown stops both public and mesh admission before asynchronous cleanup.
Concurrent close callers share one complete shutdown operation, including the
actual close event of every admitted native TCP socket. Connection budgets are
released only by those native events; a client-side close or the HTTP listener's
close callback alone does not prove that the node has released its socket owners.

The legacy host-work solver hashes the unchanged 37-byte preimage with Node's
[one-shot SHA-256 API](https://nodejs.org/download/release/v24.22.1/docs/api/crypto.html#cryptohashalgorithm-data-options).
It retains the four independent subpuzzles, random challenge, trial/time bounds
and native worker limits defined in
[`HOST_WORK`](../packages/relay/src/hostWork.ts). A proof is still independently
verified and admitted only after that exact worker exits successfully.
Unexpected refusal logs contain only fixed retirement categories, bounded timing,
and native lifecycle/verification state; they never contain challenge bytes,
solutions, native output or raw errors. The first retirement observation is frozen
before requesting termination and logged only after native exit. An online event
does not prove that hashing began, and a missing proof does not identify which
solver limit was reached. Ordinary explicit lifetime cancellation stays quiet.

The native solver correctness test uses one independently qualified public
difficulty-17 challenge and checks its four exact first solutions, prefix and
WebCrypto interoperability. Its unchanged worker and deadlines still execute;
random search-cost sampling is separate from this deterministic correctness
check. Production challenges remain random and retain every work bound.

Proof of work is disabled by default. Hosts still obtain signed, bounded
ten-minute reservations and prove their admission identity. Updated hosts request
zero-difficulty challenges and create no solver worker. Older hosts receive the
compatible difficulty-two representation: all four sub-puzzles require zero
bits and return nonce zero without searching. Relay verification skips hashing
in either disabled representation. Browser viewers never solve work.
The solver and adaptive 17–24-bit policy remain available: set
`hostWork: { enabled: true, difficulty: 17, reservationMs: 600000 }` in the private
node configuration and use a rolling restart to restore enforcement. Omitting
`enabled` keeps work disabled, including existing configurations that specify
only difficulty and duration. See [host reservation work](decisions/encrypted-relay-pilot.md#desktop-host-reservation-proof-of-work).

## Initial endpoints

The initial deployment uses the existing VPS names. All nodes run the same relay;
UK has the separately owned trusted static viewer service. No custom domain,
GeoDNS, public signup, paid provider session, or production Cafe profile is needed.

| Region  | Relay URL                                      | Private discovery address |
| ------- | ---------------------------------------------- | ------------------------- |
| UK      | `wss://vps-692e150f.vps.ovh.net:8443/v1/relay` | `10.200.0.11:9443`        |
| Canada  | `wss://vps-697b49f9.vps.ovh.ca:8443/v1/relay`  | `10.200.0.12:9443`        |
| US West | `wss://vps-7bd57ed1.vps.ovh.us:8443/v1/relay`  | `10.200.0.13:9443`        |

The intended trusted viewer origin is
`https://vps-692e150f.vps.ovh.net:19443`. This is a delivery trust decision,
independent of mesh selection. A relay descriptor never chooses browser code.
The UK OS administrator remains trusted for this origin. A compromised relay
worker cannot write its assets or read the viewer's TLS files; compromise of the
OS administrator or trusted viewer code is outside the E2E relay guarantee.
Use a separately controlled static origin when adding operators you do not trust
with browser code. New page loads also depend on that origin being reachable.
An already connected viewer can recover on another relay while it remains open.

## Host enrollment and invitations

Use the repository-pinned Node and Corepack Yarn 4.17.1. Build and qualify the
source before installing it; a relay rollout does not update a running Cafe app.
The app must adopt this branch's backend and frontend on a later user-controlled
launch. Do not restart the user's existing app to install relay configuration.

### Settings flow

On the host, open **Settings → Remote access → Relay** and turn the switch on.
Fresh profiles start with hosting off. The Cafe network's pinned public trust
anchor and three HTTPS bootstrap endpoints are bundled; users do not need an
operator token, a tunnel, or a private configuration file. The backend generates
separate stable admission and Noise identity keys inside this exact data profile,
discovers the signed network and obtains its host reservation before registering.
Connection loss retries automatically; expired descriptors are rediscovered.
Off synchronously retires the current transport owner before settings IO.
Replacement joins old transport and solver closure; rapid preference changes
coalesce to the latest intent rather than replaying queued starts.

Once connected, choose **Create relay invitation**. On another Cafe device,
choose **Saved environments → + → Relay host**, paste the private invitation and
connect. The authentication-code field appears only after the host explicitly
requires a second factor; otherwise enrollment completes directly. Cancelling
withdraws the pending attempt. Relay code entry continues on the exact encrypted
connection and device identity, without consuming another admission ticket.
The saved connection appears in
the ordinary environment selector, uses encrypted HTTP/RPC, and reconnects with
its bound device key and application session. Pairing is submitted only once by
the explicit action; an uncertain result requires a fresh invitation. A verified
first-factor challenge grants at most two minutes to enter a code. Incorrect
codes do not refresh this deadline or authorize application streams; anonymous
handshake deadlines, pending-host bounds and ordinary attempt limits remain.

HTTP opens beyond the eight active bulk streams wait in a cancellable FIFO, bounded
to 64 requests and 64 KiB of encoded metadata per session. Retirement rejects the
remaining queue. This avoids rejecting ordinary concurrent loads with `BUSY`. Inner
control sends are paced below the peer's control rate limit; cumulative credit updates
coalesce across a quarter-window threshold or 40 ms idle timer without moving an older
channel ceiling after a newer one. Inner `OPEN`, `OPEN_OK`, and `DATA` frames may set
`INNER_FLAG.FIN` inline so bodiless requests/responses and single-chunk payloads avoid
an extra `FIN` frame. Outer `WINDOW` updates coalesce across a quarter-window threshold
or 50 ms idle timer. The separate HTTP queue is also charged to the aggregate pending-byte
budget. A native regression reproduces the old closure with 32 small concurrent HTTP
requests and qualifies the surviving connection after this change.

HTTP bodies and both RPC adapters share a `32_752`-byte payload-slice limit (`RELAY_DATA_CHUNK_BYTES`)
that fits cleanly inside the 32 KiB padding bucket (`32_768` bytes including the 16-byte inner
header). Per-stream credit is 512 KiB, inner channel credit is 1 MiB, and outer circuit
credit is 1 MiB + 128 KiB framing headroom so Noise records never split mid-frame across
outer flow-control boundaries. Up to 32 concurrent inner streams and 8 concurrent bulk HTTP
streams are permitted per session. This changes no snapshot framing, checksum, message-size
ceiling, parser budget or authentication behavior. Large thread snapshots retain their
existing bounded base64 framing and integrity checks.

Viewer session startup pipelines `BIND` and `AUTH` without waiting an extra round trip for
`BIND_ACK` (still verifying `BIND_ACK` before accepting `AUTH_OK`), includes
`viewerBuildDigest` directly inside `AUTH_OK` so the hosted launcher skips the separate
HTTP version probe, and delivers freshly minted primary + standby resume tickets
asynchronously via `INNER.TICKETS` so `AUTH_OK` is never blocked on relay ticket minting.
Saved relay environments open `/ws` directly using Bearer auth inside Noise without an
extra `POST /api/auth/ws-token` round trip. The browser transport flushes pending writes on
incoming WebSocket messages in addition to its timer, and `ActiveRelay` triggers bounded
`probeLiveness` checks on `online`, `visibilitychange`, and `navigator.connection` changes
to recover quickly from mobile roaming or sleep.

Relay RPC additionally negotiates `gzip-records-v1` in its existing encrypted
OPEN metadata header `x-cafe-relay-rpc-encoding`. A supporting host acknowledges
`ndjson-gzip-records-v1`; an older host acknowledges `ndjson` and the client
continues uncompressed on that same stream. Missing browser/native codec support
also retains NDJSON. This capability changes no authentication, one-use token,
role, route or retry authority, and the metadata header is never forwarded to an
application route. HTTP bodies keep their existing representation.

Compression runs before Noise encryption, independently for each record, with no
dictionary shared across records or RPC writes. A record declares its encoding,
decoded length and encoded length in a nine-byte header; both lengths are bounded
to 64 KiB. Incompressible records use their raw bytes. The receiver validates
the header before allocating its body and bounds decompression to the declared
length, rejecting truncation, corrupt gzip/checksums and excess output before
delivering that record. The existing NDJSON parser/message budget and full
snapshot SHA-256 checks still apply to decoded data. Codec workspace and retained
input use a separate shared 16 MiB application budget per JavaScript runtime;
idle reads reserve no workspace. Cancellation aborts and joins the exact native
reader/writer before releasing its reservation. Only the affected RPC stream is
retired on codec failure.

Compressed records fill existing DATA cells within each RPC write, flushing at
message end or after at most four records of preparation. Small commands and
streaming updates never wait for a subsequent message. This reduces both data
volume and the number of WAN credit round trips without increasing any stream,
channel, frame or transport-retention ceiling. Native outer WebSocket compression
remains disabled: compressing ciphertext would not provide this saving. Both
endpoints must adopt this code to use compression; building a new host alone or
publishing a viewer alone does not prove a running connection adopted it.

**Advanced relay settings** is collapsed by default. It contains the optional
owner-role grant and alternative networks' **public** configuration: label,
root public key, one to three HTTPS `/v1/network` bootstrap URLs, minimum signed
revision and trusted HTTPS viewer origin. An empty configuration restores Cafe
relays. Do not put host private keys, operator credentials or invitations there.
Each custom network needs compatible host admission configured by its operator.

The desktop saved-environment credential slot encrypts the device key, bearer
and reconnect tickets with native safe storage; public registry metadata contains
only `transport: "relay"` and the ordinary identity/label/transport addresses.
Browser Saved environments use the same nonextractable wrapping key and tab-only
ciphertext policy as the standalone viewer. Their generic session slot contains
only a reference, never the plaintext relay payload. Removal joins the exact
transport and admitted credential writes before deleting its secret.

### Operator-controlled enrollment

The operator CLI accepts a private canonical JSON recipe and a private local
operator directory. It creates the network signing key, individual node keys,
one host's per-node enrollment capabilities, signed descriptor, and host config.
It never prints credentials. For example, with the built artifact:

```sh
node apps/relay/dist/main.mjs configure --directory /absolute/private/operator-dir --spec /absolute/private/recipe.json
```

The recipe is canonical JSON with `version: 1`, `viewerOrigin`, and `nodes`.
Each node has `publicUrl` and `wireGuardAddress`. The operator directory and recipe
must be owned by the operator and private (0700 directory, 0600 file). Use the
public and private endpoints in the table. The generated `node-0.json`, etc., go
only to their respective nodes as root-owned service-group-readable files. The
root signing key and complete operator directory never go to a relay.
`network.json` is public; `host-config.json` and enrollment keys are private.
Do not paste these into logs, tickets or PRs.

Place the host config at `<effective Cafe stateDir>/relay/config.json` (0600) in a
canonical private `relay` directory (0700), owned by the backend user. It has
`version: 1` and up to four explicit `networks`; each entry contains `descriptor`,
`viewerOrigin`, opaque `locator`, and `credentials` (`nodeId`, `token`,
`admissionPrivateKey`). Configure the intended Debug or Production profile
explicitly. Never copy credentials or provider sessions between profiles.
The backend creates a separate 0600 `host-<networkId>.key` in that directory.
An existing provisioned profile retains its prior hosting intent until the user
chooses On or Off. An invalid existing config fails shut. POSIX key storage
requires exact private ownership, 0700/0600 modes and held no-follow identities;
Windows uses the qualified profile's inherited user ACLs with held namespace
checks. Native Windows hosting remains a separate host-qualification boundary.

On that host, open Settings → Remote access → Relay. An owner can create a
client or owner invitation and revoke an unused invitation. Share the complete
private link out of band. It includes a 256-bit single-use pairing secret in the
fragment, the expected host key, the chosen network root/minimum revision, and a
separate single-use capacity ticket. It expires within five minutes. Enter an
authenticator/recovery code before connecting when enabled. Preauthentication
channels have short deadlines; an expired/dropped capacity grant needs a fresh
link even if the application invitation has not been consumed.

The launcher clears the fragment synchronously before discovery. Pairing happens
inside pinned Noise, then the ordinary Cafe session and exact device binding
commit together. A lost successful response is indeterminate: obtain a fresh
invitation; the viewer never automatically resends pairing secrets/passwords/OTP.
Revocation of a session also denies subsequent HTTP/RPC and resume. Closing a
relay channel never cancels provider work or unresolved approvals on the host.

Browser device keys, bearer and reconnect tickets are wrapped in this tab’s
session storage with a nonextractable AES-GCM key held in IndexedDB. Only public
connection metadata and that wrapping key persist in IndexedDB. Credentials
survive same-tab reload; a new browser session needs a fresh invitation. Same-origin code is still trusted; wrapping is not
protection against a compromised endpoint/XSS. The application pairing secret is
not saved. `/relay/connect` lists saved opaque host identifiers; selecting a host
resumes only when this tab still holds its saved device key and bearer. A bearer alone cannot enroll a new
device. Closing the browser session or removing its session storage loses that device’s local credentials.

At `relay.cafecode.sh`, the trusted launcher owns discovery, pairing, reconnect
and that tab’s credentials. After host authentication, `AUTH_OK` carries the host's
`viewerBuildDigest`; the launcher checks a bounded SHA-256-verified `CacheStorage`
(`cafe-relay-viewer-assets-v1`, up to 256 entries) for the manifest and each asset before
fetching compressed bytes inside Noise, and deduplicates concurrent in-flight loads for the
same digest. The backend embeds the paired manifest digest at compile time, pre-gzips the
manifest once, verifies on-disk asset integrity before serving, and caches bounded gzip
buffers (up to 24 MiB, using stored level 0 for already-compressed images/fonts and level 6
for text/JS/CSS). The launcher bounds decompression and verifies length and SHA-256 before
serving each file to the browser (and evicts/refetches any corrupted cache entry). Local
rebuilds at the same version cannot change a running backend’s admitted bundle.
Desktop installers place the paired client files beside the Electron archive so
the backend can apply the same native file checks as a source build.

The browser gives each opened host app its own randomly labelled origin under
`*.relay.cafecode.sh`. A trusted worker on that origin serves the approved
bundle. The isolated app receives the selected host’s HTTP and RPC connection
through an exact private message channel. The pairing secret, browser device
key, bearer and reconnect tickets stay in the launcher. The channel has finite
request and body bounds and retains the server’s existing role and route checks.
An existing renderer checks the manifest again on a replacement relay session.
A changed host build returns that tab to the launcher for reconnection with
the matching UI. Hosts lacking the asset capability show an update message.
Per-origin browser settings in the isolated app apply to that opening. The
launcher keeps the existing same-tab pairing and reconnect storage across
reloads, and Cafe keeps workspace data on the host.

Opening `/relay/connect` with no usable credentials shows host setup instructions,
including the requirement for a relay-enabled, enrolled Cafe computer. It does
not show an empty computer selector, a two-factor field or a Connect action.
Previously saved public metadata without this tab's credential record is not
offered as a reconnectable computer. The two-factor field belongs only to a
valid new invitation and explains that it is an authenticator/recovery code,
separate from the pairing link. Browser setup does not enroll or upgrade the host.

## Membership, selection and recovery

The operator's Ed25519 root signs an expiring, increasing-revision descriptor
with at most sixteen approved nodes. Re-run the same private recipe to renew it
or add nodes while retaining keys. Distribute the new per-node configs and HUP
only the service managed by systemd. Verify `relay-configuration-reloaded` and
fetch the exact signed revision from every node. Never roll a descriptor back.
Node removal is explicit root-authorized membership; direct signed peer records
cannot enroll nodes or authorize hosts. Directory snapshots contain only the
sending node's own temporary records and cannot refresh another node's lease.

The pilot operator CLI preserves an existing node list when extending it;
node removal/credential rotation requires an explicitly reviewed replacement
configuration under the same root. It is not an automatic operator signup API.
Existing hosts need refreshed private credentials/configuration and adoption to
use newly enrolled capacity nodes; host config hot reload is not implemented.
Likewise renew the host descriptor before its expiry (default 365 days; configurable via
`validityDays` in the operator recipe). Keep `operator-root.key` strictly offline/local—never
copy it onto public relay VPSs. `ops/relay/renew-descriptor.sh` checks remaining descriptor
lifetime, runs `configure` only when less than 30 days remain (or with `--force`), validates
each node config remotely with `--check`, installs it atomically, and triggers `SIGHUP` reload.

Hosts measure their own relay RTT concurrently across all eligible nodes (using a warm
two-request `/v1/latency` probe), smooth observations, apply hysteresis, and open primary
plus warm-standby registrations concurrently while publishing `hostRttMs` in directory
records. Hosts also mint viewer resume tickets across both primary and warm-standby nodes
so failover avoids the anonymous recovery lane. Viewer discovery caches the signed network
descriptor in memory, hedges `/v1/lookup` across remaining nodes after 400 ms (or immediate
failure), tracks measured viewer-to-node RTTs, and ranks candidate registrations by
combined `hostRttMs + viewerRtt` (with 15 ms hysteresis). Mesh peers poll every 15 s with a
4 s timeout and evict unreachable peers' stale directory entries after two failed polls or
a failed on-demand refresh. Application bytes always traverse one relay. GeoDNS can later
optimize bootstrap location; it must not replace the host pin, root checks, or host/viewer
selection policy. There is no guarantee of the global end-to-end mathematical minimum, or
migration without a short reconnect.

Each transport has a fresh Noise channel. A relay loss invalidates its tickets
and boot-specific registration; an already paired viewer can use bounded recovery
admission on a surviving approved node, then prove its saved device and Cafe
session. Membership has no leader/quorum. Recovery does not automatically replay
application commands. Existing durable command receipts retain their semantics.

For an alternative network, both host and invitation explicitly select that
network's root, bootstrap URLs and enrollment. It can run independently of these
VPSs. There is no automatic fallback to the official network on failure.

## Direct peer-to-peer WebRTC upgrade

Once an initial relay session is paired and authenticated, compatible desktop/server
hosts (`cafe-webrtc-helper`, built in `apps/server/native/cafe-webrtc-helper` on
`webrtc-rs` `0.21.3` with `ring` cryptography) and browser/WebView clients can
automatically promote the session to a direct peer-to-peer WebRTC `RTCDataChannel`
(`cafe-noise-v1`) using make-before-break handoff:

1. **Relay-first guarantee:** Initial connection, device pairing, second-factor
   checks, and authentication always run over the encrypted relay circuit. P2P
   attempts run in the background only after the session is authenticated and do
   not block initial usability.
2. **In-session signaling:** The viewer opens an authenticated RPC signaling stream
   (`/_cafe_relay/p2p/v1`, protocol `p2p-v1`, nested direct signaling forbidden) over
   the existing Noise XX relay session. The host accepts with its derived STUN URLs
   (`stun:<relay-host>:3478` from the verified `NetworkDescriptor`) and a fresh
   `directNonce`, and exchanges SDP offers/answers and trickled ICE candidates as
   bounded strict-schema NDJSON lines.
3. **End-to-end Noise pinning over ICE/DTLS:** After ICE and DTLS open the ordered,
   reliable `cafe-noise-v1` DataChannel, the peers run a full fresh Noise XX handshake
   (`DirectCircuit`) pinned to the same host and device identities and bound to
   `directNonce`, `viewerNonce`, and the active `admissionPublicKey`. They then
   resume the Cafe application session (`operation: "resume"`) without repeating
   initial pairing.
4. **Make-before-break handover & seamless fallback:** Only after direct session
   authentication succeeds does the client promote `ActiveRelay` (`transportMode:
"direct"`), persist refreshed transport resume tickets, close active
   `RelayWebSocket`s cleanly with WebSocket code `1001` so RPC reconnects onto the
   direct session, and drain/close the superseded relay circuit after 2 seconds. Any
   helper unavailability, unsupported browser environment, ICE failure, timeout, or
   mid-session direct drop leaves the session running on—or falls immediately back
   to—the encrypted relay with exponential retry backoff reset on `online` /
   network change events.
5. **Process isolation & owner controls:** `cafe-webrtc-helper` runs as an isolated
   child process verified by no-follow/regular-file metadata and `--probe`
   (`cafe-webrtc-helper-v1\n`), spawns lazily with a 60 s idle exit, enforces a
   30 s crash cooldown, caps peer/handshake counts and per-peer buffers, and
   gracefully omits from portable npm tarballs. Owners can enable or disable direct
   P2P via `ServerSettings.relayP2pEnabled` or the Settings toggle (`POST /api/relay`
   `{ p2pEnabled }`); turning it off immediately retires active direct sessions
   while keeping relayed sessions healthy.
6. **Optional first-party UDP STUN:** `apps/relay` optionally serves a bounded,
   stateless RFC 5389 UDP Binding responder on `--stun-listen` / `stun` config
   (default UDP `3478` when configured), emitting only mapped address attributes
   (`XOR-MAPPED-ADDRESS` / `MAPPED-ADDRESS`) under per-prefix rate limits.

## Operations and rollback

Templates in `ops/relay` are for these dedicated test VPSs. Remote sudo was
explicitly authorized for them; it is not permission for sudo on the Mac.
Use the rebuilt pinned SSH profile and preserve WireGuard, SSH and existing
firewall rules. Do not run a public flood or simulate failure by rebooting a VPS.
Use exact systemd units for a one-node service stop/start after local gates.

The relay runs as its own unprivileged UID from a root-owned version directory,
with a 256 MiB JS heap, 384 MiB memory high watermark, 512 MiB memory maximum,
zero swap, one CPU quota, 64 tasks, 1024 FDs and positive niceness. This is a small
private pilot, not a tested public service capacity promise. Keep only current
and previous artifact versions, and keep logs fixed-category and bounded. Never
log paths, invitations, HTTP contents, auth tokens, keys or raw peer exceptions.

Use the verified official Node 24.22.1 Linux x64 runtime. Its distribution archive
SHA-256 is `6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6`;
verify again against the [official distribution manifest](https://nodejs.org/dist/v24.22.1/SHASUMS256.txt)
before extracting. The relay bundle includes its locked JS dependencies; no
package installation runs on a VPS.

Public 443 (or explicit 8443 when configured in `publicUrl`) serves only WSS and bounded
discovery/latency/health responses over keep-alive HTTP/1.1 connections; `ops/relay/cafecode-relay-test.service`
grants `CAP_NET_BIND_SERVICE` so the unprivileged relay UID can bind port 443 directly
without proxying WebSocket traffic through Cloudflare. `GET /v1/network` is cacheable for
60 s and `OPTIONS /v1/lookup` sets `access-control-max-age: 86400`. Private 9443 binds the
node's WireGuard address with its own isolated `meshSockets` admission budget. UK 19443 serves immutable trusted
viewer assets through a distinct unprivileged nginx service, with no API proxy.
Its nginx config uses bounded connections/timeouts and the standard
[static file and symlink controls](https://nginx.org/en/docs/http/ngx_http_core_module.html#disable_symlinks).
The relay UID cannot update code, root configuration or viewer assets.

Certbot keeps each normal TLS private key on its own VPS. Publish only root-owned
0640 copies into that service's configuration directory. The supplied renewal
unit temporarily opens port 80 for standalone ACME, closes it on exit, verifies
the certificate/key pair, publishes it, then reloads only the exact owned
services. Enable that timer only after successful issuance and publication.
Do not copy production TLS private keys onto the development Mac. Certificate
expiry, descriptor expiry and service health all need ordinary monitoring.

For rollback, validate the previous retained artifact/configuration, point the
root-owned `current` symlink at that immutable directory, and restart only the
relay service. Existing channels on that node close; standby recovery remains
available. Preserve network identity, root/host/device keys and database history.
Do not roll back an accepted membership revision or delete another owner's state.

## Qualification commands and limits

The POSIX three-process integration test has a 30-second test allowance for
cold Node startup, membership reload and authenticated discovery. Its separate
two-second native cleanup guard, production budgets and CI scheduling remain
unchanged. Timeout diagnostics report bounded phases and counts, never private
configuration, native output or credentials.

The paced HTTP upload/download fixture compares the complete received body with
the original bytes directly. Its payload, native pacing, full-body read,
status/length/circuit assertions and five-second test guard remain unchanged.
Passive failure diagnostics freeze before native retirement and include only
fixed phases, bounded timing and the completed read's byte count. An unfinished
read has no byte count; these observations do not explain an earlier timeout.

Application-router fixtures use the private reader's native canonical-path API
for their same scoped temporary directory. They retain the original native
listener/viewer acquisitions and their adoption/close joins across retirement,
including handles that arrive after cancellation. Fixed failure phases freeze
before cleanup. Requests, authorization assertions and enclosing test budgets
remain unchanged; these fixture repairs grant no production file or provider
authority.

### cafecode.sh edge deployment

`ops/relay/wrangler.json` deploys the separate `cafecode-relay-edge` Worker in
the account owning `cafecode.sh`. Its custom domains provision DNS and TLS for
`relay.cafecode.sh` (trusted launcher), and optionally `relay-uk.cafecode.sh`,
`relay-ca.cafecode.sh`, and `relay-us-west.cafecode.sh` when regional traffic is routed
through Cloudflare. For lowest latency and to bypass Cloudflare's edge proxy hop on
WebSocket connections, regional hostnames (`relay-uk.cafecode.sh`, `relay-ca.cafecode.sh`,
`relay-us-west.cafecode.sh`) can instead be configured as DNS-only A/AAAA records pointing
directly to each OVH VPS listening on TLS port 443 (with Certbot certificates for those
regional hostnames), leaving Cloudflare solely on `relay.cafecode.sh` and
`*.relay.cafecode.sh` for the static launcher. When the Worker proxies regional routes, it
caches `GET /v1/network` for 60 s, sets `access-control-max-age: 86400` on CORS preflights,
forwards `accept-encoding`/`if-none-match` on isolated viewer assets with
`public, max-age=31536000, immutable` on `/assets/*`, and supports optional
`RELAY_ORIGIN_UK` / `RELAY_ORIGIN_CA` / `RELAY_ORIGIN_US_WEST` origin overrides. WireGuard
mesh traffic remains direct and private. The application circuit still uses exactly one OVH
relay. The apex website and unrelated Workers are outside this deployment.

The launcher rollout needs a proxied wildcard DNS record for
`*.relay.cafecode.sh` and an edge certificate covering that exact wildcard.
The dedicated `https://*.relay.cafecode.sh/*` Worker route serves only the frame
bootstrap, its worker and trusted static dependencies. Configure and verify the
wildcard before switching the public viewer. This is a one-time delivery setup.
Ordinary Cafe upgrades serve their matching web app through the existing
regional relay protocol. A launcher or relay protocol change can still require
its own rollout. Alternative network operators can deploy their independently
trusted launcher and dedicate an equivalent wildcard below its origin.

All asset requests run through the Worker first. Regional endpoints cannot
serve viewer JavaScript. Incoming cookies, authorization and caller forwarding
claims are excluded from origin requests; origin cookies, redirects and
arbitrary error bodies cannot reach the browser. Signed discovery bytes pass
unchanged within finite request/response bounds. WebSocket handshakes have a
bounded deadline; the successful native upgrade is passed through without
terminating Noise. Neither Worker logging nor preview hostnames are enabled.

Cloudflare and the trusted viewer publisher are additional infrastructure
trust dependencies. Relays still cannot decrypt application content, while
Cloudflare can see connection metadata. The gateway forwards Cloudflare's
incoming `CF-Connecting-IP` with its private per-node credential in
`X-Cafe-Relay-Forward-Key`. Each node uses that address for HTTP and WebSocket
admission only after constant-time credential verification. A Cloudflare source
IP alone does not authenticate our Worker. Unauthenticated direct connections
retain their actual socket address, so rotating forged forwarding headers cannot
rotate their quotas. Invalid private credentials or malformed authenticated IPs
are rejected. IPv6 aliases normalize before /64 grouping, including IPv4-mapped
addresses. None of these claims can authenticate an application session.

Configure one or two independent 256-bit `forwardedIpKeys` in each node's private
config. Set `RELAY_FORWARD_UK_KEY`, `RELAY_FORWARD_CA_KEY` and
`RELAY_FORWARD_US_WEST_KEY` as Cloudflare secrets, with each node's own current
key; never share one credential across nodes or put secrets in public Wrangler
vars, logs or command arguments. The operator's ordinary renewal preserves these
keys. Key changes require a rolling service restart; a HUP that requests an
unadopted key change is refused. Deploy accepting nodes first and the credentialed
Worker second. Two keys permit overlap during rotation. Native TCP/TLS admission
still uses actual socket addresses because it runs before headers are available;
its independent global/socket bounds remain in force. Origin hostnames remain
reachable for compatibility, so this is not
complete origin shielding or a volumetric DDoS qualification.

Deploy only qualified, frozen `apps/web/dist` assets and
`apps/relay/dist/cloudflare.mjs` with the authenticated Wrangler profile and
explicit account in that config. Never overwrite an unrelated existing custom
domain. Publish a higher root-signed membership revision advertising the new
regional WSS URLs, preserving node identities, keys and grants; reload the
three exact relay units. The ordinary operator CLI deliberately refuses URL
changes to existing nodes, so this migration needs an explicit reviewed root
signature rather than weakening that guard. Keep the old signed revision and
configuration receipts intact. Update the staged host enrollment's viewer
origin to `https://relay.cafecode.sh`; an already running Cafe backend does not
hot-adopt that configuration.

For an opt-in public application check, put the private host enrollment at
`<private-state-root>/relay/config.json`, with the same no-follow, single-link,
0700-directory/0600-file rules as normal relay enrollment. Run:

```sh
CAFE_RELAY_PUBLIC_E2E=1 CAFE_RELAY_PUBLIC_STATE_ROOT=/absolute/private-state-root \
  nice -n 15 corepack yarn workspace @cafeai/cafe-code test src/server.test.ts \
  -t 'opens the public Cafe viewer' --maxWorkers=1
```

This owns an isolated test application/SQLite database and fresh sandboxed
Chromium profile, using normal public DNS/TLS, the actual deployed viewer and
real regional discovery. It pairs and opens the synthetic project/thread,
and exercises actual encrypted HTTP, typed RPC, attachment and branding routes.
Provider services remain fake and no real Cafe profile is opened. The public
test is excluded from ordinary test execution. Its readiness receipt observes
the exact host's completed start and adopted registrations before issuing an
invitation; scheduling startup or opening a transport is insufficient. The
observer adds no native probes or permission authority. Close its exact browser before
the test application's scoped backend is finalized. The listening router owns
early relay retirement and joins the same cached close operation as the runtime
layer, so admitted RPC requests drain before their application services retire.
Each retired stream also aborts its exact application request Effect. Request
scope cleanup is still joined separately, without the cancelled signal, before
the handler releases its slot. The ordinary router test holds a real descriptor
request, cancels that stream, observes its Effect interruption before releasing
the test gate, and then uses typed RPC on the same healthy session.

Run the focused core/native/auth tests and complete repository qualification:

```sh
nice -n 15 corepack yarn workspace @cafecode/relay test --maxWorkers=1
nice -n 15 corepack yarn workspace @cafecode/relay-server test --maxWorkers=1
nice -n 15 corepack yarn workspace @cafeai/cafe-code test src/relay/auth.test.ts src/server.test.ts --maxWorkers=1
nice -n 15 corepack yarn verify:local --fresh --typecheck-concurrency=1 --test-concurrency=1
```

The complete coordinator performs formatting, lint, audit, actual compiler
API/CLI qualification, every discovered Node program, the separate copied-native
Codex tail, complete local native browser groups, and the fresh forced desktop
build last. It uses the existing bounded local workers/barriers, not hosted CI
scheduling. Failed/skipped/partial work must remain distinguishable from passes.

The opt-in HTTPS/WSS browser test uses a preobtained public certificate for
`vps-692e150f.vps.ovh.net`, with its synthetic private key retained locally.
Supply `CAFE_RELAY_NATIVE_E2E=1`, `CAFE_RELAY_TLS_KEY` and
`CAFE_RELAY_TLS_CERT` only to `corepack yarn workspace @cafecode/web test:relay`.
It runs Chromium and Electron sequentially with fresh owned profiles, mapping
only that hostname to loopback. It uses normal TLS validation, no browser
certificate bypass, trust-store write or live ACME/provider request. The key
must never be committed; an expired fixture certificate must be renewed separately.
The dedicated entry is absent from shipped viewer assets. Ordinary `yarn test`
does not require that certificate or start Electron for this test.

After building `@cafecode/web`, the documented opt-in
`CAFE_RELAY_APP_E2E=1` with the same local TLS variables runs the `compiled Cafe`
case in `apps/server/src/server.test.ts`. It serves the actual compiled viewer,
pairs against the real Cafe router and test-owned SQLite authentication, and
opens the synthetic project/thread through encrypted HTTP and typed RPC in an
isolated Chromium profile. All provider services remain synthetic. Run it with
`corepack yarn workspace @cafeai/cafe-code test src/server.test.ts -t 'compiled Cafe' --maxWorkers=1`.
The ordinary router case retains its original deadline and needs no browser.

After building `@cafecode/relay-server`, set `CAFE_RELAY_ARTIFACT` to the absolute
`apps/relay/dist/main.mjs` path when running its `src/process.test.ts` case. This
qualifies three exact compiled service children, reload and mesh discovery;
ordinary tests continue to use the source entry without depending on build output.

Evidence must state the exact source, runtime, dependency lock, artifacts and
checks actually observed. The protocol has not had an independent security audit.
TLS/browser native allocations, application file buffers (up to 100 MiB for
ordinary attachment uploads and downloads, 25 MiB for other HTTP bodies),
decoded application state, renderer DOM, OS buffers, and provider memory are
outside the relay ciphertext-retention counter. Native WS
allocation in a browser cannot be prebounded by JavaScript. No physical erasure,
anonymity, volumetric DDoS immunity or public launch readiness is claimed.
