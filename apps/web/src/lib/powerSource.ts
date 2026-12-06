/**
 * Publishes whether this device is running on battery, for presentation only.
 *
 * `html[data-cafe-power-source="battery" | "external"]` lets the stylesheet
 * hold decorative motion still on battery (the "Drift when plugged in" sidebar
 * stars setting). The attribute is absent whenever the power source is unknown,
 * and unknown is treated as plugged in: a browser without the Battery Status
 * API, an insecure context or a failed read must never be read as "on battery".
 *
 * The source is the renderer's own Battery Status API, so it describes the
 * device that is actually drawing the window, including a remote browser
 * client, and needs no desktop bridge. Chromium reports `charging` as true
 * whenever external power is connected, including a full battery and a
 * desktop with no battery at all, and false only while discharging. Only that
 * flag is read; the charge level is never inspected or stored.
 */
export const CAFE_POWER_SOURCE_ATTRIBUTE = "data-cafe-power-source";

export type CafePowerSource = "battery" | "external";

interface BatteryManagerLike {
  readonly charging: boolean;
  addEventListener(type: "chargingchange", listener: () => void): void;
  removeEventListener(type: "chargingchange", listener: () => void): void;
}

export interface PowerSourceNavigator {
  readonly getBattery?: (() => Promise<BatteryManagerLike>) | undefined;
}

export interface PowerSourceDocument {
  readonly documentElement: Pick<HTMLElement, "removeAttribute" | "setAttribute">;
}

export function readCafePowerSource(
  battery: Pick<BatteryManagerLike, "charging">,
): CafePowerSource {
  return battery.charging === false ? "battery" : "external";
}

/**
 * Keeps the power-source attribute current until the returned cleanup runs.
 * A cleanup that runs before the first read settles discards that read.
 */
export function startCafePowerSourceSync(
  documentRef: PowerSourceDocument = document,
  navigatorRef: PowerSourceNavigator = navigator as PowerSourceNavigator,
): () => void {
  const root = documentRef.documentElement;
  if (typeof navigatorRef.getBattery !== "function") {
    root.removeAttribute(CAFE_POWER_SOURCE_ATTRIBUTE);
    return () => {};
  }

  let disposed = false;
  let battery: BatteryManagerLike | null = null;
  const apply = () => {
    if (disposed || battery === null) return;
    root.setAttribute(CAFE_POWER_SOURCE_ATTRIBUTE, readCafePowerSource(battery));
  };

  let read: Promise<BatteryManagerLike>;
  try {
    read = navigatorRef.getBattery();
  } catch {
    root.removeAttribute(CAFE_POWER_SOURCE_ATTRIBUTE);
    return () => {};
  }
  read.then(
    (manager) => {
      if (disposed) return;
      battery = manager;
      manager.addEventListener("chargingchange", apply);
      apply();
    },
    // Blocked or unsupported: the power source stays unknown.
    () => {},
  );

  return () => {
    disposed = true;
    battery?.removeEventListener("chargingchange", apply);
    battery = null;
    root.removeAttribute(CAFE_POWER_SOURCE_ATTRIBUTE);
  };
}
