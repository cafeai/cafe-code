import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter, RouterHistory } from "@tanstack/react-router";

import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import { installSettingsReturnTracker } from "./hooks/useSettingsBackNavigation";
import { routeTree } from "./routeTree.gen";

export function getRouter(
  history: RouterHistory,
  options?: { readonly persistSettingsReturnHistory?: boolean },
) {
  const queryClient = new QueryClient();
  installSettingsReturnTracker(history, {
    persistToSessionStorage: options?.persistSettingsReturnHistory ?? false,
  });

  return createRouter({
    routeTree,
    history,
    context: {
      queryClient,
    },
    Wrap: ({ children }) =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(AppAtomRegistryProvider, undefined, children),
      ),
  });
}

export type AppRouter = ReturnType<typeof getRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
