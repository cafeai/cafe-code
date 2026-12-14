import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

export const Route = createFileRoute("/settings/mcp")({
  // The composer opens this same editor on demand. A static import here
  // would pull its setup forms and parser into every chat's initial bundle.
  component: lazyRouteComponent(
    () => import("../components/settings/GlobalMcpSettings"),
    "GlobalMcpSettings",
  ),
});
