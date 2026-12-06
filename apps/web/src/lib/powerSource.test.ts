import { describe, expect, it } from "vitest";

import {
  CAFE_POWER_SOURCE_ATTRIBUTE,
  readCafePowerSource,
  startCafePowerSourceSync,
} from "./powerSource";

function fakeDocument() {
  const attributes = new Map<string, string>();
  return {
    attributes,
    documentElement: {
      setAttribute: (name: string, value: string) => {
        attributes.set(name, value);
      },
      removeAttribute: (name: string) => {
        attributes.delete(name);
      },
    },
  };
}

function fakeBattery(charging: boolean) {
  const listeners = new Set<() => void>();
  return {
    charging,
    listeners,
    addEventListener: (_type: "chargingchange", listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: "chargingchange", listener: () => void) => {
      listeners.delete(listener);
    },
    setCharging(next: boolean) {
      this.charging = next;
      for (const listener of listeners) listener();
    },
  };
}

async function settled(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("power source", () => {
  it("reads battery only from an explicit not-charging report", () => {
    expect(readCafePowerSource({ charging: false })).toBe("battery");
    expect(readCafePowerSource({ charging: true })).toBe("external");
  });

  it("publishes the power source and follows plugging in and unplugging", async () => {
    const documentRef = fakeDocument();
    const battery = fakeBattery(false);
    const stop = startCafePowerSourceSync(documentRef, { getBattery: async () => battery });
    await settled();
    expect(documentRef.attributes.get(CAFE_POWER_SOURCE_ATTRIBUTE)).toBe("battery");

    battery.setCharging(true);
    expect(documentRef.attributes.get(CAFE_POWER_SOURCE_ATTRIBUTE)).toBe("external");
    battery.setCharging(false);
    expect(documentRef.attributes.get(CAFE_POWER_SOURCE_ATTRIBUTE)).toBe("battery");

    stop();
    expect(documentRef.attributes.has(CAFE_POWER_SOURCE_ATTRIBUTE)).toBe(false);
    expect(battery.listeners.size).toBe(0);
    battery.setCharging(true);
    expect(documentRef.attributes.has(CAFE_POWER_SOURCE_ATTRIBUTE)).toBe(false);
  });

  it("leaves the power source unknown when it cannot be read", async () => {
    // Unknown must never look like "on battery": the stylesheet only stops the
    // stars for an explicit battery report.
    const unsupported = fakeDocument();
    startCafePowerSourceSync(unsupported, {});
    expect(unsupported.attributes.has(CAFE_POWER_SOURCE_ATTRIBUTE)).toBe(false);

    const refused = fakeDocument();
    startCafePowerSourceSync(refused, { getBattery: async () => Promise.reject(new Error("no")) });
    await settled();
    expect(refused.attributes.has(CAFE_POWER_SOURCE_ATTRIBUTE)).toBe(false);

    const throwing = fakeDocument();
    startCafePowerSourceSync(throwing, {
      getBattery: () => {
        throw new Error("blocked");
      },
    });
    expect(throwing.attributes.has(CAFE_POWER_SOURCE_ATTRIBUTE)).toBe(false);
  });

  it("discards a read that settles after cleanup", async () => {
    const documentRef = fakeDocument();
    const battery = fakeBattery(false);
    const stop = startCafePowerSourceSync(documentRef, { getBattery: async () => battery });
    stop();
    await settled();
    expect(documentRef.attributes.has(CAFE_POWER_SOURCE_ATTRIBUTE)).toBe(false);
    expect(battery.listeners.size).toBe(0);
  });
});
