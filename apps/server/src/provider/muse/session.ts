import {
  type ModelSelection,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderSessionStartInput,
  type ServerProviderAuth,
} from "@cafecode/contracts";
import { getModelSelectionStringOptionValue } from "@cafecode/shared/model";
import { createHash } from "node:crypto";
// The CLI canonicalizes runtime roots before comparing a retained session.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { realpath } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { isAbsolute } from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  makeManagementMcpSession,
  toMcpAttachmentProcessError,
} from "../../mcp/sessionConnection.ts";
import type { ManagementSessionBroker } from "../../mcp/sessionRuntime.ts";
import { ProviderAdapterValidationError } from "../Errors.ts";
import { type MuseSubscription, makeMuseAccount, selectMuseModel } from "./account.ts";
import { museCommandId, type MuseHost } from "./transport.ts";

export const MUSE = ProviderDriverKind.make("muse");
export interface MuseAdapterOptions {
  readonly enabled: boolean;
  readonly binaryPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly nativeHome?: string | undefined;
  readonly refresh?: Effect.Effect<ServerProviderAuth> | undefined;
  readonly instanceId: ProviderInstanceId;
  readonly instanceGeneration?: string | undefined;
}
export const invalid = (operation: string, issue: string) =>
  new ProviderAdapterValidationError({ provider: MUSE, operation, issue });
const startError = (issue: string) => invalid("startSession", issue);
const mismatch = () =>
  startError(
    "Muse could not verify the saved subscription profile, conversation or workspace. Check the selected account.",
  );
const SessionId = Schema.String.check(Schema.isUUID());
const isCursor = Schema.is(
  Schema.Struct({
    version: Schema.Literal(1),
    instanceId: Schema.String,
    threadId: Schema.String,
    sessionId: SessionId,
    cwd: Schema.String,
    scope: Schema.String,
  }),
);
export const fullPermission = Schema.is(
  Schema.Struct({
    profileId: Schema.Literal(":unrestricted"),
    reviewerAuthority: Schema.Literal("none"),
    axes: Schema.Struct({
      filesystem: Schema.Literal("unrestricted"),
      network: Schema.Literal("enabled"),
      approval: Schema.Literal("allowAll"),
      reviewer: Schema.Literal("none"),
    }),
  }),
);
const Session = Schema.Struct({
  sessionId: SessionId,
  status: Schema.Literals(["idle", "notLoaded", "running", "needsInput"]),
  activeTurnId: Schema.NullOr(SessionId),
  workspaceRoot: Schema.NonEmptyString,
  providerId: Schema.Literal("meta"),
  modelId: Schema.NullOr(Schema.String),
  kind: Schema.Literal("root"),
  quiescent: Schema.optionalKey(Schema.Boolean),
  runningElsewhere: Schema.optionalKey(Schema.Boolean),
  permissionState: Schema.optionalKey(Schema.Unknown),
  approvalMode: Schema.optionalKey(Schema.Struct({ mode: Schema.String })),
});
const isSession = Schema.is(Schema.Struct({ session: Session }));
const isHistory = Schema.is(
  Schema.Struct({ session: Session, pendingRequests: Schema.Array(Schema.Unknown) }),
);
const isLive = Schema.is(
  Schema.Struct({
    session: Session,
    pendingRequests: Schema.Array(Schema.Unknown),
    recoveryObservation: Schema.Struct({
      sessionId: SessionId,
      requestedMode: Schema.Literal("off"),
      effectiveMode: Schema.Literal("off"),
    }),
  }),
);
function checkSession(
  session: typeof Session.Type,
  id: string,
  root: string,
  model: string,
  activeTurnId: string | null = null,
) {
  return (
    session.sessionId === id &&
    session.workspaceRoot === root &&
    (activeTurnId === null
      ? session.status === "idle"
      : session.status === "running" || session.status === "needsInput") &&
    session.activeTurnId === activeTurnId &&
    session.modelId === model &&
    !session.runningElsewhere &&
    session.approvalMode?.mode === "allowAll" &&
    fullPermission(session.permissionState)
  );
}

export const effortFor = (selection: ModelSelection | undefined) =>
  getModelSelectionStringOptionValue(selection, "reasoningEffort");

export const canonicalMuseRoots = Effect.fn("canonicalMuseRoots")(function* (
  cwd: string,
  extra: readonly string[],
) {
  return yield* Effect.forEach([cwd, ...extra], (path) =>
    Effect.tryPromise({
      try: async () => {
        if (!isAbsolute(path)) throw new Error("Relative workspace.");
        return realpath(path);
      },
      catch: () => startError("Muse Code requires an existing absolute workspace directory."),
    }),
  );
});

export type MuseAccount = ReturnType<typeof makeMuseAccount>;
export interface MuseBinding {
  readonly host: MuseHost;
  readonly sessionId: string;
  readonly root: string;
  readonly model: string;
}

// The display label is only a change detector. The persistent scope is the
// selected CLI profile under this particular Cafe account generation.
// No credential, username, or subscription reading belongs in the cursor.
function profileScope(options: MuseAdapterOptions, host: MuseHost, subscription: MuseSubscription) {
  return createHash("sha256")
    .update("cafe-muse-profile-v1\0")
    .update(options.instanceGeneration ?? "")
    .update("\0")
    .update(host.home)
    .update("\0")
    .update(subscription.label ?? "")
    .digest("hex");
}

