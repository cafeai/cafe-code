# Keyboard shortcuts

Open **Settings → Keyboard** to review shortcuts, change a binding or restore a default.

The default shortcuts include `mod+k` for the command palette, `mod+n` for a new chat
and `mod+shift+m` for the model picker. See the [current defaults](packages/shared/src/keybindings.ts)
for the complete list and the conditions that apply while composing a message.

## Where shortcuts are saved

- The desktop app saves changes in `userdata/device-keybindings.json` under the
  [active profile root](docs/data-profiles.md). It falls back to
  `userdata/keybindings.json` when it cannot read the device file.
- The browser saves device shortcuts in local storage. Without device rules it
  uses the server's shortcuts when available.
- The server reads `keybindings.json` from its state directory, normally
  `userdata/`. A standalone server running with a development URL and no
  explicit profile uses `dev/`.

## File format

The file contains a JSON array of [shortcut rules](packages/contracts/src/keybindings.ts).
This example binds the command palette to `mod+shift+k`.

```json
[{ "key": "mod+shift+k", "command": "commandPalette.toggle" }]
```
