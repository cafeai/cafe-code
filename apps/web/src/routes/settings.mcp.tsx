import { createFileRoute, redirect } from "@tanstack/react-router";

// Cafe tools now live on the Agents page ("Agent access").
export const Route = createFileRoute("/settings/mcp")({
  beforeLoad: () => {
    throw redirect({ to: "/settings/providers", replace: true });
  },
});
