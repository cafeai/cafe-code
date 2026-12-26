# Terminal panels

[Hatch](examples/hatch.cafe-plugin.zip) adds an **Open chat terminal** command.
Its [source](examples/hatch/) contains three JSON files. Cafe supplies the shell,
input controls and display. The package has no access to keystrokes or output.

## Try it

1. On a Mac or Linux server with `/bin/bash`, sign in as the owner on that
   computer. Under **Settings → Plugins → On this server**, import Hatch.
2. Check the digest and permission list. Install the package, then enable the
   reviewed revision and approve native access. A replacement needs fresh approval.
3. In a saved chat, run **Open chat terminal** from the command palette.
   Choose **Start terminal** to start a shell in the chat's working folder.
   A standalone chat needs an existing workspace.
4. Type `pwd`, resize the panel and run `stty size`. Choose **Stop terminal** to
   end the shell. Leaving the active panel also ends it. Returning or reconnecting
   requires a new click.

**Commands run with your operating system privileges.** Check what you paste
and which folder you are working in. The terminal can read and modify your
files and use the network. Cafe does not sandbox it or undo its effects.
Do not use this short-lived shell to manage services.

## Author a panel

Declare `commands.register`, `panels.open` and `terminal.open`, then reference
an ordinary `openPanel` command and a chat panel using contribution API 1.

```json
[
  {
    "id": "shell",
    "title": "Chat terminal",
    "scope": "chat",
    "blocks": [{ "type": "terminal" }]
  }
]
```

Each chat panel accepts one terminal. Workspace panels cannot contain one.
The block has no other fields. Shell names, arguments, directories, environment
variables, startup scripts and automatic input are invalid. To package and
validate a local copy from the repository root, run

```sh
(cd docs/examples/hatch && zip -X ../hatch-local.zip manifest.json commands.json panels.json)
cafe-code plugins validate docs/examples/hatch-local.zip
```

## Session lifetime and limits

- The server resolves the working folder from the chat, including its worktree.
  Only an authenticated owner on the host can open or control the terminal.
  Each stream belongs to one connection, environment, chat, panel, plugin
  digest and activation. The host checks the live grant and owner again before
  accepting input. An unrelated plugin update leaves the session intact.
- Stop, panel removal, a hidden page, loss of the controlling connection or
  activation revocation ends the session. The server also rechecks the chat
  and owner periodically. Unacknowledged output and missing heartbeats expire
  the session even if a connection stalls.
- Cafe launches a non-login Bash shell with profile loading, persistent
  history, history expansion and job control disabled. The server passes
  selected host variables for home, user, search path and locale.
  Normal foreground and background jobs share the shell's process group.
  On forced closure Cafe terminates that group. Programs that create their
  own sessions or deliberately leave the group can survive.
- Each connection has two slots. One package can use four slots across
  connections, and each server registry has eight. Each display holds up
  to 300 columns, 120 rows and 1,000 lines of scrollback in memory.
- One output frame of up to 16,384 UTF-16 code units can await the renderer.
  The host pauses reads until xterm processes the frame. Input waits for
  the previous write and uses frames of up to 1,024 code units. A pending
  input queue above 32,768 code units closes the terminal. Cafe stores no
  transcript and never retries ambiguous writes.

The [wire schemas](../packages/contracts/src/behaviorTerminal.ts) describe
host communication. They are private to Cafe. Extensions receive no transport
handles. To run the real process cleanup test in a temporary workspace, use

```sh
nice -n 10 corepack yarn workspace @cafeai/cafe-code exec vitest run --config vitest.e2e.config.ts integration/behaviorTerminal.e2e.test.ts
```
