// Native file identity requires no-follow flags, held handles and bigint stat data.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { constants } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import path from "node:path";

// Project dot directories can contain ordinary deliverables. Keep common
// credential stores and repository internals private even in Full access.
const privateDotPath =
  /^\.(?:git|gitconfig|git-credentials|ssh|aws|azure|gnupg|kube|docker|netrc|npmrc|pypirc|env(?:\..*)?|credentials(?:\.json)?|secrets?|.*_history)$/iu;

// Only the server can establish membership in a registered workspace. The
// desktop's one-shot reader and external link classification stay strict.
export function allowedChatFileParts(
  relative: string,
  scope: "full-access-workspace" | "standard" = "standard",
) {
  const windows = process.platform === "win32";
  const parts = relative.split(path.sep);
  return (
    relative.length > 0 &&
    parts.length <= 96 &&
    !parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        (part.startsWith(".") &&
          (scope !== "full-access-workspace" || privateDotPath.test(part))) ||
        (windows && (/[. ]$/u.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/iu.test(part))) ||
        /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|auth\.json|credentials(?:\.json)?|env|.*\.(?:key|p12|pfx|pem))$/iu.test(
          part,
        ),
    )
  );
}

function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

const descriptorPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;

/**
 * Open one regular file below an explicit workspace root and lend its held
 * descriptor to `use`. The file, its size and timestamps, and every parent
 * directory must be the same before and after that read, so a result is only
 * returned for bytes that really belonged to this path.
 */
export async function withWorkspaceFile<A>(
  source: string,
  roots: readonly string[],
  maxBytes: number,
  use: (handle: FileHandle, size: number) => Promise<A>,
): Promise<A> {
  if (!source || source.length > 32_768 || /[\p{Cc}]/u.test(source) || !path.isAbsolute(source))
    throw new Error("image unavailable");
  if (process.platform === "win32" && (/^\\\\[?.]/u.test(source) || source.slice(2).includes(":")))
    throw new Error("image unavailable");
  const target = path.normalize(source);
  const configuredRoot = roots.find(
    (root) => path.isAbsolute(root) && inside(path.resolve(root), target),
  );
  if (!configuredRoot) throw new Error("image unavailable");
  const root = await realpath(configuredRoot);
  const relative = path.relative(path.resolve(configuredRoot), target);
  const parts = relative.split(path.sep);
  const handles: FileHandle[] = [];
  const identities: Array<{ name: string; dev: bigint; ino: bigint }> = [];
  const noFollow = constants.O_NOFOLLOW ?? 0;

  const checkIdentities = async () => {
    for (const expected of identities) {
      const current = await lstat(expected.name, { bigint: true });
      if (current.isSymbolicLink() || current.dev !== expected.dev || current.ino !== expected.ino)
        throw new Error("image unavailable");
    }
  };
  try {
    let directory = root;
    // Linux traverses relative to held parents through procfs. macOS /dev/fd
    // cannot look up children: hold directory descriptors and verify named
    // identities before/after the read. Windows uses those namespace checks
    // without POSIX directory handles or chmod.
    for (let index = 0; index < parts.length; index++) {
      const name = index === 0 ? root : path.join(directory, parts[index - 1]!);
      const before = await lstat(name, { bigint: true });
      if (!before.isDirectory() || before.isSymbolicLink()) throw new Error("image unavailable");
      identities.push({ name, dev: before.dev, ino: before.ino });
      if (process.platform !== "win32") {
        const heldName =
          index === 0 || process.platform !== "linux"
            ? name
            : path.join(descriptorPath(handles.at(-1)!), parts[index - 1]!);
        const held = await open(heldName, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
        handles.push(held);
        const info = await held.stat({ bigint: true });
        if (info.dev !== before.dev || info.ino !== before.ino)
          throw new Error("image unavailable");
      }
      directory = name;
    }
    const name = path.join(root, relative);
    const before = await lstat(name, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(maxBytes))
      throw new Error("image unavailable");
    const handle = await open(
      process.platform === "linux"
        ? path.join(descriptorPath(handles.at(-1)!), parts.at(-1)!)
        : name,
      constants.O_RDONLY | noFollow | constants.O_NONBLOCK,
    );
    handles.push(handle);
    const info = await handle.stat({ bigint: true });
    if (
      !info.isFile() ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      info.size !== before.size
    )
      throw new Error("image unavailable");
    await checkIdentities();
    const result = await use(handle, Number(info.size));
    const after = await handle.stat({ bigint: true });
    await checkIdentities();
    const current = await lstat(name, { bigint: true });
    if (
      after.size !== info.size ||
      after.mtimeNs !== info.mtimeNs ||
      after.ctimeNs !== info.ctimeNs ||
      current.isSymbolicLink() ||
      current.dev !== info.dev ||
      current.ino !== info.ino
    )
      throw new Error("image unavailable");
    return result;
  } finally {
    for (const handle of handles.toReversed()) await handle.close();
  }
}

/** Fill `target` from `offset`, returning fewer bytes only at end of file. */
export async function readFully(handle: FileHandle, target: Uint8Array, offset: number) {
  let length = 0;
  while (length < target.length) {
    const read = await handle.read(target, length, target.length - length, offset + length);
    if (!read.bytesRead) break;
    length += read.bytesRead;
  }
  return length;
}
