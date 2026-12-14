import { compareSemverVersions, parseSemver } from "@cafecode/shared/semver";

/**
 * This is a reviewed native configuration contract, not model entitlement.
 * Codex 0.162.1 (092d3acd6bec3e3a14bdc7e7a2810ab628ab759d) reloads baseline
 * configuration plus thread/start/resume overrides; omitting the key on a cold
 * resume restores inheritance. Older and prerelease binaries are unqualified.
 * Read only the already observed owning CLI version, never probe on Save.
 */
export function supportsCodexContextWindow(version: string | null | undefined): boolean {
  return supportsStableCodexVersion(version, "0.162.1");
}

/** The percentage key is qualified independently of token-limit pairing. */
export function supportsCodexPostTurnCompaction(version: string | null | undefined): boolean {
  return supportsStableCodexVersion(version, "0.177.4");
}

function supportsStableCodexVersion(version: string | null | undefined, minimum: string): boolean {
  if (!version || version.length > 64) return false;
  const parsed = parseSemver(version);
  return (
    parsed !== null &&
    parsed !== undefined &&
    parsed.prerelease.length === 0 &&
    compareSemverVersions(version, minimum) >= 0
  );
}
