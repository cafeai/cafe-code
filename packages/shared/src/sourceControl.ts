import type {
  SourceControlCloneProtocol,
  SourceControlProviderKind,
  SourceControlRepositoryCloneUrls,
} from "@cafecode/contracts";

export function selectSourceControlCloneUrl(
  urls: SourceControlRepositoryCloneUrls,
  options: {
    readonly protocol?: SourceControlCloneProtocol;
    readonly repositoryInput?: string;
  } = {},
): string {
  if (options.protocol === "ssh") return urls.sshUrl;
  if (options.protocol === "https") return urls.url;

  // A provider CLI login does not establish SSH keys or host trust. Default
  // shorthand repository names to HTTPS, while respecting an explicit SSH
  // reference in both the palette and provider-backed clone RPC.
  const repositoryInput = options.repositoryInput?.trim() ?? "";
  const requestedSsh =
    /^ssh:\/\//iu.test(repositoryInput) || /^[^\s/@]+@[^\s/:]+:/u.test(repositoryInput);
  return requestedSsh ? urls.sshUrl : urls.url;
}

/**
 * Normalize a git remote URL into a stable comparison key.
 */
export function normalizeGitRemoteUrl(value: string): string {
  const normalized = value
    .trim()
    .replace(/\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();

  if (/^(?:ssh|https?|git):\/\//i.test(normalized)) {
    try {
      const url = new URL(normalized);
      const repositoryPath = url.pathname
        .split("/")
        .filter((segment) => segment.length > 0)
        .join("/");
      if (url.hostname && repositoryPath.includes("/")) {
        return `${url.hostname}/${repositoryPath}`;
      }
    } catch {
      return normalized;
    }
  }

  const scpStyleHostAndPath = /^git@([^:/\s]+)[:/]([^/\s]+(?:\/[^/\s]+)+)$/i.exec(normalized);
  if (scpStyleHostAndPath?.[1] && scpStyleHostAndPath[2]) {
    return `${scpStyleHostAndPath[1]}/${scpStyleHostAndPath[2]}`;
  }

  return normalized;
}

function parseRemoteHost(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (trimmed.startsWith("git@")) {
    const hostWithPath = trimmed.slice("git@".length);
    const separatorIndex = hostWithPath.search(/[:/]/);
    if (separatorIndex <= 0) {
      return null;
    }
    return hostWithPath.slice(0, separatorIndex).toLowerCase();
  }

  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isGitHubHost(host: string): boolean {
  return host === "github.com" || host.includes("github");
}

function isGitLabHost(host: string): boolean {
  return host === "gitlab.com" || host.includes("gitlab");
}

function isAzureDevOpsHost(host: string): boolean {
  return host === "dev.azure.com" || host.endsWith(".visualstudio.com");
}

function isBitbucketHost(host: string): boolean {
  return host === "bitbucket.org" || host.includes("bitbucket");
}

export function detectSourceControlProviderKindFromRemoteUrl(
  remoteUrl: string,
): SourceControlProviderKind | null {
  const host = parseRemoteHost(remoteUrl);
  if (!host) {
    return null;
  }

  if (isGitHubHost(host)) return "github";
  if (isGitLabHost(host)) return "gitlab";
  if (isAzureDevOpsHost(host)) return "azure-devops";
  if (isBitbucketHost(host)) return "bitbucket";
  return "unknown";
}
