# Turn counter

Import [the example ZIP](../turn-counter.cafe-plugin.zip) as a server plugin.
Review and enable it, run **Show turn counter** from the command palette and
finish a turn. The count is shared across clients. **Reset turn counter**
sets it to zero for everyone. An observation gap also resets it.

Each settlement counts, including an interruption, an error or a new
settlement of a reopened turn. The plugin ignores identifiers and keeps
only a decimal count. It requests command, panel, program and turn observation
permissions. It does not receive messages or tool payloads.

## Rebuild

Use a Rust toolchain with the `wasm32-unknown-unknown` standard library.
The example was built with Rust 1.98.1. Run these commands in this directory.
The first one installs the target if your toolchain needs it.

```sh
rustup target add wasm32-unknown-unknown
rustc --edition=2024 --crate-type=cdylib --target wasm32-unknown-unknown \
  -C opt-level=z -C panic=abort -C strip=symbols \
  -C link-arg=-zstack-size=32768 -C link-arg=--max-memory=131072 \
  program.rs -o program.wasm
zip -X ../turn-counter-local.zip manifest.json commands.json panels.json program.wasm
cafe-code plugins validate ../turn-counter-local.zip
```

The small stack and explicit memory maximum bring the module within
[the handler budget](../../plugin-handlers.md). The ZIP contains the three
JSON files and the module. Leave the Rust source outside it.

The example reads two compact JSON fields with known alphabets. Its state
contains only digits. For arbitrary strings or structured data, use a JSON
parser and serializer that understand escaping.
