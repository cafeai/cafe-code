import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  ProjectFaviconResolver,
  type ProjectFaviconResolverShape,
} from "../Services/ProjectFaviconResolver.ts";

// Well-known favicon paths checked in order.
const FAVICON_CANDIDATES = [
  "favicon.svg",
  "favicon.ico",
  "favicon.png",
  "public/favicon.svg",
  "public/favicon.ico",
  "public/favicon.png",
  "app/favicon.ico",
  "app/favicon.png",
  "app/icon.svg",
  "app/icon.png",
  "app/icon.ico",
  "src/favicon.ico",
  "src/favicon.svg",
  "src/app/favicon.ico",
  "src/app/icon.svg",
  "src/app/icon.png",
  "assets/icon.svg",
  "assets/icon.png",
  "assets/logo.svg",
  "assets/logo.png",
  ".idea/icon.svg",
] as const;

// Files that may contain a <link rel="icon"> or icon metadata declaration.
const ICON_SOURCE_FILES = [
  "index.html",
  "public/index.html",
  "app/routes/__root.tsx",
  "src/routes/__root.tsx",
  "app/root.tsx",
  "src/root.tsx",
  "src/index.html",
] as const;

// Bound how much of each candidate source file we read through its file handle.
// 256 KiB covers normal HTML/TSX head declarations while preventing multi-megabyte
// bundles or inline data URIs from being read into memory.
const MAX_ICON_SOURCE_BYTES = 256 * 1024;
const textDecoder = new TextDecoder("utf-8");

const HTML_REL_ICON_RE =
  /(?:^|[\s/])rel\s{0,16}=\s{0,16}(?:"(?:icon|shortcut icon)"|'(?:icon|shortcut icon)')/i;
