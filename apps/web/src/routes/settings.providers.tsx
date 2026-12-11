import { ProviderInstanceId } from "@cafecode/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { ProviderSettingsPanel } from "../components/settings/SettingsPanels";

const isProviderInstanceId = Schema.is(ProviderInstanceId);

function SettingsProvidersRoute() {
  const { account } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <ProviderSettingsPanel
      accountId={account ?? null}
      onSelectAccount={(instanceId) => {
        void navigate({ search: instanceId === null ? {} : { account: instanceId } });
      }}
    />
  );
}

export const Route = createFileRoute("/settings/providers")({
  validateSearch: (search: Record<string, unknown>): { account?: ProviderInstanceId } =>
    isProviderInstanceId(search.account) ? { account: search.account } : {},
  component: SettingsProvidersRoute,
});
