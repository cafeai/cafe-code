import {
  MAX_RENDER_PLUGIN_BYTES,
  pluginRepositoryUrl,
  type GitPluginRequest,
} from "@cafecode/contracts";
import { meterZip } from "@cafecode/shared/test/pluginZip";
import { parseRenderPlugin } from "@cafecode/shared/renderPlugins";
import { describe, expect, it } from "vitest";
import { reviewGitPlugin } from "./gitPlugin.ts";

const url = "https://github.com/author/paint";
const commit = "1".repeat(40);
const objectId = "2".repeat(40);
const old = "3".repeat(40);
const input = { kind: "import", url: url + ".git" } as const;
const revision = { url, tagVersion: "1.10.0", objectId, commit };
const check = { kind: "check", revision } as const;
const zip = meterZip("ink", "Ink", [{ paint: "#aa33dd" }], { version: "1.10.0" });

function advertisement(...refs: string[]) {
  const packet = (s: string) => (s.length + 5).toString(16).padStart(4, "0") + s + "\n";
  return (
    packet("# service=git-upload-pack") +
    "0000" +
    packet(old + " HEAD\0symref=HEAD:refs/heads/main") +
    refs.map(packet).join("") +
    "0000"
  );
}
const tags = advertisement(
  old + " refs/tags/v1.9.9",
  objectId + " refs/tags/v1.10.0",
  commit + " refs/tags/v1.10.0^{}",
  old + " refs/tags/v2.0.0-rc.1",
);

async function read(request: GitPluginRequest, refs = tags, archive = new Response(zip)) {
  const calls: string[] = [];
  const result = await reviewGitPlugin(
    request,
    new AbortController().signal,
    async (address, init) => {
      calls.push(String(address));
      expect(init).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store" });
      return calls.length === 1 ? new Response(refs) : archive;
    },
  );
  return { calls, result };
}

describe("desktop Git plugin review", () => {
  it("allows public HTTPS paths only, without credentials, query strings or redirects", async () => {
    expect(pluginRepositoryUrl(url + ".git/")).toBe(url);
    expect(pluginRepositoryUrl("https://gitlab.com/a/b/c.git")).toBe("https://gitlab.com/a/b/c");
    for (const invalid of [
      "http://github.com/a/b",
      "https://user@github.com/a/b",
      "git@github.com:a/b",
      "https://github.com.evil.invalid/a/b",
      "https://localhost/a/b",
      url + "/../b",
      url + "?key=k",
      url + "/tree/main",
      url + "#ref",
      url + "%2f",
      "https://codeberg.org:443/a/b",
    ]) {
      expect(await read({ kind: "import", url: invalid })).toEqual({
        calls: [],
        result: { kind: "address" },
      });
    }
    expect((await read(input, tags, new Response(null, { status: 302 }))).result.kind).toBe(
      "unavailable",
    );
  });

  it("resolves stable tags numerically, pins peeled commits and only returns validated render data", async () => {
    const { result, calls } = await read(input);
    expect(calls).toEqual([
      url + ".git/info/refs?service=git-upload-pack",
      "https://codeload.github.com/author/paint/zip/" + commit,
    ]);
    expect(result).toMatchObject({ kind: "review", revision });
    if (result.kind === "review") expect(parseRenderPlugin(result.source)?.id).toBe("ink");
    expect((await read(input, advertisement())).result).toMatchObject({
      kind: "review",
      revision: { tagVersion: null, commit: old },
    });
    const current = await read(check);
    expect(current.result.kind).toBe("current");
    expect(current.calls).toHaveLength(1);
  });

  it("detects deleted, retagged and re-peeled installed releases before downloading", async () => {
    for (const refs of [advertisement(), tags.replace(objectId, old), tags.replace(commit, old)]) {
      const response = await read(check, refs);
      expect(response.result.kind).toBe("moved");
      expect(response.calls).toHaveLength(1);
    }
    expect((await read(input, tags.slice(0, -1))).result.kind).toBe("unavailable");
    expect((await read(input, tags + "0000")).result.kind).toBe("unavailable");
  });

  it("refuses plain JSON, version mismatches and oversized bodies including streamed refs", async () => {
    expect((await read(input, tags, new Response("{}"))).result.kind).toBe("invalid");
    expect((await read(input, advertisement(commit + " refs/tags/v2.0.0"))).result.kind).toBe(
      "invalid",
    );
    expect(
      (
        await read(
          input,
          tags,
          new Response(zip, {
            headers: {
              "content-length": String(MAX_RENDER_PLUGIN_BYTES + 1),
            },
          }),
        )
      ).result.kind,
    ).toBe("oversize");
    expect((await read(input, "a".repeat(1024 * 1024 + 1))).result.kind).toBe("oversize");
  });
});
