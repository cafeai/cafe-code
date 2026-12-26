import type { ProviderDaemonRpcRequest, ThreadId } from "@cafecode/contracts";

/**
 * Identify every immutable Cafe thread referenced by one decoded daemon RPC.
 *
 * Historical JSON must be schema-decoded before it reaches this function; raw
 * string searches are never deletion authority. Fork operations deliberately
 * bind both source and target because either conversation can carry private
 * provider state in the durable command response.
 */
export function providerDaemonRequestThreadIds(
  request: ProviderDaemonRpcRequest,
): ReadonlyArray<ThreadId> {
  switch (request.method) {
    case "prepareFailedRootRecovery":
      return [request.payload.request.threadId];
    case "startSession":
    case "sendTurn":
    case "readFailedRootRecovery":
    case "cancelFailedRootRecovery":
    case "steerTurn":
    case "manageMcp":
    case "computerUse":
    case "readSecurity":
    case "refreshSecurity":
    case "controlTask":
    case "interruptTurn":
    case "respondToRequest":
    case "respondToUserInput":
    case "respondToInteraction":
    case "resolveInteractionUrl":
    case "snoozeUserInput":
    case "stopSession":
    case "reapIdleCodexSession":
    case "reapIdleMuseSession":
    case "reapIdleGeminiSession":
    case "reapIdleClaudeSession":
    case "quiesceThreadForHardDelete":
    case "compactThread":
    case "getGoal":
    case "setGoal":
    case "clearGoal":
    case "rollbackConversation":
    case "prepareConversationRollback":
    case "commitConversationRollback":
    case "finishConversationRollback":
    case "readSubagentDetail":
    case "getSession":
      return [request.payload.threadId];
    case "forkSession":
      return [request.payload.sourceThreadId, request.payload.targetThreadId];
    case "discardSessionFork":
      // The discard payload embeds the complete fork result, including both
      // Cafe identities. Its response/request body is therefore private state
      // owned by both conversations, just like fork creation itself.
      return [request.payload.fork.sourceThreadId, request.payload.fork.targetThreadId];
    case "loginProvider":
    case "restartProviderRuntime":
    case "listSessions":
    case "listAllLiveSessions":
    case "getCapabilities":
    case "getInstanceInfo":
      return [];
    default: {
      const unreachable: never = request;
      return unreachable;
    }
  }
}
