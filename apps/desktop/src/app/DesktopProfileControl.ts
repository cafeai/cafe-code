/**
 * Local profile-control requests travel only through Electron's userData-scoped
 * single-instance channel. The label is not an authentication capability: the
 * native channel and the already-selected userData directory own admission.
 * Keeping the complete selected profile in the receipt also makes a wrongly
 * routed or stale request harmless instead of treating an argv flag as proof.
 */
export const DESKTOP_RESTART_EXISTING_FLAG = "--cafe-restart-existing";

export const DISABLE_PLUGINS_FLAG = "--cafe-disable-plugins";
const disableOne = "--cafe-disable-plugin=";
export function isPluginControlFlag(arg: string) {
  return arg === DISABLE_PLUGINS_FLAG || arg.startsWith(disableOne);
}
function disableTarget(action: unknown) {
  if (action === "disable-plugins") return "*";
  if (typeof action === "string" && /^disable-plugin=[a-z][a-z0-9-]{0,63}$/.test(action))
    return action.slice("disable-plugin=".length);
  return undefined;
}

export interface DesktopProfileControlOwner {
  readonly dataProfile: "production" | "debug";
  readonly stateDir: string;
}

const PROFILE_CONTROL_PROTOCOL = "cafecode.profile-control.v1";
const requestKeys = ["protocol", "action", "dataProfile", "stateDir"] as const;

export function createDesktopRestartRequest(owner: DesktopProfileControlOwner) {
  return profileRequest(owner, "restart");
}

export function pluginRecoveryRequest(owner: DesktopProfileControlOwner, argv: readonly string[]) {
  const flags = argv.filter(isPluginControlFlag);
  if (flags.length !== 1) return undefined;
  const action = flags[0]!.slice("--cafe-".length);
  return disableTarget(action) ? profileRequest(owner, action) : undefined;
}

function profileRequest(owner: DesktopProfileControlOwner, action: string) {
  return Object.freeze({
    protocol: PROFILE_CONTROL_PROTOCOL,
    action,
    dataProfile: owner.dataProfile,
    stateDir: owner.stateDir,
  });
}

export function acceptsDesktopRestartRequest(
  received: unknown,
  owner: DesktopProfileControlOwner,
): boolean {
  return profileAction(received, owner) === "restart";
}

export function pluginRecoveryTarget(received: unknown, owner: DesktopProfileControlOwner) {
  return disableTarget(profileAction(received, owner));
}

/** Reject unknown shapes without evaluating received getters or coercions. */
function profileAction(received: unknown, owner: DesktopProfileControlOwner): unknown {
  try {
    if (typeof received !== "object" || received === null || Array.isArray(received)) {
      return false;
    }
    const prototype = Object.getPrototypeOf(received);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(received);
    if (
      keys.length !== requestKeys.length ||
      keys.some((key) => !requestKeys.includes(key as (typeof requestKeys)[number]))
    ) {
      return false;
    }
    const values = requestKeys.map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(received, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    });
    return values[0] === PROFILE_CONTROL_PROTOCOL &&
      (values[2] === "production" || values[2] === "debug") &&
      values[2] === owner.dataProfile &&
      typeof values[3] === "string" &&
      values[3].length > 0 &&
      values[3].length <= 32_768 &&
      !values[3].includes("\0") &&
      values[3] === owner.stateDir
      ? values[1]
      : undefined;
  } catch {
    // Proxy/descriptor failures are not a reason to stop the current owner.
    return false;
  }
}

/** A control-only argument must not survive into the relaunched process. */
export function desktopRelaunchArguments(argv: ReadonlyArray<string>): ReadonlyArray<string> {
  return argv.filter(
    (argument) => argument !== DESKTOP_RESTART_EXISTING_FLAG && !isPluginControlFlag(argument),
  );
}
