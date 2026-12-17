import type { EnvironmentId } from "@cafecode/contracts";

interface OptimisticEntry<TPatch> {
  readonly id: number;
  readonly patch: TPatch;
  status: "pending" | "committed";
}

interface ActiveOptimisticChain<TValue, TPatch, TMeta> {
  readonly environmentId: EnvironmentId;
  baseValue: TValue;
  baseMeta: TMeta | undefined;
  lastPublishedValue: TValue;
  lastPublishedMeta: TMeta | undefined;
  readonly entries: Array<OptimisticEntry<TPatch>>;
}

export interface PrimaryOptimisticLaneSnapshot<TValue, TMeta> {
  readonly environmentId: EnvironmentId;
  readonly value: TValue;
  readonly meta: TMeta | undefined;
}

export interface PrimaryOptimisticWriteHandle {
  readonly commit: () => void;
  readonly rollback: () => void;
}

function areSettingsValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, index) => areSettingsValuesEqual(item, b[index]));
  }
  const aEntries = Object.entries(a);
  const bEntries = Object.entries(b);
  if (aEntries.length !== bEntries.length) {
    return false;
  }
  const bMap = new Map(bEntries);
  return aEntries.every(
    ([key, value]) => bMap.has(key) && areSettingsValuesEqual(value, bMap.get(key)),
  );
}

/**
 * Tracks optimistic primary-server settings writes in chronological issue order
 * so a rejected or synchronously failing write restores only its still-owned
 * changes without clobbering newer local edits, committed writes, or
 * authoritative server snapshots.
 */
export function createPrimaryOptimisticLane<TValue, TPatch, TMeta = undefined>(config: {
  readonly read: () => PrimaryOptimisticLaneSnapshot<TValue, TMeta> | null;
  readonly applyPatch: (current: TValue, patch: TPatch) => TValue;
  readonly publish: (value: TValue, meta: TMeta | undefined) => void;
}) {
  let nextEntryId = 1;
  let activeChain: ActiveOptimisticChain<TValue, TPatch, TMeta> | null = null;

  function isChainOwnedByCurrent(
    chain: ActiveOptimisticChain<TValue, TPatch, TMeta>,
    current: PrimaryOptimisticLaneSnapshot<TValue, TMeta> | null,
  ): current is PrimaryOptimisticLaneSnapshot<TValue, TMeta> {
    return (
      current !== null &&
      current.environmentId === chain.environmentId &&
      current.value === chain.lastPublishedValue &&
      current.meta === chain.lastPublishedMeta
    );
  }

  function foldLeadingCommitted(chain: ActiveOptimisticChain<TValue, TPatch, TMeta>): void {
    while (chain.entries.length > 0 && chain.entries[0]?.status === "committed") {
      const committed = chain.entries.shift();
      if (!committed) {
        break;
      }
      chain.baseValue = config.applyPatch(chain.baseValue, committed.patch);
      chain.baseMeta = undefined;
    }
  }

  function computeEffectiveValue(chain: ActiveOptimisticChain<TValue, TPatch, TMeta>): TValue {
    let value = chain.baseValue;
    for (const entry of chain.entries) {
      value = config.applyPatch(value, entry.patch);
    }
    return value;
  }

  function begin(patch: TPatch): PrimaryOptimisticWriteHandle | null {
    const current = config.read();
    if (!current) {
      activeChain = null;
      return null;
    }

    const entryId = nextEntryId++;
    const entry: OptimisticEntry<TPatch> = {
      id: entryId,
      patch,
      status: "pending",
    };

    let chain: ActiveOptimisticChain<TValue, TPatch, TMeta>;
    if (activeChain && isChainOwnedByCurrent(activeChain, current)) {
      chain = activeChain;
      chain.entries.push(entry);
    } else {
      chain = {
        environmentId: current.environmentId,
        baseValue: current.value,
        baseMeta: current.meta,
        lastPublishedValue: current.value,
        lastPublishedMeta: current.meta,
        entries: [entry],
      };
      activeChain = chain;
    }

    const nextValue = computeEffectiveValue(chain);
    chain.lastPublishedValue = nextValue;
    chain.lastPublishedMeta = undefined;
    config.publish(nextValue, undefined);

    let settled = false;

    return {
      commit() {
        if (settled) {
          return;
        }
        settled = true;
        if (activeChain !== chain) {
          return;
        }
        const latest = config.read();
        if (!isChainOwnedByCurrent(chain, latest)) {
          activeChain = null;
          return;
        }
        const target = chain.entries.find((item) => item.id === entryId);
        if (!target) {
          return;
        }
        target.status = "committed";
        foldLeadingCommitted(chain);
        if (chain.entries.length === 0) {
          activeChain = null;
        }
      },
      rollback() {
        if (settled) {
          return;
        }
        settled = true;
        if (activeChain !== chain) {
          return;
        }
        const latest = config.read();
        if (!isChainOwnedByCurrent(chain, latest)) {
          activeChain = null;
          return;
        }
        const index = chain.entries.findIndex((item) => item.id === entryId);
        if (index === -1) {
          return;
        }
        chain.entries.splice(index, 1);
        foldLeadingCommitted(chain);

        const nextEffectiveValue = computeEffectiveValue(chain);
        const nextEffectiveMeta = chain.entries.length === 0 ? chain.baseMeta : undefined;
        const changed =
          !areSettingsValuesEqual(nextEffectiveValue, latest.value) ||
          !Object.is(nextEffectiveMeta, latest.meta);

        if (chain.entries.length === 0) {
          activeChain = null;
        } else if (changed) {
          chain.lastPublishedValue = nextEffectiveValue;
          chain.lastPublishedMeta = nextEffectiveMeta;
        }

        if (changed) {
          config.publish(nextEffectiveValue, nextEffectiveMeta);
        }
      },
    };
  }

  function reset(): void {
    activeChain = null;
  }

  return { begin, reset };
}
