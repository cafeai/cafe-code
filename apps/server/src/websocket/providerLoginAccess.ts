import type { ProviderInstanceConfig, ServerProviderDeviceLoginInput } from "@cafecode/contracts";

type ProviderLoginAccess = {
  readonly role: string;
  readonly secureSecretTransport: boolean;
  readonly instance: ProviderInstanceConfig | undefined;
};

function isEnabledProvider(instance: ProviderInstanceConfig | undefined): boolean {
  // Legacy default accounts keep enabled inside config; explicit instance
  // policy overrides it exactly as it does in registry admission.
  const config = instance?.config;
  const configEnabled =
    config && typeof config === "object" && !Array.isArray(config)
      ? (config as { readonly enabled?: unknown }).enabled
      : undefined;
  const enabled = instance?.enabled ?? configEnabled;
  return instance !== undefined && enabled !== false;
}

/** Browser and terminal launchers retain their owner-only authority. */
export function canLoginProvider(input: ProviderLoginAccess): boolean {
  return input.role === "owner" && input.secureSecretTransport && isEnabledProvider(input.instance);
}

/** Paired clients and owners may explicitly authenticate the selected
 * server-side account through their own private login stream. Muse sign-out
 * is owner-only. This grants neither settings authority nor access to another
 * connection's pending login. The caller must revalidate its persisted session
 * and exact account throughout. */
export function canLoginProviderDeviceCode(
  input: ProviderLoginAccess,
  request?: ServerProviderDeviceLoginInput,
): boolean {
  if (
    !input.secureSecretTransport ||
    (input.role !== "owner" && input.role !== "client") ||
    !isEnabledProvider(input.instance)
  )
    return false;
  if (input.instance?.driver === "muse") {
    if (
      !request ||
      request.loginMethod !== undefined ||
      !input.instance.accountGeneration ||
      input.instance.accountGeneration !== request.accountGeneration ||
      // Omitted mode is the original shared CLI selection, never a private home.
      (input.instance.nativeHomeMode !== "private") !== (request.confirmSharedMuseAccount === true)
    )
      return false;
    return (
      request.museAction === "login" ||
      (input.role === "owner" && request.museAction === "sign-out" && !request.forceLogin)
    );
  }
  return (
    request?.museAction === undefined &&
    request?.accountGeneration === undefined &&
    request?.confirmSharedMuseAccount === undefined &&
    (input.instance?.driver === "codex" ||
      input.instance?.driver === "gemini" ||
      input.instance?.driver === "grok" ||
      input.instance?.driver === "claudeAgent")
  );
}
