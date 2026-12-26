// Only the fixed Windows inbox package query runs as a child process.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
// Stream large executable checks and test canonical file identity around them.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, open, opendir, readFile, realpath } from "node:fs/promises";
// Derive paths from the Store identity even in cross-platform fixtures.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { win32 } from "node:path";
import { setImmediate } from "node:timers/promises";
import * as Schema from "effect/Schema";

export interface WindowsComputerUseInstallation {
  readonly status: "installed";
  readonly platform: "win32";
  readonly resources: string;
  readonly helper: string;
  readonly paths: {
    readonly modules: string;
    readonly launcher: string;
    readonly node: string;
    readonly repl: string;
    readonly cli: string;
  };
}

type Inspection =
  | WindowsComputerUseInstallation
  | { readonly status: "missing-app" | "missing-helper" | "incompatible" };

// OpenAI's published x64 and Arm64 MSIX 26.1218.6710.0 have the same
// AppxManifest publisher. A developer registration with the same name or
// a local directory named WindowsApps is not a Store trust anchor.
const decodePackage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.NullOr(
      Schema.Struct({
        family: Schema.Literal("OpenAI.Codex_2p2nqsd0c76g0"),
        publisher: Schema.Literal("CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B"),
        signature: Schema.Literal("Store"),
        status: Schema.Literal("Ok"),
        development: Schema.Literal(false),
        partial: Schema.Literal(false),
        arch: Schema.Literals(["x64", "arm64"]),
        version: Schema.String,
        root: Schema.String,
        local: Schema.String,
        direct: Schema.Boolean,
      }),
    ),
  ),
);

