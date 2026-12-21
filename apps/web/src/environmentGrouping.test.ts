import { EnvironmentId, ProjectId, ProviderInstanceId } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import {
  deriveLogicalProjectKey,
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  resolveProjectGroupingMode,
} from "./logicalProject";
import type { Project } from "./types";

const primaryEnvId = EnvironmentId.make("env-primary");
const repoRootProjectId = ProjectId.make("repo-root-proj");
const repoNestedProjectId = ProjectId.make("repo-nested-proj");
const standaloneProjectId = ProjectId.make("standalone-proj");

const REPO_CANONICAL_KEY = "github.com/example/shared-repo";
const DEFAULT_GROUPING_SETTINGS = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeProject(
  overrides: Partial<Project> & Pick<Project, "id" | "environmentId" | "name">,
): Project {
  return {
    cwd: `/tmp/${overrides.name}`,
    defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

function makeRepoRootProject(): Project {
  return makeProject({
    id: repoRootProjectId,
    environmentId: primaryEnvId,
    name: "shared-repo",
    cwd: "/workspace/repo",
    repositoryIdentity: {
      canonicalKey: REPO_CANONICAL_KEY,
      rootPath: "/workspace/repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/shared-repo.git",
      },
    },
  });
}

function makeRepoNestedProject(): Project {
  return makeProject({
    id: repoNestedProjectId,
    environmentId: primaryEnvId,
    name: "web",
    cwd: "/workspace/repo/apps/web",
    repositoryIdentity: {
      canonicalKey: REPO_CANONICAL_KEY,
      rootPath: "/workspace/repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/shared-repo.git",
      },
    },
  });
}

describe("environment grouping", () => {
  describe("deriveLogicalProjectKey", () => {
    it("uses repositoryIdentity.canonicalKey when present", () => {
      expect(deriveLogicalProjectKey(makeRepoRootProject())).toBe(REPO_CANONICAL_KEY);
    });

    it("falls back to scoped project key when no repositoryIdentity exists", () => {
      const project = makeProject({
        id: standaloneProjectId,
        environmentId: primaryEnvId,
        name: "standalone",
      });

      expect(deriveLogicalProjectKey(project)).toBe(derivePhysicalProjectKey(project));
    });

    it("groups repo root and nested projects from the same repository by default", () => {
      expect(deriveLogicalProjectKey(makeRepoRootProject())).toBe(REPO_CANONICAL_KEY);
      expect(deriveLogicalProjectKey(makeRepoNestedProject())).toBe(REPO_CANONICAL_KEY);
    });

    it("uses repository path grouping when requested", () => {
      expect(
        deriveLogicalProjectKey(makeRepoRootProject(), {
          groupingMode: "repository_path",
        }),
      ).toBe(REPO_CANONICAL_KEY);
      expect(
        deriveLogicalProjectKey(makeRepoNestedProject(), {
          groupingMode: "repository_path",
        }),
      ).toBe(`${REPO_CANONICAL_KEY}::apps/web`);
    });

    it("uses per-project overrides from settings", () => {
      const project = makeRepoRootProject();

      expect(resolveProjectGroupingMode(project, DEFAULT_GROUPING_SETTINGS)).toBe("repository");
      expect(
        deriveLogicalProjectKeyFromSettings(project, {
          ...DEFAULT_GROUPING_SETTINGS,
          sidebarProjectGroupingOverrides: {
            [derivePhysicalProjectKey(project)]: "separate",
          },
        }),
      ).toBe(derivePhysicalProjectKey(project));
    });
  });
});
