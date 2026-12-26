# Windows-Specific Notes

Windows is lower priority than macOS and Linux. Scope Windows fixes narrowly so they never regress macOS or Linux behavior, document how POSIX paths stay unchanged, and verify with native Windows CI when qualifying OS-specific behavior.

## Processes, Shells & Shims

The optional [terminal panel](plugin-terminal.md) requires a macOS or Linux
server. Its broker relies on a dedicated POSIX process group and completion of
bounded TTY writes. Windows servers decline startup. The existing external
terminal launcher is independent.

An [external ACP provider](plugin-providers.md) on Windows must point to an
installed native `.exe` or `.com` on an absolute drive path. JSON paths can
use forward slashes, such as `C:/Tools/Example/agent.exe`. Batch shims, UNC
paths and alternate data streams are refused. POSIX installs continue to
use ordinary absolute executable paths.

- **Never fall back to raw shells.** Native `.exe`/`.com` executables launch directly with `shell: false` and literal structured argv. `.cmd`/`.bat` shims cannot be spawned directly with `shell: false`:
  - Codex uses the shared `makeCodexCommand` builder (`docs/codex-command-fixtures.md`).
  - Known VS Code-family editor batch shims resolve via bounded, non-evaluating inspection to their native executable and CLI entrypoint inside the installation.
  - JavaScript CLI tools (e.g. Oxlint fixtures, server TypeScript build helpers) should invoke their entrypoint directly via `process.execPath`.
- **Quoting `cmd.exe /c` payloads:** When invoking a quoted `.cmd` shim through `cmd.exe /c`, wrap the entire command string in outer quotes (e.g. `""C:\path\codex.cmd" --version"`) and set `windowsVerbatimArguments: true` in Node so Node does not escape the outer quotes.
- **Direct PowerShell:** Spawn `powershell.exe` directly with `shell: false` for CIM process-table diagnostics and `cafe-code killall`—never route PowerShell pipelines through `cmd.exe`. Interactive managed-provider login windows launch through a short-lived `.cmd` running `cmd.exe start` with an encoded PowerShell command so a GUI/background backend spawns a visible console.
- **Attached empty CLI flags:** Pass `--tools=` as a single attached argument to Claude metadata helpers rather than `["--tools", ""]`, because Windows CLI shims can discard empty argv elements.
- **Stdin EOF & exit:** Helpers launched through `cmd.exe` must exit explicitly rather than waiting indefinitely for stdin EOF.
- **Process ownership:** Daemon/supervisor ownership binds PID to exact OS creation `FILETIME` and authenticated bootstrap generation under an OS-held interprocess guard (`docs/decisions/windows-daemon-process-identity.md`). Inconclusive helper or access results never authorize killing a PID or spawning a competitor.

## Paths, Filesystems & Permissions

- **ACLs instead of POSIX modes/symlinks:** Keep Cafe data, attachments, and derivatives under Cafe's user-owned inherited ACL rather than applying POSIX `chmod` or requiring Developer Mode/admin symlink privileges. Leave provider-readable attachment derivatives user-writable on Windows so cleanup succeeds.
- **Shadow homes:** Use directory junctions for shared directories, hard links or copies for shared files, and real copies for `auth.json`.
- **Path normalization & safety:**
  - Reject Windows device namespaces and alternate data streams (ADS) on file targets; never treat Windows path separators in uploaded filenames as server paths.
  - Use `fileURLToPath` instead of `URL.pathname` (which keeps a leading slash before the drive letter).
  - Resolve canonical directories with `node:fs/promises.realpath` (avoiding 8.3 short-name/case drift), compare stable bigint filesystem identity for safety checks without passing opaque IDs as working directories, and reject macOS volume-UUID tags on Windows.
  - Workspace file creation publishes a completed temporary file via a non-replacing hard link. This requires hard-link support on the workspace volume. A dangling link appearing late must never redirect a write. Existing-file overwrites keep their descriptor identity checks.
- **Inherited handles & cleanup races:**
  - Windows `Stats.isFIFO()`/`isSocket()` return `false` for inherited named-pipe bootstrap handles; match libuv's named-pipe stat tuple after fd4 admission. Windows has no `/proc/self/fd`, so descriptors handed to a stream become stream-owned.
  - Exited Windows children can briefly keep file/directory handles open (`EBUSY`/`EPERM`/`ENOTEMPTY`). Scoped Windows test/smoke cleanup helpers may perform bounded retries; keep macOS/Linux single-pass.
- **Encoding quirks:** Windows-native JSON writers may emit a UTF-8 BOM (tolerate optional BOM in Windows artifact/smoke JSON helpers). Localized CLI stderr may use the active Windows code page—fall back from UTF-8 only on invalid UTF-8 bytes.

## Bundled Runtime & NSIS Packaging

- **Windows-only bundled mode:** `runtimeSource: "bundled"` and managed-provider login are Windows-only (`%LOCALAPPDATA%\CafeCode\managed`); macOS/Linux must report bundled mode as unsupported. Explicitly pass `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, and `CAFE_CODE_MANAGED_RUNTIME_ROOT` / `CAFE_CODE_BUNDLED_*` env vars to Windows desktop backend children; isolated `ELECTRON_RUN_AS_NODE=1` children retain only required `SystemRoot`/`WINDIR` entries.
- **Autodetection & Grok:** Prefer `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>` ahead of `C:\Program Files\WindowsApps` (MSIX paths can fail with Access Denied); explicit `binaryPath` remains authoritative. Grok Build is outside the managed runtime and requires a native `grok.exe`.
- **NSIS packaging (`electron-builder`):** Omit `electron` from staged runtime `dependencies` (keep it only in `devDependencies`). Unsigned builds use `win.signExecutable=false` (not `signAndEditExecutable=false`) and `CAFE_CODE_DESKTOP_SIGNED=false`. Run managed-provider bootstrap hidden in-process under an OS `FileShare.None` guard.
- **Source launcher:** `Start-CafeCode.ps1` must pick one `Get-Command` Node executable deterministically when multiple matches exist.

## Desktop Titlebar Overlay (`wco`)

- Windows Electron surfaces that occupy the titlebar (top-edge Desk panes, Atrium, expanded Markdown table dialog) reserve the visible `wco` overlay (`titlebar-area-x`/`y`/`width`/`height`, fallback 40px caption / 138px right controls) and keep interactive controls and portalled dialogs non-draggable.

## Testing Notes

- Build expected paths via the host `Path` / `node:path` API and use host-native scoped temporary directories (never hard-coded `/tmp` or POSIX slashes).
- Skip symlink-privilege assertions **only** when Windows throws `EPERM` on symlink creation; keep all other filesystem errors fatal and full symlink tests active on POSIX and symlink-enabled Windows hosts.
- Keep Windows-only longer subprocess timeouts and CI scheduling caps (`corepack yarn test --concurrency=2 -- --maxWorkers=2`) scoped to `win32`.
