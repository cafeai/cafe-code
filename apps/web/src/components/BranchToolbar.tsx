import { type EnvironmentId } from "@cafecode/contracts";

import {
  BranchToolbarEnvironmentSelector,
  type EnvironmentOption,
} from "./BranchToolbarEnvironmentSelector";

interface BranchToolbarProps {
  environmentId: EnvironmentId;
  availableEnvironments?: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
}

export function BranchToolbar({
  environmentId,
  availableEnvironments,
  onEnvironmentChange,
}: BranchToolbarProps) {
  if (!availableEnvironments || availableEnvironments.length <= 1 || !onEnvironmentChange) {
    return null;
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-2 pb-3 pt-1">
      <div className="flex flex-wrap items-center gap-2">
        <BranchToolbarEnvironmentSelector
          envLocked={false}
          environmentId={environmentId}
          availableEnvironments={availableEnvironments}
          onEnvironmentChange={onEnvironmentChange}
        />
      </div>
    </div>
  );
}
