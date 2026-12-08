# OpenCode memory through idle retirement and resume

Measured on Linux x64 with the native OpenCode 1.19.6 executable and Cafe
source `1b93ddf9`. An isolated Debug backend and provider daemon opened real
local `opencode serve` children. The fixture used a loopback-only network
namespace, fresh private homes, and a local synthetic model response endpoint.
The user profile, provider credentials, user chats, and paid APIs did not
participate. Cafe management MCP was disabled to isolate the native process.

The first chat submitted 16 short prompts producing roughly 2.3 KB of response
text each. Three other local chats each completed one turn, creating a total of
four eligible warm owners. The normal production sweep, thresholds, and
ownership checks were used; the test did not force-close the measured child or
write an artificial idle timestamp.

| Point                                     | Proportional RAM (PSS) | Anonymous PSS |
| ----------------------------------------- | ---------------------- | ------------- |
| Primary owner after turn 1                | 454 MiB                | 414 MiB       |
| After turn 4                              | 455 MiB                | 415 MiB       |
| After turn 8                              | 459 MiB                | 420 MiB       |
| After turn 16                             | 473 MiB                | 434 MiB       |
| Primary owner just before idle retirement | 385 MiB                | 369 MiB       |
| Fresh owner after the first resumed turn  | 482 MiB                | 466 MiB       |

The four idle native owners together sampled at about 1.70 GiB PSS. The
oldest owner retired after 235 seconds idle: the 120-second pressure threshold
sets eligibility, and the next two-minute sweep applies it. Cafe's durable
binding became stopped and the exact original process exited. The three newer
owners remained live. About 385 MiB PSS was attributable to the retired
process just before cleanup; PSS is a proportional charge and is not a direct
measurement of the host's net immediately available RAM.

Resume kept the same native session ID, all 32 prior Cafe transcript rows
byte-for-byte, and the previous replies in the next model request. The first
resumed turn completed in 2.10 s, versus about 0.17 s for warm fixture turns
4, 8, and 16. These measurements include Cafe admission, native startup where
needed, and SQLite settlement; they do not predict real model latency.

The first completed turn accounted for most of the warm footprint; the next
15 turns added about 20 MiB before idle memory fell. This short series does
not establish long-session heap growth or a leak. The confirmed opportunity is
to retire whole idle owners safely. A shared OpenCode server would also have
to preserve separate chat tools, credentials, working-directory state, and
failure ownership; these measurements do not qualify that design.
