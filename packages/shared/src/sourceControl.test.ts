import { describe, expect, it } from "vitest";

import {
  detectSourceControlProviderKindFromRemoteUrl,
  normalizeGitRemoteUrl,
  sanitizeGitRemoteUrl,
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
    expect(
      detectSourceControlProviderKindFromRemoteUrl("alice:secret@github.com:owner/repo.git"),
    ).toBe("github");
  });
});

describe("sanitizeGitRemoteUrl and normalizeGitRemoteUrl", () => {
  it("strips embedded credentials while preserving clean HTTPS, SSH, SCP, and local paths", () => {
    expect(
      sanitizeGitRemoteUrl("https://oauth2:ghp_synthetic@github.com/Owner/Repo.git?token=x#top"),
    ).toBe("https://github.com/Owner/Repo.git");
    expect(sanitizeGitRemoteUrl("ssh://git@github.com:2222/Owner/Repo.git")).toBe(
      "ssh://git@github.com:2222/Owner/Repo.git",
    );
    expect(sanitizeGitRemoteUrl("ssh://alice:secret@github.com:2222/Owner/Repo.git")).toBe(
      "ssh://github.com:2222/Owner/Repo.git",
    );
    expect(sanitizeGitRemoteUrl("git@github.com:Owner/Repo.git")).toBe(
      "git@github.com:Owner/Repo.git",
    );
    expect(sanitizeGitRemoteUrl("alice:secret@github.com:Owner/Repo.git")).toBe(
      "github.com:Owner/Repo.git",
    );
    expect(sanitizeGitRemoteUrl("/Users/alice/my@repo")).toBe("/Users/alice/my@repo");
    expect(sanitizeGitRemoteUrl("./my@repo")).toBe("./my@repo");
    expect(
      sanitizeGitRemoteUrl("https://alice:p@ss@github.com:badport/Owner/Repo.git?secret=1"),
    ).toBe("");
    expect(sanitizeGitRemoteUrl("https://onlysecret@")).toBe("");
  });

  it("keeps canonical correlation across HTTPS, SSH, and credential-bearing remotes", () => {
    expect(normalizeGitRemoteUrl("https://oauth2:ghp_synthetic@github.com/Owner/Repo.git")).toBe(
      "github.com/owner/repo",
    );
    expect(normalizeGitRemoteUrl("alice:secret@github.com:Owner/Repo.git")).toBe(
      "github.com/owner/repo",
    );
    expect(normalizeGitRemoteUrl("https://alice:secret@git.internal/repo.git")).toBe(
      "https://git.internal/repo",
    );
  });
});

it.each([
  ["https::https://user:example@git.example/owner/repo.git", "https://git.example/owner/repo.git"],
  ["git.example:owner/repo.git?token=example#branch", "git.example:owner/repo.git"],
])("keeps private URL parts out of the locator and comparison key for %s", (remote, expected) => {
  expect(sanitizeGitRemoteUrl(remote)).toBe(expected);
  expect(normalizeGitRemoteUrl(remote)).toBe("git.example/owner/repo");
});