const HTML_HREF_RE = /(?:^|[\s/])href\s{0,16}=\s{0,16}["']([^"'?]+)/i;
const OBJ_REL_ICON_RE =
  /\brel\s{0,16}:\s{0,16}(?:"(?:icon|shortcut icon)"|'(?:icon|shortcut icon)')/i;
const OBJ_HREF_RE = /\bhref\s{0,16}:\s{0,16}["']([^"'?]+)/i;

// Visit each <link ...> once. Caching the next '>' keeps a run of unclosed
// '<link' openers linear instead of rescanning to the same '>' for each one.
function extractHtmlLinkIconHref(source: string): string | null {
  let nextGt = -1;
  for (const match of source.matchAll(/<link\b/gi)) {
    const bodyStart = match.index + match[0].length;
    if (nextGt < bodyStart) {
      nextGt = source.indexOf(">", bodyStart);
      if (nextGt < 0) {
        return null;
      }
    }
    // An unclosed tag followed by another one does not own that tag's attributes.
    const nextLt = source.indexOf("<", bodyStart);
    if (nextLt >= 0 && nextLt < nextGt) {
      continue;
    }
    const tagBody = source.slice(bodyStart, nextGt);
    const href = HTML_REL_ICON_RE.test(tagBody) ? HTML_HREF_RE.exec(tagBody)?.[1] : undefined;
    if (href) {
      return href;
    }
  }
  return null;
}

function objectIconHref(text: string): string | null {
  return OBJ_REL_ICON_RE.test(text) ? (OBJ_HREF_RE.exec(text)?.[1] ?? null) : null;
}

// Object-like icon metadata, for example route head links. Each piece of text up
// to a '}' is read at most twice, so the scan stays linear.
function extractObjectIconHref(source: string): string | null {
  for (const segment of source.split("}")) {
    // Prefer the innermost object, so rel and href come from the same entry. Fall
    // back to the whole piece for an entry with a nested object or template after
    // them, such as { rel: "icon", href: "/a.svg", attrs: { ... } }.
    const href = objectIconHref(segment.slice(segment.lastIndexOf("{") + 1));
    const found = href ?? objectIconHref(segment);
    if (found) {
      return found;
    }
  }
  return null;
}

function extractIconHref(source: string): string | null {
  return extractHtmlLinkIconHref(source) ?? extractObjectIconHref(source);
}

export const makeProjectFaviconResolver = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const resolveIconHref = (projectCwd: string, href: string): string[] => {
    const clean = href.replace(/^\//, "");
    return [path.join(projectCwd, "public", clean), path.join(projectCwd, clean)];
  };

  const isStrictDescendant = (rootRealPath: string, candidatePath: string): boolean => {
    const relative = path.relative(rootRealPath, candidatePath);
    return (
      relative.length > 0 &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  const resolveRegularFileWithinRoot = Effect.fn(
    "ProjectFaviconResolver.resolveRegularFileWithinRoot",
  )(function* (rootRealPath: string, candidatePath: string): Effect.fn.Return<string | null> {
    if (!isStrictDescendant(rootRealPath, path.resolve(candidatePath))) {
      return null;
    }
    const candidateRealPath = yield* fileSystem
      .realPath(candidatePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (candidateRealPath === null || !isStrictDescendant(rootRealPath, candidateRealPath)) {
      return null;
    }
    const stats = yield* fileSystem
      .stat(candidateRealPath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return stats?.type === "File" ? candidateRealPath : null;
  });

  const findExistingFile = Effect.fn("ProjectFaviconResolver.findExistingFile")(function* (
    rootRealPath: string,
    candidates: ReadonlyArray<string>,
  ): Effect.fn.Return<string | null> {
    for (const candidate of candidates) {
      const resolved = yield* resolveRegularFileWithinRoot(rootRealPath, candidate);
      if (resolved !== null) {
        return resolved;
      }
    }
    return null;
  });

  const readSourcePrefix = Effect.fn("ProjectFaviconResolver.readSourcePrefix")(function* (
    sourcePath: string,
  ): Effect.fn.Return<string | null> {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(sourcePath, { flag: "r" });
        const buffer = new Uint8Array(MAX_ICON_SOURCE_BYTES);
        let totalRead = 0;
        while (totalRead < MAX_ICON_SOURCE_BYTES) {
          const bytesRead = Number(yield* file.read(buffer.subarray(totalRead)));
          if (bytesRead <= 0) {
            break;
          }
          totalRead += bytesRead;
        }
        if (totalRead === 0) {
          return null;
        }
        return textDecoder.decode(buffer.subarray(0, totalRead));
      }),
    ).pipe(Effect.catch(() => Effect.succeed(null)));
  });

  const resolvePath: ProjectFaviconResolverShape["resolvePath"] = Effect.fn(
    "ProjectFaviconResolver.resolvePath",
  )(function* (cwd: string): Effect.fn.Return<string | null> {
    const projectRealPath = yield* fileSystem
      .realPath(cwd)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (projectRealPath === null) {
      return null;
    }
    const projectStats = yield* fileSystem
      .stat(projectRealPath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (projectStats?.type !== "Directory") {
      return null;
    }

    for (const candidate of FAVICON_CANDIDATES) {
      const resolved = path.join(projectRealPath, candidate);
      const existing = yield* findExistingFile(projectRealPath, [resolved]);
      if (existing) {
        return existing;
      }
    }

    for (const sourceFile of ICON_SOURCE_FILES) {
      const sourcePath = yield* resolveRegularFileWithinRoot(
        projectRealPath,
        path.join(projectRealPath, sourceFile),
      );
      if (!sourcePath) {
        continue;
      }
      const source = yield* readSourcePrefix(sourcePath);
      if (!source) {
        continue;
      }
      const href = extractIconHref(source);
      if (!href) {
        continue;
      }
      const existing = yield* findExistingFile(
        projectRealPath,
        resolveIconHref(projectRealPath, href),
      );
      if (existing) {
        return existing;
      }
    }

    return null;
  });

  return {
    resolvePath,
  } satisfies ProjectFaviconResolverShape;
});

export const ProjectFaviconResolverLive = Layer.effect(
  ProjectFaviconResolver,
  makeProjectFaviconResolver,
);
