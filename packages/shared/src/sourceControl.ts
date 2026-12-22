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
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }

  const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/)(.*)$/i.exec(trimmed);
  if (schemeMatch) {
    const [, schemePrefix = "", rest = ""] = schemeMatch;
    try {
      const url = new URL(trimmed);
      const keepStandardSshGitUser =
        url.protocol === "ssh:" && url.username === "git" && url.password === "";
      if (!keepStandardSshGitUser) {
        url.username = "";
        url.password = "";
      }
      url.search = "";
      url.hash = "";
      if (url.protocol !== "file:" && url.hostname.length === 0) {
        return `${schemePrefix}redacted`;
      }
      return url.toString();
    } catch {
      const withoutQuery = rest.split(/[?#]/, 1)[0] ?? "";
      const slashIndex = withoutQuery.indexOf("/");
      const authority = slashIndex >= 0 ? withoutQuery.slice(0, slashIndex) : withoutQuery;
      const pathPart = slashIndex >= 0 ? withoutQuery.slice(slashIndex) : "";
      const atIndex = authority.lastIndexOf("@");
      const hostPort = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
      if (hostPort.length === 0) {
        return `${schemePrefix}redacted`;
      }
      return `${schemePrefix}${hostPort}${pathPart}`;
    }
  }

  // SCP-style or schemeless host address (e.g. `git@github.com:org/repo.git` or
  // `user:token@github.com:org/repo.git`), excluding local paths starting with `/`.
  const slashIndex = trimmed.indexOf("/");
  const authorityPrefix = slashIndex >= 0 ? trimmed.slice(0, slashIndex) : trimmed;
  const atIndex = authorityPrefix.lastIndexOf("@");
  if (atIndex >= 0) {
    const userinfo = trimmed.slice(0, atIndex);
    const afterAt = trimmed.slice(atIndex + 1);
    const stripped = afterAt.split(/[?#]/, 1)[0] ?? "";
    if (stripped.length === 0) {
      return "redacted";
    }
    if (userinfo === "git" && /^[^:/\s]+:.+/.test(stripped)) {
      return `git@${stripped}`;
    }
    return stripped;
  }

  return trimmed;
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
