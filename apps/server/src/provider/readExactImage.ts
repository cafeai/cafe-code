// Native attachment boundary: descriptor identity and nonblocking no-follow open.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { constants } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, open } from "node:fs/promises";

export async function readExactImage(path: string, size: number): Promise<string> {
  const named = await lstat(path, { bigint: true });
  if (!named.isFile() || named.nlink !== 1n || named.size !== BigInt(size))
    throw new Error("Attachment identity is invalid.");
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const matches = (observed: typeof named) =>
      observed.isFile() &&
      observed.nlink === 1n &&
      observed.dev === named.dev &&
      observed.ino === named.ino &&
      observed.size === named.size &&
      observed.mtimeNs === named.mtimeNs &&
      observed.ctimeNs === named.ctimeNs;
    if (!matches(await handle.stat({ bigint: true })))
      throw new Error("Attachment identity changed.");
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== size || !matches(await handle.stat({ bigint: true })))
      throw new Error("Attachment bytes changed.");
    return bytes.subarray(0, offset).toString("base64");
  } finally {
    await handle.close();
  }
}
