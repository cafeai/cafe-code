import { createFileRoute } from "@tanstack/react-router";

import { RenderPluginSettings } from "../components/settings/RenderPluginSettings";

export const Route = createFileRoute("/settings/plugins")({
  component: RenderPluginSettings,
});
