vi.mock("../../environments/workspaceApi", () => ({
  ensureWorkspaceApi: () => api.ensureLocalApi(),
}));
vi.mock("../../environments/runtime", () => ({
  requireEnvironmentConnection: () => api.ensureLocalApi(),
}));
import "../../index.css";

import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@cafecode/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";

import { TooltipProvider } from "../ui/tooltip";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { DRIVER_OPTION_BY_VALUE } from "./providerDriverMeta";

const api = vi.hoisted(() => ({
  ensureLocalApi: vi.fn(() => {
    throw new Error("Environment fixtures must not contact a provider");
  }),
}));

vi.mock("../../rpc/serverState", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../rpc/serverState")>();
  return {
    ...original,
    useServerConfig: () => null,
  };
});
vi.mock("../../localApi", () => ({ ensureLocalApi: api.ensureLocalApi }));

function makeProviderFixture(id: string, environment?: ProviderInstanceConfig["environment"]) {
  const instanceId = ProviderInstanceId.make(id);
  const instance: ProviderInstanceConfig = {
    driver: ProviderDriverKind.make("codex"),
    displayName: `Account ${id}`,
    enabled: true,
    config: {},
    ...(environment !== undefined ? { environment } : {}),
  };
  const provider: ServerProvider = {
    instanceId,
    driver: instance.driver,
    enabled: true,
    installed: true,
    version: "0.163.0",
    status: "ready",
    auth: { status: "unauthenticated" },
    checkedAt: "2026-09-29T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  return { instanceId, instance, provider };
}

let mounted: Awaited<ReturnType<typeof render>> | undefined;

afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  expect(api.ensureLocalApi).not.toHaveBeenCalled();
  api.ensureLocalApi.mockClear();
});

it("sends previousName when renaming or swapping saved secret environment variables", async () => {
  const fixture = makeProviderFixture("codex-secret-rename", [
    { name: "ALPHA_KEY", value: "", sensitive: true, valueRedacted: true },
    { name: "BETA_KEY", value: "", sensitive: true, valueRedacted: true },
  ]);
  const updates: ProviderInstanceConfig[] = [];

  const renderCard = (instance: ProviderInstanceConfig) => (
    <TooltipProvider>
      <ProviderInstanceCard
        instanceId={fixture.instanceId}
        instance={instance}
        driverOption={DRIVER_OPTION_BY_VALUE[instance.driver]}
        liveProvider={fixture.provider}
        isSettingsOpen
        onSettingsOpenChange={vi.fn()}
        isDefaultProvider={false}
        onSetDefaultProvider={vi.fn()}
        onUpdate={(next) => {
          updates.push(next);
          // Simulate the server stripping previousName and preserving valueRedacted.
          const { environment: nextEnv, ...restInstance } = next;
          const serverEcho: ProviderInstanceConfig = {
            ...restInstance,
            ...(nextEnv !== undefined
              ? {
                  environment: nextEnv.map(({ previousName: _prev, ...rest }) => rest),
                }
              : {}),
          };
          void mounted?.rerender(renderCard(serverEcho));
        }}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={vi.fn()}
        onFavoriteModelsChange={vi.fn()}
        onModelOrderChange={vi.fn()}
      />
    </TooltipProvider>
  );

  mounted = await render(renderCard(fixture.instance));
  await page.getByRole("tab", { name: "Advanced", exact: true }).click();

  const name1 = page.getByLabelText("Environment variable name 1", { exact: true });
  await name1.click();
  await userEvent.clear(name1);
  await userEvent.type(name1, "ALPHA_KEY_V2");
  await userEvent.keyboard("{Enter}");

  await expect.poll(() => updates.length).toBe(1);
  expect(updates[0]?.environment).toEqual([
    {
      name: "ALPHA_KEY_V2",
      previousName: "ALPHA_KEY",
      value: "",
      sensitive: true,
      valueRedacted: true,
    },
    { name: "BETA_KEY", value: "", sensitive: true, valueRedacted: true },
  ]);

  // Swap ALPHA_KEY_V2 <-> BETA_KEY: first edit collides with BETA_KEY so it waits,
  // then editing row 2 sends both previousName bindings in one atomic update.
  const name1After = page.getByLabelText("Environment variable name 1", { exact: true });
  await name1After.click();
  await userEvent.clear(name1After);
  await userEvent.type(name1After, "BETA_KEY");
  await userEvent.keyboard("{Enter}");
  expect(updates).toHaveLength(1);

  const name2 = page.getByLabelText("Environment variable name 2", { exact: true });
  await name2.click();
  await userEvent.clear(name2);
  await userEvent.type(name2, "ALPHA_KEY_V2");
  await userEvent.keyboard("{Enter}");

  await expect.poll(() => updates.length).toBe(2);
  expect(updates[1]?.environment).toEqual([
    {
      name: "BETA_KEY",
      previousName: "ALPHA_KEY_V2",
      value: "",
      sensitive: true,
      valueRedacted: true,
    },
    {
      name: "ALPHA_KEY_V2",
      previousName: "BETA_KEY",
      value: "",
      sensitive: true,
      valueRedacted: true,
    },
  ]);
});

