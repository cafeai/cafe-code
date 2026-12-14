import { createFileRoute } from "@tanstack/react-router";

import { GlobalMcpSettings } from "../components/settings/GlobalMcpSettings";

export const Route = createFileRoute("/settings/mcp")({
  component: GlobalMcpSettings,
});
