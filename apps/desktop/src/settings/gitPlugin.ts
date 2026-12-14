import {
  MAX_RENDER_PLUGIN_BYTES,
  RenderPluginVersion,
  pluginRepositoryUrl,
  type GitPluginRequest,
  type GitPluginResult,
  type GitPluginRevision,
} from "@cafecode/contracts";
import { reviewRenderPluginFile } from "@cafecode/shared/renderPlugins";
import { compareSemverVersions } from "@cafecode/shared/semver";
import * as Schema from "effect/Schema";

// The advertisement is just a list of names and hashes. Limit its size
// independently of the ZIP, and share a single deadline across both GETs.
const maxAdvertisement = 1024 * 1024;
const deadlineMs = 30_000;
const isVersion = Schema.is(RenderPluginVersion);
class TooLarge extends Error {}

async function download(url: string, limit: number, signal: AbortSignal, request: typeof fetch) {
  const response = await request(url, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  if (!response.body) throw new Error("Missing repository response");
  const reader = response.body.getReader();
  try {
    if (!response.ok || response.redirected) throw new Error("Repository unavailable");
    if (Number(response.headers.get("content-length")) > limit) throw new TooLarge();
    // The header can be absent or refer to compressed bytes. Even a chunked
    // archive must fit before any ZIP data reaches the package reader.
    const parts: BlobPart[] = [];
    let received = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return new Blob(parts);
      received += value.byteLength;
      if (received > limit) throw new TooLarge();
      parts.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

// Read just Git's smart HTTP v0 ref advertisement. No clone, checkout,
// external programs, host credentials or user Git config are involved.
// https://git-scm.com/docs/gitprotocol-http#_smart_clients
function references(bytes: Buffer) {
  let offset = 0;
  function packet() {
    const header = bytes.toString("latin1", offset, offset + 4);
    if (!/^[0-9a-f]{4}$/iu.test(header)) throw new Error("Invalid Git packet");
    const size = Number.parseInt(header, 16);
    offset += 4;
    if (size === 0) return null;
    if (size < 5 || offset + size - 4 > bytes.length) throw new Error("Truncated Git packet");
    const data = bytes.toString("latin1", offset, offset + size - 4);
    offset += size - 4;
    return data.endsWith("\n") ? data.slice(0, -1) : data;
  }
  if (packet() !== "# service=git-upload-pack" || packet() !== null)
    throw new Error("Invalid Git advertisement");
  const refs = new Map<string, string>();
  let latest: string | null = null;
  for (let line = packet(); line !== null; line = packet()) {
    const ref = /^([a-f0-9]{40}|[a-f0-9]{64}) ([^\0\s]+)(?:\0.*)?$/u.exec(line);
    if (!ref || refs.has(ref[2]!)) throw new Error("Invalid Git reference");
    const name = ref[2]!;
    refs.set(name, ref[1]!);
    if (name.startsWith("refs/tags/v")) {
      const version = name.slice("refs/tags/v".length);
      if (isVersion(version) && (!latest || compareSemverVersions(version, latest) > 0))
        latest = version;
    }
  }
  if (offset !== bytes.length) throw new Error("Unexpected Git records");
  return { refs, latest };
}

function archiveUrl(url: string, commit: string) {
  // Both values have already passed strict host/path and object-ID checks.
  const { hostname, pathname } = new URL(url);
  switch (hostname) {
    case "github.com":
      return `https://codeload.github.com${pathname}/zip/${commit}`;
    case "gitlab.com":
      return `${url}/-/archive/${commit}/${pathname.split("/").at(-1)}-${commit}.zip`;
    case "codeberg.org":
      return `${url}/archive/${commit}.zip`;
    default:
      throw new Error("Unsupported Git host");
  }
}

export async function reviewGitPlugin(
  input: GitPluginRequest,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<GitPluginResult> {
  const current = input.kind === "check" ? input.revision : undefined;
  const url = pluginRepositoryUrl(input.kind === "import" ? input.url : input.revision.url);
  if (!url || (current && current.url !== url)) return { kind: "address" };
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
  try {
    const advertisement = await download(
      `${url}.git/info/refs?service=git-upload-pack`,
      maxAdvertisement,
      deadline,
      request,
    );
    const { refs, latest } = references(Buffer.from(await advertisement.arrayBuffer()));
    function resolve(tagVersion: string | null): GitPluginRevision | null {
      const ref = tagVersion ? `refs/tags/v${tagVersion}` : "HEAD";
      const objectId = refs.get(ref);
      if (!objectId) return null;
      return { url: url!, tagVersion, objectId, commit: refs.get(`${ref}^{}`) ?? objectId };
    }
    if (current?.tagVersion) {
      const prior = resolve(current.tagVersion);
      if (prior?.objectId !== current.objectId || prior.commit !== current.commit)
        return { kind: "moved" };
    }
    const revision = resolve(latest);
    if (!revision) return { kind: "unavailable" };
    if (current?.tagVersion === latest && current.commit === revision.commit)
      return { kind: "current" };
    const zip = await download(
      archiveUrl(url, revision.commit),
      MAX_RENDER_PLUGIN_BYTES,
      deadline,
      request,
    );
    const result = await reviewRenderPluginFile(zip);
    if (result.kind !== "review" || (latest && result.plugin.version !== latest))
      return { kind: "invalid" };
    return { kind: "review", revision, source: result.source };
  } catch (error) {
    return { kind: error instanceof TooLarge ? "oversize" : "unavailable" };
  }
}