it("keeps focus in the value field after typing a name and pressing Tab on a new row", async () => {
  const fixture = makeProviderFixture("codex-tab-focus");
  const updates: ProviderInstanceConfig[] = [];

  const renderCard = (instance: ProviderInstanceConfig) => (
    <TooltipProvider>
      <ProviderInstanceCard
        instanceId={fixture.instanceId}
        instance={instance}
        driverOption={DRIVER_OPTION_BY_VALUE[instance.driver]}
        liveProvider={fixture.provider}
        isSettingsOpen
        onSettingsOpenChange={vi.fn()}
        isDefaultProvider={false}
        onSetDefaultProvider={vi.fn()}
        onUpdate={(next) => {
          updates.push(next);
          void mounted?.rerender(renderCard(next));
        }}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={vi.fn()}
        onFavoriteModelsChange={vi.fn()}
        onModelOrderChange={vi.fn()}
      />
    </TooltipProvider>
  );

  mounted = await render(renderCard(fixture.instance));
  await page.getByRole("tab", { name: "Advanced", exact: true }).click();
  await page.getByRole("button", { name: "Add", exact: true }).click();

  const nameInput = page.getByLabelText("Environment variable name 1", { exact: true });
  await nameInput.click();
  await userEvent.type(nameInput, "OPENAI_BASE_URL");
  await userEvent.keyboard("{Tab}");
  await userEvent.keyboard("https://example.test/v1");

  const valueInput = page
    .getByLabelText("Environment variable value 1", { exact: true })
    .element() as HTMLInputElement;
  expect(document.activeElement).toBe(valueInput);
  expect(valueInput.value).toBe("https://example.test/v1");

  await userEvent.keyboard("{Enter}");
  await expect.poll(() => updates.at(-1)?.environment?.[0]?.value).toBe("https://example.test/v1");
});

it("preserves unfinished rows across parent re-renders and server updates, applies external changes, and switches accounts cleanly", async () => {
  const accountA = makeProviderFixture("codex-account-a");
  const accountB = makeProviderFixture("codex-account-b", [
    { name: "ACCOUNT_B_VAR", value: "from-b", sensitive: false },
  ]);

  const renderCard = (
    fixture: ReturnType<typeof makeProviderFixture>,
    displayNameOverride?: string,
  ) => (
    <TooltipProvider>
      <ProviderInstanceCard
        instanceId={fixture.instanceId}
        instance={{
          ...fixture.instance,
          ...(displayNameOverride !== undefined ? { displayName: displayNameOverride } : {}),
        }}
        driverOption={DRIVER_OPTION_BY_VALUE[fixture.instance.driver]}
        liveProvider={fixture.provider}
        isSettingsOpen
        onSettingsOpenChange={vi.fn()}
        isDefaultProvider={false}
        onSetDefaultProvider={vi.fn()}
        onUpdate={vi.fn()}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={vi.fn()}
        onFavoriteModelsChange={vi.fn()}
        onModelOrderChange={vi.fn()}
      />
    </TooltipProvider>
  );

  // Start with accountA where instance.environment is undefined (triggers fallback).
  mounted = await render(renderCard(accountA));
  await page.getByRole("tab", { name: "Advanced", exact: true }).click();
  await page.getByRole("button", { name: "Add", exact: true }).click();

  const draftName = page.getByLabelText("Environment variable name 1", { exact: true });
  await draftName.click();
  await userEvent.type(draftName, "UNFINISHED_KEY");

  // Unrelated parent re-render must not wipe the unfinished row or its draft text.
  await mounted.rerender(renderCard(accountA, "Account A updated"));
  await expect
    .element(page.getByLabelText("Environment variable name 1", { exact: true }))
    .toHaveValue("UNFINISHED_KEY");

  // External server update adding a saved row must appear while keeping the unfinished draft row.
  const accountAWithServerVar = {
    ...accountA,
    instance: {
      ...accountA.instance,
      environment: [{ name: "REMOTE_VAR", value: "v1", sensitive: false }],
    },
  };
  await mounted.rerender(renderCard(accountAWithServerVar));
  await expect
    .element(page.getByLabelText("Environment variable name 1", { exact: true }))
    .toHaveValue("REMOTE_VAR");
  await expect
    .element(page.getByLabelText("Environment variable value 1", { exact: true }))
    .toHaveValue("v1");
  await expect
    .element(page.getByLabelText("Environment variable name 2", { exact: true }))
    .toHaveValue("UNFINISHED_KEY");

  // Real external change to the saved row shows up without touching the unfinished row.
  const accountAUpdatedServerVar = {
    ...accountA,
    instance: {
      ...accountA.instance,
      environment: [{ name: "REMOTE_VAR", value: "v2", sensitive: false }],
    },
  };
  await mounted.rerender(renderCard(accountAUpdatedServerVar));
  await expect
    .element(page.getByLabelText("Environment variable value 1", { exact: true }))
    .toHaveValue("v2");
  await expect
    .element(page.getByLabelText("Environment variable name 2", { exact: true }))
    .toHaveValue("UNFINISHED_KEY");

  // Switching to a different account shows that account's rows.
  await mounted.rerender(renderCard(accountB));
  await expect
    .element(page.getByLabelText("Environment variable name 1", { exact: true }))
    .toHaveValue("ACCOUNT_B_VAR");
  await expect
    .element(page.getByLabelText("Environment variable value 1", { exact: true }))
    .toHaveValue("from-b");
  expect(document.querySelector('[aria-label="Environment variable name 2"]')).toBeNull();
});
