import type {
  EnvironmentId,
  ModelSelection,
  OrchestrationLatestTurn,
  OrchestrationLiveWork,
  OrchestrationQueuedFollowUp,
  OrchestrationThreadGroupSummary,
  ThreadGroupId,
  ThreadOrigin,
  ThreadProvenance,
  OrchestrationProposedPlanId,
  RepositoryIdentity,
  OrchestrationSessionStatus,
  OrchestrationThreadActivity,
  ProjectScript as ContractProjectScript,
  ThreadId,
  ProjectId,
  TurnId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadGoal,
  CheckpointRef,
  ProviderInteractionMode,
  RuntimeMode,
  SubagentLimits,
  ChatFileAttachment,
} from "@cafecode/contracts";

export type SessionPhase = "disconnected" | "connecting" | "ready" | "running";
export { DEFAULT_RUNTIME_MODE } from "@cafecode/contracts";

export const DEFAULT_INTERACTION_MODE: ProviderInteractionMode = "default";
export type ProjectScript = ContractProjectScript;

export interface ChatImageAttachment {
  type: "image";
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  previewUrl?: string;
}

export type ChatAttachment = ChatImageAttachment | ChatFileAttachment;

export interface ChatMessage {
  id: MessageId;
  role: "user" | "assistant" | "system";
  text: string;
  attachments?: ChatAttachment[];
  turnId?: TurnId | null;
  /** Server-projected exact input association; display only. */
  originatingTurn?: {
    readonly turnId: TurnId;
    readonly state: "running" | "interrupted" | "completed" | "error";
  };
  /** Conclusive renderer-local rejection, retired with its optimistic row. */
  sendFailed?: boolean;
  /**
   * Renderer-local: the connection dropped after this optimistic row was
   * dispatched and bounded reconnect recovery ended without a result. The
   * server may still have it; an arriving server row with the same id retires
   * this optimistic copy. Never proof of failure or authority to resend.
   */
  sendUncertain?: boolean;
  /** Renderer-local, Cafe-authored reason for a failed optimistic row; never provider prose. */
  sendFailureReason?: string;
  /** Renderer-local count of delivery attempts for this content, including this row. */
  sendAttempts?: number;
  /** Renderer-local: this optimistic row is an explicit retry still awaiting admission. */
  sendRetrying?: boolean;
  createdAt: string;
  completedAt?: string | undefined;
  streaming: boolean;
}

export interface ProposedPlan {
  id: OrchestrationProposedPlanId;
  turnId: TurnId | null;
  planMarkdown: string;
  implementedAt: string | null;
  implementationThreadId: ThreadId | null;
  createdAt: string;
  updatedAt: string;
}

export interface TurnDiffFileChange {
  path: string;
  kind?: string | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
}

export interface TurnDiffSummary {
  turnId: TurnId;
  completedAt: string;
  status?: string | undefined;
  files: TurnDiffFileChange[];
  checkpointRef?: CheckpointRef | undefined;
  assistantMessageId?: MessageId | undefined;
  checkpointTurnCount?: number | undefined;
}

export interface Project {
  id: ProjectId;
  environmentId: EnvironmentId;
  name: string;
  cwd: string;
  additionalWorkspaceRoots?: string[];
  repositoryIdentity?: RepositoryIdentity | null;
  defaultModelSelection: ModelSelection | null;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
  scripts: ProjectScript[];
}