// Read the authenticated host, never the renderer or a cached session.
// A terminal or a pending callback observed here proves a new steer has
// not been written. A different owner or permission profile is an error.
export const readMuseSteerTarget = Effect.fn("readMuseSteerTarget")(function* (
  bound: MuseBinding,
  turnId: string,
) {
  const { host, sessionId, root, model } = bound;
  const read = yield* host.request("session/read", { sessionId, excludeItems: true });
  if (!isLive(read) || read.recoveryObservation.sessionId !== sessionId)
    return yield* invalid("session/read", "Muse Code could not verify the running session.");
  if (checkSession(read.session, sessionId, root, model)) return false;
  if (!checkSession(read.session, sessionId, root, model, turnId))
    return yield* invalid(
      "session/read",
      "Muse Code could not verify the running turn and Full access.",
    );
  return read.session.status === "running" && read.pendingRequests.length === 0;
});

export const readMuseIdle = Effect.fn("readMuseIdle")(function* (bound: MuseBinding) {
  const { host, sessionId, root, model } = bound;
  const read = yield* host.request("session/read", { sessionId, excludeItems: true });
  if (
    !isLive(read) ||
    read.recoveryObservation.sessionId !== sessionId ||
    read.pendingRequests.length ||
    !checkSession(read.session, sessionId, root, model)
  )
    return yield* invalid(
      "session/read",
      "Muse Code did not confirm an idle session with the selected model, Full access and automatic recovery disabled.",
    );
  // A just-opened session can be idle while housekeeping is still active.
  // Only the stronger quiescent observation admits automatic retirement.
  return read.session.quiescent === true;
});

export const bindMuseSession = Effect.fn("bindMuseSession")(function* (
  options: MuseAdapterOptions,
  input: ProviderSessionStartInput,
  roots: readonly string[],
  host: MuseHost,
  account: MuseAccount,
  management?: ManagementSessionBroker,
) {
  const root = roots[0];
  if (!root) return yield* mismatch();
  const resume = input.resumeCursor;
  if (
    resume != null &&
    (!isCursor(resume) ||
      resume.threadId !== input.threadId ||
      resume.instanceId !== options.instanceId ||
      resume.cwd !== root)
  )
    return yield* mismatch();
  const subscription = yield* account.verify;
  const scope = profileScope(options, host, subscription);
  if (resume != null && resume.scope !== scope) return yield* mismatch();
  const catalog = yield* account.catalog;
  const selected = yield* selectMuseModel(
    catalog,
    input.modelSelection?.model,
    effortFor(input.modelSelection),
  );
  if (resume != null) {
    const prior = yield* host.request("session/read", {
      sessionId: resume.sessionId,
      excludeItems: true,
    });
    if (
      !isHistory(prior) ||
      prior.session.sessionId !== resume.sessionId ||
      prior.session.workspaceRoot !== root ||
      prior.session.activeTurnId !== null ||
      (prior.session.status !== "notLoaded" && prior.session.status !== "idle") ||
      prior.session.runningElsewhere ||
      prior.pendingRequests.length
    )
      return yield* mismatch();
  }
  // Issue only after verifying the chat, account and any saved native history.
  // The session scope revokes before host close, including a refused resume.
  const bridge = management
    ? yield* Effect.acquireRelease(
        makeManagementMcpSession({
          threadId: input.threadId,
          providerInstanceId: options.instanceId,
          sessionBroker: management,
        }).pipe(
          Effect.mapError((cause) =>
            toMcpAttachmentProcessError({
              provider: MUSE,
              threadId: input.threadId,
              cause,
              fallbackDetail: "Cafe management tools are unavailable.",
              fallbackCategory: "management-tools-attach",
            }),
          ),
        ),
        (binding) => binding?.dispose ?? Effect.void,
      )
    : undefined;
  yield* account.verify;
  // Workspace trust loads project configuration. Muse still needs the native
  // unrestricted profile on every opening for filesystem, network and approvals.
  const opened = yield* host.request(resume == null ? "session/start" : "session/resume", {
    commandId: yield* museCommandId,
    workspaceRoots: roots,
    modelId: selected.slug,
    permissionProfile: ":unrestricted",
    recoveryMode: "off",
    ...(bridge
      ? {
          config: {
            mcpServers: {
              [bridge.name]: {
                transport: "stdio",
                ...bridge.launch,
                framing: "lineDelimitedJson",
                mode: "optional",
              },
            },
          },
        }
      : {}),
    ...(resume != null
      ? { sessionId: resume.sessionId, autoRecover: false, excludeItems: true }
      : {}),
  });
  if (
    !isSession(opened) ||
    (resume != null && (!isHistory(opened) || opened.pendingRequests.length))
  )
    return yield* mismatch();
  const sessionId = resume?.sessionId ?? opened.session.sessionId;
  if (!checkSession(opened.session, sessionId, root, selected.slug))
    return yield* startError(
      "Muse Code did not adopt the requested account, workspace, model and Full access profile.",
    );
  const binding = { host, sessionId, root, model: selected.slug };
  yield* readMuseIdle(binding);
  return {
    binding,
    catalog,
    cursor: {
      version: 1,
      instanceId: options.instanceId,
      threadId: input.threadId,
      sessionId,
      cwd: root,
      scope,
    },
  };
});
