# WebAssembly handlers for server plugins

A program receives one input and the previous state. It returns the complete
next state and a list of text blocks for a shared workspace panel. Use a
[collection](behavior-plugins.md) when you need thread references and
navigation. A program gets opaque identifiers and cannot open a thread itself.

## Try the turn counter

1. Download the [turn counter ZIP](examples/turn-counter.cafe-plugin.zip).
   Inspect the [source](examples/turn-counter/) and [build instructions](examples/turn-counter/README.md).
2. In Settings → Plugins, import the server ZIP, review the grant, install
   it and enable it. Run **Show turn counter** from the command palette.
3. Finish a turn. Every connected client sees the counter advance once.
   Streaming text does not advance it. **Reset turn counter** sets it to
   zero for everyone. The count also resets after a gap.

The [manifest](examples/turn-counter/manifest.json) uses format 3 and host API 1.
Its `contributes.program` entry is

```json
{
  "api": 1,
  "file": "program.wasm",
  "stateVersion": 1,
  "events": ["turn.settled"]
}
```

Declare `program.run`, `panels.open` and `commands.register`. Add
`turns.observe` if subscribing to settlements or reopens. Use an empty
`events` array for a command-only program. Include a workspace panel with
a `{"type":"program"}` block, an `openPanel` command and, for each
interactive action, a command with `{"kind":"invoke"}`. A static
`command` block can refer to a declared command by ID. Keep the program
and JSON documents in the ZIP. The server never loads JavaScript from it.

Use `cafe-code plugins validate path/to/plugin.zip` before importing. Review
checks the binary structure, export signatures and resource declarations.
Compilation and execution start only on an approved operation. A structurally
valid module can still trap or produce an invalid result.

To explicitly execute one isolated step offline, run the following with a
synthetic [fixture](examples/turn-counter.step.json). The result contains
`"state":"4"` and the next view. This command uses the packaged worker
without installing the ZIP or opening a server profile.

```sh
cafe-code plugins schema program-input
cafe-code plugins run-step docs/examples/turn-counter.cafe-plugin.zip docs/examples/turn-counter.step.json
```

## Handler ABI 1

Export one ordinary, bounded wasm32 linear memory as `memory` and two
functions with these signatures.

| Export   | Parameters                                  | Result                                |
| -------- | ------------------------------------------- | ------------------------------------- |
| `alloc`  | `i32` request length in bytes               | `i32` address of writable input space |
| `reduce` | `i32` request address, `i32` request length | `i64` packed response                 |

The host calls `alloc`, writes compact UTF-8 JSON at its returned address
and calls `reduce`. Return `(address as u64) << 32 | length as u64` with
the response byte address in the high half. The host copies the range
before discarding the instance. Neither buffer needs a trailing NUL.
Input and output may overlap. The host checks the current memory size
after each call, including when a function grows memory.

A request looks like this.

```json
{
  "state": "3",
  "input": {
    "type": "turn.settled",
    "sequence": 17,
    "threadId": "t1",
    "turnId": "u8",
    "outcome": "completed"
  }
}
```

| Input type      | Other fields                                | Meaning                                                       |
| --------------- | ------------------------------------------- | ------------------------------------------------------------- |
| `initialize`    | None                                        | Establish initial state and view.                             |
| `migrate`       | `fromVersion`                               | Convert a copy of the previous state and regenerate the view. |
| `command`       | `id`                                        | A client invoked this plugin's declared command.              |
| `turn.settled`  | `sequence`, `threadId`, `turnId`, `outcome` | The turn completed, errored or was interrupted.               |
| `turn.reopened` | `sequence`, `threadId`, `turnId`            | A settled turn became active again.                           |
| `gap`           | `sequence`                                  | Observations may be missing. Repair or clear dependent state. |

Outcomes are `completed`, `error` and `interrupted`. Event sequence numbers
can skip values. Use the explicit gap input for lost history. Identifiers
are opaque per-plugin tokens. The request carries no messages, tools,
credentials, paths or client handles. Keep the state version in the
range 1–65535 and change it when the representation changes.

Return a single strict JSON document, for example

```json
{
  "state": "4",
  "view": [
    { "type": "heading", "text": "Settlements since reset" },
    { "type": "text", "text": "4" }
  ]
}
```

The state is an opaque string of at most 8192 UTF-8 bytes. Return 0–16
blocks. Each block has exactly a `type` of `heading` or `text` and nonempty
trimmed `text` of at most 512 UTF-16 code units. Use single-line strings
without controls, bidirectional formatting characters or unpaired surrogates.
The host rejects malformed UTF-8, duplicate keys and extra fields. State
can contain a compact JSON string for structured data. Keep confidential
information out of programs and views.

## Execution limits

- Up to 128 KiB of module bytes inside the normal 256 KiB ZIP and expanded
  package budgets. Up to 24 KiB per input and 64 KiB per output, measured
  after JSON encoding.
- Exactly one non-shared memory with an explicit maximum of at most 16
  64 KiB pages (1 MiB). At most one bounded `funcref` table with up to
  256 entries. No imports, start function, exception tags or GC types.
- Up to 128 sections, 256 numeric function signatures, 1024 functions,
  64 exports, 32 parameters, 8 results and 256 locals per function.
  Signature and local types are `i32`, `i64`, `f32` and `f64`.
- Each call uses a fresh server worker. The one-second wall-clock budget
  includes startup, compilation, allocation, reduction and response transfer.
  The host requests termination when the deadline expires and waits for exit
  before reusing a slot. Timing depends on host load. There is no instruction
  metering. At most two invocations run at once and 64 wait in arrival order.

The only persistent data the module can return is the validated state and
view. There is no network, filesystem, timer, shell, provider or host callback
API. A failed command leaves the prior state intact. The server retries a
failed event once in a new worker before halting delivery at the failed
cursor. A failed migration leaves the previous active revision in place.
