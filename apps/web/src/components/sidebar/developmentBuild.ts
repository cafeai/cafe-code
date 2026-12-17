import type {
  DesktopSourceUpdateState,
  DesktopSourceUpdateTrackedBranch,
} from "@cafecode/contracts";

export interface DevelopmentComponent {
  readonly version: string | null;
  readonly revision: string | null;
}

/** A launch observation is not a build stamp. Compare the full commit IDs,
 * even though the popover presents only a short, readable prefix. */
export function developmentRevision(value: unknown): string | null {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value) ? value : null;
}

export function compareDevelopmentBuild(
  source: DesktopSourceUpdateState | null | undefined,
  renderer: DevelopmentComponent,
  backend: DevelopmentComponent,
) {
  const checkout = developmentRevision(source?.localHash);
  const daemon = source?.daemonBuild ?? { version: null, revision: null };
  const components = [renderer, backend, daemon].map(({ version, revision }) => {
    const hash = developmentRevision(revision);
    return {
      version,
      hash,
      differs: Boolean(
        (hash && checkout && hash !== checkout) ||
        (version && renderer.version && version !== renderer.version),
      ),
    };
  });
  const mismatch = components.some((component) => component.differs);
  const complete = Boolean(checkout && components.every(({ version, hash }) => version && hash));
  return { checkout, components, mismatch, complete };
}

export type DevelopmentBuildBadgeStatus =
  | { readonly kind: "dev" }
  | {
      readonly kind: "behind";
      readonly branch: DesktopSourceUpdateTrackedBranch;
      readonly remoteHash: string | null;
    }
  | { readonly kind: "rebuild"; readonly branch: DesktopSourceUpdateTrackedBranch };

export function resolveDevelopmentBuildBadgeStatus(
  source: DesktopSourceUpdateState | null | undefined,
): DevelopmentBuildBadgeStatus {
  const branch = source?.trackedBranch ?? null;
  if (!branch) return { kind: "dev" };
  if (source?.status === "behind") {
    return { kind: "behind", branch, remoteHash: source.remoteHash ?? null };
  }
  if (source?.localHash && source?.runtimeHash && source.localHash !== source.runtimeHash) {
    return { kind: "rebuild", branch };
  }
  return { kind: "dev" };
}
