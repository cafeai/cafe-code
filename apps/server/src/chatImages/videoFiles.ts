// @effect-diagnostics nodeBuiltinImport:off
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import {
  CHAT_VIDEO_MAX_BYTES,
  CHAT_VIDEO_PART_BYTES,
  type ChatVideoMetadata,
} from "@cafecode/contracts";
import { readFully, withWorkspaceFile } from "@cafecode/shared/workspaceFile";
import { parseVideoContainer } from "@cafecode/shared/videoContainer";

const COPY_BYTES = 1024 * 1024;
const DIGEST = /^[0-9a-f]{64}$/u;
const PARTIAL = /^\.[0-9a-f-]{36}\.partial$/u;

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

function storedPath(directory: string, digest: string) {
  if (!DIGEST.test(digest)) throw new Error("video unavailable");
  return path.join(directory, digest);
}

/** Never follow a replaced storage directory to somewhere else. */
async function verifyDirectory(directory: string) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("video unavailable");
}

async function hasStoredFile(name: string, size: number) {
  try {
    const info = await lstat(name);
    return info.isFile() && info.size === size;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function removeFile(name: string) {
  await unlink(name).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
}

/**
 * Copy one workspace video into Cafe's private storage under its SHA-256.
 *
 * Unlike images, these bytes stay out of SQLite: writing tens of megabytes
 * there would hold the database's only writer while replies are streaming.
 * The copy uses one fixed buffer, and the final name appears only after the
 * source passed every check, so readers never see an incomplete file.
 */
export async function importWorkspaceVideo(
  directory: string,
  source: string,
  roots: readonly string[],
): Promise<{ digest: string; metadata: Omit<ChatVideoMetadata, "source"> }> {
  const partial = path.join(directory, `.${randomUUID()}.partial`);
  let created = false;
  try {
    const imported = await withWorkspaceFile(
      source,
      roots,
      CHAT_VIDEO_MAX_BYTES,
      async (video, sizeBytes) => {
        const header = await parseVideoContainer(async (offset, length) => {
          const bytes = new Uint8Array(length);
          return bytes.subarray(0, await readFully(video, bytes, offset));
        }, sizeBytes);
        if (!header) throw new Error("video unavailable");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await verifyDirectory(directory);
        const copy = await open(partial, "wx", 0o600);
        created = true;
        const hash = createHash("sha256");
        try {
          const buffer = new Uint8Array(Math.min(COPY_BYTES, sizeBytes));
          let offset = 0;
          while (offset < sizeBytes) {
            const chunk = buffer.subarray(0, Math.min(buffer.length, sizeBytes - offset));
            if ((await readFully(video, chunk, offset)) !== chunk.length)
              throw new Error("video unavailable");
            hash.update(chunk);
            await copy.writeFile(chunk);
            offset += chunk.length;
          }
          await copy.sync();
        } finally {
          await copy.close();
        }
        return { digest: hash.digest("hex"), metadata: { ...header, sizeBytes } };
      },
    );
    const stored = storedPath(directory, imported.digest);
    // Another reply may already own identical bytes, possibly mid-playback.
    if (await hasStoredFile(stored, imported.metadata.sizeBytes)) await removeFile(partial);
    else await rename(partial, stored);
    return imported;
  } catch (error) {
    if (created) await removeFile(partial).catch(() => undefined);
    throw error;
  }
}

/** Read one bounded part of a published video. */
export async function readStoredVideoPart(
  directory: string,
  digest: string,
  sizeBytes: number,
  offset: number,
) {
  await verifyDirectory(directory);
  const handle = await open(
    storedPath(directory, digest),
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== sizeBytes) throw new Error("video unavailable");
    const bytes = new Uint8Array(Math.min(CHAT_VIDEO_PART_BYTES, sizeBytes - offset));
    if ((await readFully(handle, bytes, offset)) !== bytes.length)
      throw new Error("video unavailable");
    return bytes;
  } finally {
    await handle.close();
  }
}

export const removeStoredVideo = (directory: string, digest: string) =>
  removeFile(storedPath(directory, digest));

/** List saved digests, clearing copies an earlier process never finished. The
 * caller must hold the publication permit, so no live copy can be listed. */
export async function settleStoredVideos(directory: string): Promise<readonly string[]> {
  let names: string[];
  try {
    await verifyDirectory(directory);
    names = await readdir(directory);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  for (const name of names) if (PARTIAL.test(name)) await removeFile(path.join(directory, name));
  return names.filter((name) => DIGEST.test(name));
}
