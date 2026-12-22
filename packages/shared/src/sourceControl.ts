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
 * Strip embedded credentials, query parameters, and fragments from a Git remote
 * address while preserving clean HTTPS/SSH/SCP repository links and local paths.
 */
export function sanitizeGitRemoteUrl(value: string): string {
  // Git's explicit transport syntax is <helper>::<address>. Only a
  // recognizable URL is safe to project from a helper's opaque argument.
  const explicit = /^[a-z][a-z0-9+.-]*::(.*)$/iu.exec(value.trim());
  const remote = explicit?.[1] ?? value.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(remote)) {
    let url: URL;
    try {
      url = new URL(remote);
    } catch {
      return "";
    }
    if (!url.hostname && url.protocol !== "file:") return "";
    if (url.protocol !== "ssh:" || url.username !== "git" || url.password) {
      url.username = "";
      url.password = "";
    }
    url.search = "";
    url.hash = "";
    return url.toString();
  }
  if (explicit) return "";

  // Treat a colon before the first slash as an SCP-style separator. Local
  // paths may themselves contain '@', '?' and '#' and have no URL authority.
  const prefix = remote.split("/", 1)[0] ?? "";
  if (!prefix.includes(":") && !prefix.includes("@")) return remote;
  if (/^[a-z]:[\\/]/iu.test(remote)) return remote;
  const address = remote.split(/[?#]/u, 1)[0] ?? "";
  const at = prefix.lastIndexOf("@");
  return at < 0 || (address.startsWith("git@") && at === 3) ? address : address.slice(at + 1);
}

/**
 * Normalize a git remote URL into a stable comparison key.
 */
export function normalizeGitRemoteUrl(value: string): string {
  const normalized = sanitizeGitRemoteUrl(value)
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

  const scpStyleHostAndPath = /^(?:git@([^:/\s]+)[:/]|([^:/\s]+):)([^/\s]+(?:\/[^/\s]+)+)$/i.exec(
    normalized,
  );
  const scpHost = scpStyleHostAndPath?.[1] ?? scpStyleHostAndPath?.[2];
  if (scpHost && scpStyleHostAndPath?.[3]) {
    return `${scpHost}/${scpStyleHostAndPath[3]}`;
  }

  return normalized;
}

function parseRemoteHost(remoteUrl: string): string | null {
  const trimmed = sanitizeGitRemoteUrl(remoteUrl).trim();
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

  if (!trimmed.includes("://")) {
    const scpHostMatch = /^([^:/\s]+):[^/\s]+/.exec(trimmed);
    if (scpHostMatch?.[1]) {
      return scpHostMatch[1].toLowerCase();
    }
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