export interface Thread {
  id: ThreadId;
  environmentId: EnvironmentId;
  codexThreadId: string | null;
  projectId: ProjectId | null;
  title: string;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  subagentLimits?: SubagentLimits | undefined;
  codexContextWindowOverride?: number | null | undefined;
  codexPostTurnPercent?: number | null | undefined;
  session: ThreadSession | null;
  messages: ChatMessage[];
  proposedPlans: ProposedPlan[];
  error: string | null;
  /** Renderer-only provenance; absent legacy evidence never authorizes a native error popup. */
  errorOrigin?: "local" | "provider" | undefined;
  createdAt: string;
  archivedAt: string | null;
  updatedAt?: string | undefined;
  lastReadAt?: string | null | undefined;
  latestTurn: OrchestrationLatestTurn | null;
  pendingSourceProposedPlan?: OrchestrationLatestTurn["sourceProposedPlan"];
  branch: string | null;
  worktreePath: string | null;
  turnDiffSummaries: TurnDiffSummary[];
  activities: OrchestrationThreadActivity[];
  /** Display-only bounded-detail omission; never native request authority. */
  pendingRequestRetentionTruncated?: boolean | undefined;
  goal?: ProviderThreadGoal | null;
  /** Durable server-owned per-thread follow-up queue items (absent when empty or legacy server). */
  queuedFollowUps?: readonly OrchestrationQueuedFollowUp[] | undefined;
  /** Durable server-owned follow-up pause state (absent when unpaused). */
  followUpQueuePaused?: boolean | undefined;
  /** Detail-only organization metadata; absence is legacy/unrecorded. */
  organization?: ThreadOrganizationDetail | undefined;
}

/**
 * Editable origin label and description plus the immutable recorded creation
 * fact. Organisation only: none of it grants permission or native ownership.
 */
export interface ThreadOrganizationDetail {
  groupId: ThreadGroupId | null;
  origin: ThreadOrigin | null;
  description: string | null;
  provenance: ThreadProvenance | null;
}

export interface ThreadShell {
  id: ThreadId;
  environmentId: EnvironmentId;
  codexThreadId: string | null;
  projectId: ProjectId | null;
  title: string;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  subagentLimits?: SubagentLimits | undefined;
  codexContextWindowOverride?: number | null | undefined;
  codexPostTurnPercent?: number | null | undefined;
  error: string | null;
  /** Local validation is explicit; provider snapshots never inherit this presentation grant. */
  errorOrigin?: "local" | "provider" | undefined;
  createdAt: string;
  archivedAt: string | null;
  updatedAt?: string | undefined;
  lastReadAt?: string | null | undefined;
  branch: string | null;
  worktreePath: string | null;
}

export interface ThreadTurnState {
  latestTurn: OrchestrationLatestTurn | null;
  pendingSourceProposedPlan?: OrchestrationLatestTurn["sourceProposedPlan"];
}

export interface SidebarThreadSummary {
  id: ThreadId;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  title: string;
  interactionMode: ProviderInteractionMode;
  session: ThreadSession | null;
  createdAt: string;
  archivedAt: string | null;
  updatedAt?: string | undefined;
  lastReadAt?: string | null | undefined;
  latestTurn: OrchestrationLatestTurn | null;
  branch: string | null;
  worktreePath: string | null;
  latestUserMessageAt: string | null;
  hasPendingApprovals: boolean;
  hasPendingUserInput: boolean;
  hasActionableProposedPlan: boolean;
  liveWork?: OrchestrationLiveWork | undefined;
  /** Sidebar containment: member of this agent-created group (owner shell lists it). */
  groupId?: ThreadGroupId | null | undefined;
  origin?: ThreadOrigin | undefined;
  /** Live groups this thread owns, rendered as folder rows beneath it. */
  ownedGroups?: readonly OrchestrationThreadGroupSummary[] | undefined;
}

export interface ThreadSession {
  provider: ProviderDriverKind;
  providerInstanceId?: ProviderInstanceId | undefined;
  status: SessionPhase | "error" | "closed";
  activeTurnId?: TurnId | undefined;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  orchestrationStatus: OrchestrationSessionStatus;
  /** Materialized Cafe override only; absence is older/unknown evidence. */
  maxConcurrentSubagents?: number | null | undefined;
  /** Independently materialized Codex setting; absent legacy evidence remains unknown. */
  codexContextWindowOverride?: number | null | undefined;
  /** Nominal auto-compaction request sent at successful native opening, not its
   * resolved threshold. Null is known omission; absent legacy proof is unknown. */
  codexAutoCompactTokenLimit?: number | null | undefined;
  /** Opaque evidence identifying the currently observed native provider runtime. */
  subagentRuntimeId?: string | null | undefined;
}