const packageQuery = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$apps = @(Get-AppxPackage -Name OpenAI.Codex -PackageTypeFilter Main)
if ($apps.Count -eq 0) { [Console]::WriteLine('null'); exit 0 }
if ($apps.Count -ne 1) { exit 1 }
$app = $apps[0]
$direct = $false
if ($app.SignatureKind -eq 'Store' -and $app.PackageFamilyName -ceq 'OpenAI.Codex_2p2nqsd0c76g0' -and !$app.IsDevelopmentMode) {
  $helper = if ($app.Architecture -eq 'Arm64') { 'codex-computer-use-arm64.exe' } else { 'codex-computer-use.exe' }
  try {
    foreach ($name in @('codex.exe', 'cua_node\bin\node.exe', 'cua_node\bin\node_repl.exe', ('cua_node\bin\node_modules\@oai\sky\bin\windows\' + $helper))) {
      $path = [IO.Path]::Combine($app.InstallLocation, 'app\resources', $name)
      $stream = [IO.FileStream]::new($path, [IO.FileMode]::Open, [Security.AccessControl.FileSystemRights]::ReadAndExecute, [IO.FileShare]::ReadWrite, 4096, [IO.FileOptions]::None)
      $stream.Dispose()
    }
    $direct = $true
  } catch { $direct = $false }
}
[Console]::WriteLine((ConvertTo-Json -Compress -InputObject @{
  family = $app.PackageFamilyName
  publisher = $app.Publisher
  signature = $app.SignatureKind.ToString()
  status = $app.Status.ToString()
  development = $app.IsDevelopmentMode
  partial = $app.IsPartiallyStaged
  arch = $app.Architecture.ToString().ToLowerInvariant()
  version = $app.Version.ToString()
  root = $app.InstallLocation
  local = [Environment]::GetFolderPath('LocalApplicationData')
  direct = $direct
}))
`;

function queryPackage(): Promise<string> {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!root || !/^[A-Za-z]:\\[^:\0]+$/u.test(root)) throw new Error("Missing Windows directory.");
  const system = win32.join(root, "System32");
  const powershell = win32.join(system, "WindowsPowerShell", "v1.0");
  return new Promise((resolve, reject) => {
    execFile(
      win32.join(powershell, "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", packageQuery],
      {
        shell: false,
        windowsHide: true,
        cwd: system,
        env: {
          SystemRoot: root,
          WINDIR: root,
          PATH: system,
          PSModulePath: win32.join(powershell, "Modules"),
        },
        timeout: 5000,
        maxBuffer: 16 * 1024,
      },
      (error, output) => (error ? reject(error) : resolve(output)),
    );
  });
}

function incompatible(): never {
  throw new Error("Incompatible Windows Computer Use installation.");
}

async function regularFile(file: string) {
  const info = await lstat(file, { bigint: true });
  if (
    !info.isFile() ||
    info.size === 0n ||
    (await realpath(file)).toLowerCase() !== file.toLowerCase()
  )
    incompatible();
  return info;
}

// The Windows loader searches the executable directory before system DLLs.
// ChatGPT stages no DLLs or redirection files beside these executables.
export async function checkComputerUseBinaryDirectory(directory: string) {
  if (
    !(await lstat(directory)).isDirectory() ||
    (await realpath(directory)).toLowerCase() !== directory.toLowerCase()
  )
    incompatible();
  let count = 0;
  for await (const entry of await opendir(directory)) {
    if (++count > 64 || /\.(?:dll|local|manifest)$/iu.test(entry.name)) incompatible();
  }
}

// WindowsApps can deny direct executable launches. ChatGPT already stages
// these files for the current user. The cache is mutable, so the folder's
// name alone cannot establish trust. Never cache a successful comparison.
export async function verifyComputerUseExecutable(
  file: string,
  digest: string,
  signal = AbortSignal.timeout(10_000),
) {
  signal.throwIfAborted();
  const before = await regularFile(file);
  if (before.nlink !== 1n || before.size > 768n * 1024n * 1024n) incompatible();
  const handle = await open(file, "r");
  try {
    const info = await handle.stat({ bigint: true });
    if (info.dev !== before.dev || info.ino !== before.ino) incompatible();
    const hash = createHash("sha256");
    // An already-aborted signal on FileHandle.createReadStream can emit an
    // unhandled error before its first iterator attaches. Check the shared
    // deadline between bounded reads, keeping descriptor ownership here.
    const size = Number(before.size);
    const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
    for (let offset = 0; offset < size;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - offset),
        offset,
      );
      if (bytesRead === 0) incompatible();
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    signal.throwIfAborted();
    const after = await regularFile(file);
    if (
      hash.digest("hex") !== digest ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.ctimeNs !== before.ctimeNs ||
      after.size !== before.size
    )
      incompatible();
  } finally {
    await handle.close();
  }
}

// Only the registered package's protected block map supplies expected
// SHA-256 values. Large files have b4:FileHash. A single-block manifest
// uses Block.Hash. An unsupported block-map format never authorizes a copy.
async function packageDigests(xml: string, roles: ReadonlySet<string>) {
  const { SaxesParser } = await import("saxes");
  const parser = new SaxesParser();
  const digests = new Map<string, string>();
  let root = false;
  let current: string | undefined;
  let element: string;
  parser.on("doctype", incompatible);
  parser.on("opentag", ({ name, attributes }) => {
    if (!root) {
      if (
        name !== "BlockMap" ||
        attributes.HashMethod !== "http://www.w3.org/2001/04/xmlenc#sha256"
      )
        incompatible();
      root = true;
    }
    if (name === "File") {
      const file = attributes.Name?.replaceAll("\\", "/");
      current = file && roles.has(file) ? file : undefined;
      if (current && (!attributes.Size || !/^[1-9]\d*$/u.test(attributes.Size))) incompatible();
      element = Number(attributes.Size) > 65536 ? "b4:FileHash" : "Block";
    } else if (current && name === element) {
      const digest = attributes.Hash;
      if (!digest || !/^[a-zA-Z0-9+/]{43}=$/u.test(digest) || digests.has(current)) incompatible();
      digests.set(current, Buffer.from(digest, "base64").toString("hex"));
    }
  });
  parser.on("closetag", ({ name }) => {
    if (name === "File") current = undefined;
  });
  // Let other provider sessions drain events during a multi-MiB map read.
  for (let index = 0; index < xml.length; index += 64 * 1024) {
    parser.write(xml.slice(index, index + 64 * 1024));
    await setImmediate();
  }
  parser.close();
  return (file: string) => digests.get(file) ?? incompatible();
}

const nativeHost = {
  queryPackage,
  checkDirectory: checkComputerUseBinaryDirectory,
  async checkFile(file: string) {
    await regularFile(file);
  },
  verify: verifyComputerUseExecutable,
  async blockMap(file: string) {
    if ((await regularFile(file)).size > 8n * 1024n * 1024n) incompatible();
    return readFile(file, "utf8");
  },
};

async function inspect(host: typeof nativeHost): Promise<Inspection> {
  const pkg = decodePackage(await host.queryPackage());
  if (!pkg) return { status: "missing-app" };
  const expected = `OpenAI.Codex_${pkg.version}_${pkg.arch}__2p2nqsd0c76g0`;
  if (
    !/^\d{1,5}(?:\.\d{1,5}){3}$/u.test(pkg.version) ||
    !/^[A-Za-z]:\\(?:Program Files\\)?WindowsApps$/iu.test(win32.dirname(pkg.root)) ||
    win32.basename(pkg.root) !== expected ||
    (!pkg.direct &&
      (!/^[A-Za-z]:\\[^:\0]+$/u.test(pkg.local) || win32.normalize(pkg.local) !== pkg.local))
  )
    incompatible();

  const resources = win32.join(pkg.root, "app/resources");
  // Never trust cached JavaScript, including the privileged service/bootstrap.
  const modules = win32.join(resources, "cua_node/bin/node_modules");
  const launcher = win32.join(modules, "@oai/cua-repl/bin/cua-repl.mjs");
  const helperName = pkg.arch === "x64" ? "codex-computer-use.exe" : "codex-computer-use-arm64.exe";
  const helperRole = `bin/node_modules/@oai/sky/bin/windows/${helperName}`;
  function installation(runtime: string, bin: string): WindowsComputerUseInstallation {
    return {
      status: "installed",
      platform: "win32",
      resources,
      helper: win32.join(runtime, helperRole),
      paths: {
        modules,
        launcher,
        node: win32.join(runtime, "bin/node.exe"),
        repl: win32.join(runtime, "bin/node_repl.exe"),
        cli: win32.join(bin, "codex.exe"),
      },
    };
  }
  for (const file of [
    launcher,
    ...["sky", "cua", "cua-repl"].map((name) => win32.join(modules, "@oai", name, "package.json")),
    win32.join(
      modules,
      "@oai/sky/dist/project/cua/sky_js/src/targets/windows/internal/helper_transport.js",
    ),
  ])
    await host.checkFile(file);

  // Some Windows builds use the registered core in place. Test each actual
  // executable's access under Cafe's user token without launching any of them.
  if (pkg.direct) {
    const result = installation(win32.join(resources, "cua_node"), resources);
    const { node, repl, cli } = result.paths;
    for (const file of [result.helper, node, repl, cli]) await host.checkFile(file);
    return result;
  }

  // Match the desktop's content-addressed cache layout. The CLI and CUA
  // directories have independent keys and can be updated independently.
  const runtimeFiles = ["manifest.json", "bin/node.exe", "bin/node_repl.exe"];
  const cliFiles = [
    "codex.exe",
    "codex-code-mode-host.exe",
    "codex-windows-sandbox-setup.exe",
    "codex-command-runner.exe",
  ];
  const runtimeRoot = "app/resources/cua_node/";
  const cliRoot = "app/resources/";
  const digest = await packageDigests(
    await host.blockMap(win32.join(pkg.root, "AppxBlockMap.xml")),
    new Set([
      ...runtimeFiles.map((file) => runtimeRoot + file),
      ...cliFiles.map((file) => cliRoot + file),
      runtimeRoot + helperRole,
    ]),
  );
  const local = win32.join(pkg.local, "OpenAI/Codex");
  function cache(folder: string, prefix: string, files: string[]) {
    const key = createHash("sha256");
    for (const file of files)
      key
        .update(file)
        .update("\0")
        .update(digest(prefix + file))
        .update("\0");
    return win32.join(local, folder, key.digest("hex").slice(0, 16));
  }
  const runtime = cache("runtimes/cua_node", runtimeRoot, runtimeFiles);
  const bin = cache("bin", cliRoot, cliFiles);
  const result = installation(runtime, bin);
  try {
    for (const path of [win32.dirname(result.helper), win32.dirname(result.paths.node), bin]) {
      await host.checkDirectory(path);
    }
    // Bound the entire hash pass, including the much larger support CLI.
    const signal = AbortSignal.timeout(10_000);
    await host.verify(result.helper, digest(runtimeRoot + helperRole), signal);
    await host.verify(result.paths.node, digest(runtimeRoot + "bin/node.exe"), signal);
    await host.verify(result.paths.repl, digest(runtimeRoot + "bin/node_repl.exe"), signal);
    for (const file of cliFiles)
      await host.verify(win32.join(bin, file), digest(cliRoot + file), signal);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { status: "missing-helper" };
    throw error;
  }
  return result;
}

let activeInspection: Promise<Inspection> | undefined;
export function inspectWindowsComputerUse(host = nativeHost): Promise<Inspection> {
  // Multiple accounts can start together. Only coalesce overlapping probes.
  if (host === nativeHost && activeInspection) return activeInspection;
  const result = inspect(host).catch((): Inspection => ({ status: "incompatible" }));
  if (host !== nativeHost) return result;
  activeInspection = result.finally(() => {
    activeInspection = undefined;
  });
  return activeInspection;
}
