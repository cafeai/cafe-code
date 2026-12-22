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
