import { ProviderDriverKind } from "@cafecode/contracts";
// Explicit POSIX/Windows path normalizers keep cross-host native layout checks exact.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { posix as posixPath, win32 as win32Path } from "node:path";
import {
  normalizeCommandPath,
  type PackageManagedProviderMaintenanceDefinition,
} from "./providerMaintenance.ts";

// Official Claude Code native versions follow strict SemVer (`MAJOR.MINOR.PATCH`
// with optional known prerelease channel tag). Reject arbitrary digit-prefixed
// names (`7zip.exe`, `2.1.314.old.exe`, `2026-01-01-backup.exe`, `2.1.314.exe.bak`).
const CLAUDE_NATIVE_VERSION_PATTERN =
  "(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)(?:-(?:alpha|beta|rc|next|canary|dev|pre|preview|nightly|insiders?)(?:\\.(?:0|[1-9][0-9]*))*)?";
const CLAUDE_NATIVE_WINDOWS_PATH_PATTERN = new RegExp(
  `^(?:[a-z]:/|//[^/]+/[^/]+/)(?:.+/)?\\.local/(?:bin/claude\\.exe|share/claude/versions/${CLAUDE_NATIVE_VERSION_PATTERN}(?:\\.exe|/claude\\.exe))$`,
  "u",
);
const CLAUDE_NATIVE_POSIX_PATH_PATTERN = new RegExp(
  `^/(?:.+/)?\\.local/(?:bin/claude|share/claude/versions/${CLAUDE_NATIVE_VERSION_PATTERN}(?:/claude)?)$`,
  "u",
);

/** One source-owned package/channel policy for the driver and login launcher.
 * The native updater predicate and package-manager precedence remain unchanged.
 * Homebrew stable and latest are distinct installed casks; only an observed
 * allowlisted Caskroom target may select the corresponding fixed upgrade arg.
 */
export const CLAUDE_PROVIDER_MAINTENANCE = {
  provider: ProviderDriverKind.make("claudeAgent"),
  npmPackageName: "@anthropic-ai/claude-code",
  binaryNames: ["claude"],
  packageEntryPoints: ["cli.js", "bin/cli.js", "bin/claude.js", "bin/claude.exe"],
  homebrewFormula: "claude-code",
  homebrewCasks: { binaryName: "claude", names: ["claude-code", "claude-code@latest"] },
  nativeUpdate: {
    executable: "claude",
    args: ["update"],
    lockKey: "claude-native",
    isCommandPath: (commandPath: string, platform: NodeJS.Platform = process.platform): boolean => {
      if (
        commandPath.length === 0 ||
        commandPath.includes("\u0000") ||
        commandPath.includes("\r") ||
        commandPath.includes("\n")
      ) {
        return false;
      }
      const canonical =
        platform === "win32" ? win32Path.normalize(commandPath) : posixPath.normalize(commandPath);
      const normalized = normalizeCommandPath(canonical);
      if (normalized.includes("/node_modules/")) {
        return false;
      }
      return platform === "win32"
        ? CLAUDE_NATIVE_WINDOWS_PATH_PATTERN.test(normalized)
        : CLAUDE_NATIVE_POSIX_PATH_PATTERN.test(normalized);
    },
  },
} as const satisfies PackageManagedProviderMaintenanceDefinition;
