import type { DesktopSourceUpdateState } from "@cafecode/contracts";

export interface DevelopmentComponent {
  readonly version: string | null;
  readonly revision: string | null;
}

/** A launch observation is not a build stamp. Compare the full commit IDs,
 * even though the title bar presents only a short, readable prefix. */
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
