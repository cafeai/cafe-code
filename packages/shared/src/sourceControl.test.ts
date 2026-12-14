import { describe, expect, it } from "vitest";

import {
  detectSourceControlProviderKindFromRemoteUrl,
  normalizeGitRemoteUrl,
  selectSourceControlCloneUrl,
} from "./sourceControl.ts";

describe("selectSourceControlCloneUrl", () => {
  const urls = {
    nameWithOwner: "owner/repo",
    url: "https://github.com/owner/repo",
    sshUrl: "git@github.com:owner/repo.git",
  };

  it.each([undefined, "owner/repo", "https://github.com/owner/repo.git"])(
    "defaults %s to HTTPS without assuming SSH setup",
    (repositoryInput) => {
      const options = repositoryInput === undefined ? {} : { repositoryInput };
      expect(selectSourceControlCloneUrl(urls, options)).toBe(urls.url);
      expect(selectSourceControlCloneUrl(urls, { ...options, protocol: "auto" })).toBe(urls.url);
    },
  );

  it.each(["git@github.com:owner/repo.git", "ssh://git@github.com/owner/repo.git"])(
    "respects explicit SSH reference %s",
    (repositoryInput) => {
      expect(selectSourceControlCloneUrl(urls, { repositoryInput })).toBe(urls.sshUrl);
      expect(selectSourceControlCloneUrl(urls, { repositoryInput, protocol: "https" })).toBe(
        urls.url,
      );
    },
  );

  it("gives an explicit protocol priority over the reference spelling", () => {
    expect(
      selectSourceControlCloneUrl(urls, {
        repositoryInput: urls.url,
        protocol: "ssh",
      }),
    ).toBe(urls.sshUrl);
  });
});

describe("normalizeGitRemoteUrl", () => {
  it("canonicalizes equivalent GitHub remotes across protocol variants", () => {
    expect(normalizeGitRemoteUrl("git@github.com:T3Tools/T3Code.git")).toBe(
      "github.com/t3tools/t3code",
    );
    expect(normalizeGitRemoteUrl("https://github.com/T3Tools/T3Code.git")).toBe(
      "github.com/t3tools/t3code",
    );
    expect(normalizeGitRemoteUrl("ssh://git@github.com/T3Tools/T3Code")).toBe(
      "github.com/t3tools/t3code",
    );
  });

  it("preserves nested group paths for providers like GitLab", () => {
    expect(normalizeGitRemoteUrl("git@gitlab.com:T3Tools/platform/T3Code.git")).toBe(
      "gitlab.com/t3tools/platform/t3code",
    );
    expect(normalizeGitRemoteUrl("https://gitlab.com/T3Tools/platform/T3Code.git")).toBe(
      "gitlab.com/t3tools/platform/t3code",
    );
  });

  it("drops explicit ports from URL-shaped remotes", () => {
    expect(normalizeGitRemoteUrl("https://gitlab.company.com:8443/team/project.git")).toBe(
      "gitlab.company.com/team/project",
    );
    expect(normalizeGitRemoteUrl("ssh://git@gitlab.company.com:2222/team/project.git")).toBe(
      "gitlab.company.com/team/project",
    );
  });
});

describe("detectSourceControlProviderKindFromRemoteUrl", () => {
  it("detects common source control hosts", () => {
    expect(detectSourceControlProviderKindFromRemoteUrl("git@github.com:owner/repo.git")).toBe(
      "github",
    );
    expect(detectSourceControlProviderKindFromRemoteUrl("https://gitlab.com/group/repo.git")).toBe(
      "gitlab",
    );
    expect(
      detectSourceControlProviderKindFromRemoteUrl("https://dev.azure.com/org/project/_git/repo"),
    ).toBe("azure-devops");
    expect(
      detectSourceControlProviderKindFromRemoteUrl("git@bitbucket.org:workspace/repo.git"),
    ).toBe("bitbucket");
  });
});
