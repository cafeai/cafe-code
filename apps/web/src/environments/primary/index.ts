export {
  getPrimaryKnownEnvironment,
  readPrimaryEnvironmentDescriptor,
  resetPrimaryEnvironmentDescriptorForTests,
  resolveInitialPrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentId,
  writePrimaryEnvironmentDescriptor,
  __resetPrimaryEnvironmentBootstrapForTests,
  __resetPrimaryEnvironmentDescriptorBootstrapForTests,
} from "./context";

export {
  resolveInitialPrimaryEnvironmentDescriptor as ensurePrimaryEnvironmentReady,
  writePrimaryEnvironmentDescriptor as updatePrimaryEnvironmentDescriptor,
} from "./context";

export {
  clearServerAdminPassword,
  createServerPairingCredential,
  fetchServerAdminPasswordStatus,
  fetchSessionState,
  getPrimarySessionRole,
  listServerClientSessions,
  listServerPairingLinks,
  peekPairingTokenFromUrl,
  resolveInitialServerAuthGateState,
  revalidateServerAuthGateForPairing,
  revokeOtherServerClientSessions,
  revokeServerClientSession,
  revokeServerPairingLink,
  setServerAdminPassword,
  stripPairingTokenFromUrl,
  submitServerAuthCredential,
  submitServerPasswordCredential,
  subscribePrimarySessionRole,
  updateServerClientSessionRole,
  getServerSecondFactorChallengeReason,
  isServerSecondFactorChallenge,
  takePairingTokenFromUrl,
  type ServerClientSessionRecord,
  type ServerPairingLinkRecord,
  type ServerSecondFactorChallengeReason,
  type UpdateServerClientSessionRoleResult,
  __resetServerAuthBootstrapForTests,
} from "./auth";

export { resolvePrimaryEnvironmentHttpUrl, isLoopbackHostname } from "./target";
