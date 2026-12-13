import * as Schema from "effect/Schema";

import { PortSchema } from "./baseSchemas.ts";
import { ProviderDaemonClientConfig } from "./providerDaemon.ts";

// The Debug desktop gives its backend a one-shot output pipe. The only
// possible request is a graceful relaunch of the parent that owns that pipe.
export const DESKTOP_RESTART_FD = 6;
export const DESKTOP_RESTART_BYTE = 1;

/** Private desktop evidence for discarding stale routes after a POSIX drain.
 * The primary, supervisor and public connection descriptors never carry it. */
export const DrainingProviderDaemonClientConfig = Schema.Struct({
  ...ProviderDaemonClientConfig.fields,
  drainingPid: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  ),
});
export type DrainingProviderDaemonClientConfig = typeof DrainingProviderDaemonClientConfig.Type;

export const DesktopBackendBootstrap = Schema.Struct({
  mode: Schema.Literal("desktop"),
  noBrowser: Schema.Boolean,
  port: PortSchema,
  httpsPort: Schema.optional(PortSchema),
  cafeCodeHome: Schema.String,
  // Keep the historical home field effective, so a stale child that ignores
  // new metadata still cannot open Production for a Debug launch. New children
  // validate the configured/effective pair and resolve it exactly once.
  dataProfile: Schema.optional(Schema.Literals(["production", "debug"])),
  configuredCafeCodeHome: Schema.optional(Schema.String),
  host: Schema.String,
  desktopBootstrapToken: Schema.String,
  // A separate per-spawn secret proves that readiness came from this exact
  // child. It is never a renderer/bootstrap credential or public descriptor.
  desktopReadinessToken: Schema.optional(
    Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-f0-9]{64}$/u)),
  ),
  // The desktop alone opts into its exact child's private progress pipe.
  // Never infer this descriptor from ambient process state or an environment.
  startupProgressFd: Schema.optional(Schema.Literal(4)),
  // Mac desktop only: the actual child's content-free power-state lease pipe.
  desktopPowerStateFd: Schema.optional(Schema.Literal(5)),
  desktopRestartFd: Schema.optional(Schema.Literal(DESKTOP_RESTART_FD)),
  // This pair belongs only to this child. The desktop remains the sole writer.
  desktopPluginFds: Schema.optional(Schema.Tuple([Schema.Literal(7), Schema.Literal(8)])),
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
  providerDaemon: Schema.optional(ProviderDaemonClientConfig),
  drainingProviderDaemons: Schema.optional(
    Schema.Array(DrainingProviderDaemonClientConfig).check(Schema.isMaxLength(16)),
  ),
});

export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;
