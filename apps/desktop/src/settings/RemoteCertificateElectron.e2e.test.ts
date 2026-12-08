// Explicit native fixture retains exact Electron child argv, output and retirement.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { execFile } from "node:child_process";
// Native fixture boundary: exercise actual filesystem and host-path identity semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
// Native fixture boundary: exercise actual filesystem and host-path identity semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

// Explicit native qualification: starts a separate Electron with an isolated
// profile and synthetic localhost peers. It never uses Cafe/user credentials.
it.runIf(process.env.CAFE_CODE_REMOTE_TLS_E2E === "1").each(["leaf", "authority"])(
  "qualifies exact-origin %s trust in real Electron HTTPS and WSS",
  async (identity) => {
    const directory = await mkdtemp(join(tmpdir(), "cafe-electron-tls-test-"));
    try {
      const source = await readFile(
        new URL("./remoteCertificatePolicy.ts", import.meta.url),
        "utf8",
      );
      // The isolated fixture is outside the checkout, so bare package imports
      // cannot resolve there. Keep the actual policy dependencies.
      const policy = stripTypeScriptTypes(source).replace(
        /from "(effect\/DateTime|@cafecode\/shared\/environmentEndpoint)"/g,
        (_import, specifier: string) =>
          `from ${JSON.stringify(
            specifier === "@cafecode/shared/environmentEndpoint"
              ? new URL("../../../../packages/shared/src/environmentEndpoint.ts", import.meta.url)
                  .href
              : pathToFileURL(require.resolve(specifier)).href,
          )}`,
      );
      await writeFile(join(directory, "policy.mjs"), policy);
      const [cert, key] =
        identity === "authority"
          ? ["test-only-ca-chain.pem", "test-only-ca-key.pem"]
          : ["test-only-cert.pem", "test-only-key.pem"];
      for (const [source, target] of [
        [cert, "test-only-cert.pem"],
        [key, "test-only-key.pem"],
      ] as const) {
        await copyFile(
          new URL(`./__fixtures__/remote-tls/${source}`, import.meta.url),
          join(directory, target),
        );
      }
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_OPTIONS;
      const { stdout } = await execFileAsync(
        require("electron") as string,
        [
          fileURLToPath(new URL("./__fixtures__/remote-tls/electron-probe.cjs", import.meta.url)),
          directory,
          identity,
        ],
        { env, timeout: 25_000, maxBuffer: 65_536 },
      );
      expect(JSON.parse(stdout.trim())).toEqual({
        https: "passed",
        wss: "passed",
        unapprovedPort: "rejected",
        accepted: 2,
        rejected: 2,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);
