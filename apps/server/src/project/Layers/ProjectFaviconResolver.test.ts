import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ProjectFaviconResolver } from "../Services/ProjectFaviconResolver.ts";
import { ProjectFaviconResolverLive } from "./ProjectFaviconResolver.ts";

const TestLayer = Layer.empty.pipe(
  Layer.provideMerge(ProjectFaviconResolverLive),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-project-favicon-",
  });
  return yield* fileSystem.realPath(dir);
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it.layer(TestLayer)("ProjectFaviconResolverLive", (it) => {
  describe("resolvePath", () => {
    it.effect("prefers well-known favicon files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "favicon.svg", "<svg>favicon</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).not.toBeNull();
        expect(resolved).toContain("favicon.svg");
      }),
    );

    it.effect("resolves icon hrefs from project source files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "index.html", '<link rel="icon" href="/brand/logo.svg">');
        yield* writeTextFile(cwd, "public/brand/logo.svg", "<svg>brand</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).not.toBeNull();
        expect(resolved).toBe(path.join(cwd, "public", "brand", "logo.svg"));
      }),
    );

    it.effect("returns null when no icon is present", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver;
        const cwd = yield* makeTempDir;

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBeNull();
      }),
    );

    it.effect("resolves HTML link tags with attributes in any order, quotes, and case", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver;
        const path = yield* Path.Path;

        const reversedDir = yield* makeTempDir;
        yield* writeTextFile(
          reversedDir,
          "index.html",
          '<link href="/icons/reversed.png" rel="icon">',
        );
        yield* writeTextFile(reversedDir, "public/icons/reversed.png", "png");
        expect(yield* resolver.resolvePath(reversedDir)).toBe(
          path.join(reversedDir, "public", "icons", "reversed.png"),
        );

        const singleQuoteDir = yield* makeTempDir;
        yield* writeTextFile(
          singleQuoteDir,
          "public/index.html",
          "<link rel='stylesheet' href='/app.css'><link broken <LINK type='image/x-icon' href='/icons/shortcut.ico?v=42' rel='shortcut icon' />",
        );
        yield* writeTextFile(singleQuoteDir, "icons/shortcut.ico", "ico");
        expect(yield* resolver.resolvePath(singleQuoteDir)).toBe(
          path.join(singleQuoteDir, "icons", "shortcut.ico"),
        );
      }),
    );

    it.effect("resolves object-form icon metadata in source files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver;
        const path = yield* Path.Path;

        const standardObjDir = yield* makeTempDir;
        yield* writeTextFile(
          standardObjDir,
          "src/routes/__root.tsx",
          `export const Route = { head: () => ({ links: [{ rel: "stylesheet", href: "/app.css" }, { rel: "icon", href: "/brand/obj-icon.png" }] }) };`,
        );
        yield* writeTextFile(standardObjDir, "public/brand/obj-icon.png", "png");
        expect(yield* resolver.resolvePath(standardObjDir)).toBe(
          path.join(standardObjDir, "public", "brand", "obj-icon.png"),
        );

        const reversedObjDir = yield* makeTempDir;
        yield* writeTextFile(
          reversedObjDir,
          "app/root.tsx",
          `export const links = () => [{ href: '/brand/obj-shortcut.svg?v=3', rel: 'shortcut icon', type: 'image/svg+xml' }];`,
        );
        yield* writeTextFile(reversedObjDir, "public/brand/obj-shortcut.svg", "<svg/>");
        expect(yield* resolver.resolvePath(reversedObjDir)).toBe(
          path.join(reversedObjDir, "public", "brand", "obj-shortcut.svg"),
        );
      }),
    );

    it.effect("keeps finding icons beside nested objects, templates and non-ASCII titles", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver;
        const path = yield* Path.Path;
        const cases = [
          ["src/root.tsx", `[{ rel: "icon", href: "/icon.svg", attrs: { a: 1 } }]`],
          ["src/root.tsx", "[{ rel: 'icon', href: '/icon.svg', id: `${name}` }]"],
          // Lowercasing this letter makes the text longer and would shift offsets.
          ["index.html", `<title>${"\u0130".repeat(9)}</title><link rel="icon" href="/icon.svg">`],
        ] as const;
        for (const [file, source] of cases) {
          const dir = yield* makeTempDir;
          yield* writeTextFile(dir, file, source);
          yield* writeTextFile(dir, "public/icon.svg", "<svg/>");
          expect(yield* resolver.resolvePath(dir)).toBe(path.join(dir, "public", "icon.svg"));
        }
      }),
    );

    it.effect(
      "reads only a bounded prefix through a file handle instead of whole source files",
      () =>
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const readFileCalls: Array<string> = [];
          const bytesReadByPath = new Map<string, number>();

          const instrumentedFs = FileSystem.make({
            ...baseFs,
            readFile: (filePath) => {
              readFileCalls.push(filePath);
              return baseFs.readFile(filePath);
            },
            open: (filePath, options) =>
              baseFs.open(filePath, options).pipe(
                Effect.map((file) => ({
                  ...file,
                  read: (buffer) =>
                    file.read(buffer).pipe(
                      Effect.tap((count) =>
                        Effect.sync(() => {
                          bytesReadByPath.set(
                            filePath,
                            (bytesReadByPath.get(filePath) ?? 0) + Number(count),
                          );
                        }),
                      ),
                    ),
                })),
              ),
          });

          const instrumentedLayer = Layer.fresh(ProjectFaviconResolverLive).pipe(
            Layer.provide(
              Layer.merge(NodeServices.layer, Layer.succeed(FileSystem.FileSystem, instrumentedFs)),
            ),
          );

          const earlyDir = yield* makeTempDir;
          const earlyHtmlPath = path.join(earlyDir, "index.html");
          yield* writeTextFile(
            earlyDir,
            "index.html",
            `<head><link rel="icon" href="/early.png"></head><img src="data:image/png;base64,${"A".repeat(1024 * 1024)}">`,
          );
          yield* writeTextFile(earlyDir, "public/early.png", "png");

          const lateDir = yield* makeTempDir;
          const lateHtmlPath = path.join(lateDir, "index.html");
          yield* writeTextFile(
            lateDir,
            "index.html",
            `${"<!-- padding -->".repeat(20_000)}<link rel="icon" href="/late.png">`,
          );
          yield* writeTextFile(lateDir, "public/late.png", "png");

          yield* Effect.gen(function* () {
            const resolver = yield* ProjectFaviconResolver;
            expect(yield* resolver.resolvePath(earlyDir)).toBe(
              path.join(earlyDir, "public", "early.png"),
            );
            expect(yield* resolver.resolvePath(lateDir)).toBeNull();
          }).pipe(Effect.provide(instrumentedLayer));

          expect(readFileCalls).toEqual([]);
          expect(bytesReadByPath.get(earlyHtmlPath)).toBeGreaterThan(0);
          expect(bytesReadByPath.get(earlyHtmlPath)).toBeLessThanOrEqual(256 * 1024);
          expect(bytesReadByPath.get(lateHtmlPath)).toBeGreaterThan(0);
          expect(bytesReadByPath.get(lateHtmlPath)).toBeLessThanOrEqual(256 * 1024);
        }),
    );

    it.effect("scans hostile 1 MB inputs in linear time well under a second", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver;
        const path = yield* Path.Path;
        const oneMiB = 1024 * 1024;

        const base64Dir = yield* makeTempDir;
        yield* writeTextFile(
          base64Dir,
          "index.html",
          `<img src="data:image/png;base64,${"A".repeat(oneMiB)}">`,
        );

        const unclosedLinkDir = yield* makeTempDir;
        yield* writeTextFile(
          unclosedLinkDir,
          "index.html",
          `${"<link ".repeat(Math.ceil(oneMiB / 6))}>`,
        );

        const htmlRelOpenersDir = yield* makeTempDir;
        yield* writeTextFile(
          htmlRelOpenersDir,
          "index.html",
          `<link ${'rel="icon" '.repeat(Math.ceil(oneMiB / 11))}>`,
        );

        const relOpenersDir = yield* makeTempDir;
        yield* writeTextFile(
          relOpenersDir,
          "src/root.tsx",
          `const x = [${'rel: "icon", '.repeat(Math.ceil(oneMiB / 13))}];`,
        );

        const braceOpenersDir = yield* makeTempDir;
        yield* writeTextFile(braceOpenersDir, "src/root.tsx", `${"{".repeat(oneMiB)}`);

        const validAfterNoiseDir = yield* makeTempDir;
        yield* writeTextFile(
          validAfterNoiseDir,
          "index.html",
          `${"<link ".repeat(10_000)}<link rel="icon" href="/found.png">${"A".repeat(oneMiB)}`,
        );
        yield* writeTextFile(validAfterNoiseDir, "public/found.png", "png");

        const startedAt = performance.now();
        expect(yield* resolver.resolvePath(base64Dir)).toBeNull();
        expect(yield* resolver.resolvePath(unclosedLinkDir)).toBeNull();
        expect(yield* resolver.resolvePath(htmlRelOpenersDir)).toBeNull();
        expect(yield* resolver.resolvePath(relOpenersDir)).toBeNull();
        expect(yield* resolver.resolvePath(braceOpenersDir)).toBeNull();
        expect(yield* resolver.resolvePath(validAfterNoiseDir)).toBe(
          path.join(validAfterNoiseDir, "public", "found.png"),
        );
        const elapsedMs = performance.now() - startedAt;

        expect(elapsedMs).toBeLessThan(1000);
      }),
    );

    it.effect("refuses symlinks escaping the project root for both icons and source files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const outsideDir = yield* makeTempDir;
        const outsideSecretIcon = path.join(outsideDir, "secret.svg");
        const outsideIndex = path.join(outsideDir, "outside-index.html");
        yield* fileSystem.writeFileString(outsideSecretIcon, "<svg>secret</svg>");
        yield* fileSystem.writeFileString(
          outsideIndex,
          '<link rel="icon" href="/inside-icon.svg">',
        );

        // Direct favicon symlink escaping the project root must be refused.
        const directLinkDir = yield* makeTempDir;
        yield* fileSystem.symlink(outsideSecretIcon, path.join(directLinkDir, "favicon.svg"));
        expect(yield* resolver.resolvePath(directLinkDir)).toBeNull();

        // Directory symlink escaping the project root must be refused.
        const dirLinkProject = yield* makeTempDir;
        yield* fileSystem.symlink(outsideDir, path.join(dirLinkProject, "public"));
        yield* writeTextFile(dirLinkProject, "index.html", '<link rel="icon" href="/secret.svg">');
        expect(yield* resolver.resolvePath(dirLinkProject)).toBeNull();

        // Source file symlink escaping the project root must not be read.
        const sourceLinkProject = yield* makeTempDir;
        yield* writeTextFile(sourceLinkProject, "public/inside-icon.svg", "<svg>inside</svg>");
        yield* fileSystem.symlink(outsideIndex, path.join(sourceLinkProject, "index.html"));
        expect(yield* resolver.resolvePath(sourceLinkProject)).toBeNull();
      }),
    );

    it.effect(
      "allows symlinks staying inside the project root and projects reached through a symlink",
      () =>
        Effect.gen(function* () {
          const resolver = yield* ProjectFaviconResolver;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          // Internal symlink to a regular file inside the project resolves to its real path.
          const internalDir = yield* makeTempDir;
          yield* writeTextFile(internalDir, "assets/real-icon.svg", "<svg>internal</svg>");
          yield* fileSystem.symlink(
            path.join(internalDir, "assets", "real-icon.svg"),
            path.join(internalDir, "favicon.svg"),
          );
          const expectedInternalReal = yield* fileSystem.realPath(
            path.join(internalDir, "assets", "real-icon.svg"),
          );
          expect(yield* resolver.resolvePath(internalDir)).toBe(expectedInternalReal);

          // Project directory reached through an outer symlink still resolves inside real root.
          const realProjectDir = yield* makeTempDir;
          const linkHolderDir = yield* makeTempDir;
          yield* writeTextFile(realProjectDir, "public/favicon.svg", "<svg>via-link</svg>");
          const projectSymlink = path.join(linkHolderDir, "linked-project");
          yield* fileSystem.symlink(realProjectDir, projectSymlink);
          const expectedLinkedReal = yield* fileSystem.realPath(
            path.join(realProjectDir, "public", "favicon.svg"),
          );
          expect(yield* resolver.resolvePath(projectSymlink)).toBe(expectedLinkedReal);

          // A directory named favicon.svg is not a regular file and must not be returned.
          const nonRegularDir = yield* makeTempDir;
          yield* fileSystem.makeDirectory(path.join(nonRegularDir, "favicon.svg"));
          expect(yield* resolver.resolvePath(nonRegularDir)).toBeNull();
        }),
    );
  });
});
