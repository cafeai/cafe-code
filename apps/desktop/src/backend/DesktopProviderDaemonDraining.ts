import * as crypto from "node:crypto";
// Native O_NOFOLLOW/O_DIRECTORY checks and bigint identity are the control boundary.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs/promises";
// O_NOFOLLOW and O_DIRECTORY have no equivalent in the ordinary filesystem abstraction.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { constants } from "node:fs";
// Resolve exact draining marker/credential/socket names in the local state dir.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as path from "node:path";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  PROVIDER_DAEMON_DRAIN_PATH,
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_LEASES_PATH,
  ProviderDaemonDrainRequest,
  ProviderDaemonDrainResponse,
  ProviderDaemonHealth,
  ProviderDaemonLeaseRequest,
  ProviderDaemonLeaseResponse,
  ProviderDaemonMarker,
  type DrainingProviderDaemonClientConfig,
  type ProviderDaemonClientConfig,
  type ProviderDaemonHealth as ProviderDaemonHealthValue,
  type ProviderDaemonLeaseResponse as ProviderDaemonLeaseResponseValue,
  type ProviderDaemonMarker as ProviderDaemonMarkerValue,
} from "@cafecode/contracts";
import { requestProviderDaemonJson } from "@cafecode/shared/providerDaemonHttp";

import { observeProviderDaemonProcess } from "@cafecode/shared/providerDaemonProcess";
import {
  captureProviderDaemonStartupRetirementEvidence,
  providerDaemonRetirementRequest,
  readPrivateFile,
  retireProviderDaemonForStartup,
  verifyProviderDaemonStartupRetirementEvidence,
  type ProviderDaemonStartupRetirementEvidence,
} from "./DesktopProviderDaemonRetirement.ts";

export const MAX_DRAINING_PROVIDER_DAEMONS = 8;
const MAX_DRAINING_SCAN_ENTRIES = 32;
const DRAINING_FILE_PATTERN = /^([a-f0-9]{16})\.json$/;
const DAEMON_ID_PATTERN = /^[a-f0-9]{16}$/;
const DAEMON_SOCKET_PATTERN = /^d-[a-f0-9]{16}\.sock$/;

/** Fixed feedback only: paths, tokens, and internal causes remain private. */
export class ProviderDaemonDrainError extends Error {
  constructor() {
    super("Provider daemon drain could not be verified.");
    this.name = "ProviderDaemonDrainError";
  }
}

export interface TrackedDrainingDaemon {
  readonly daemonId: string;
  readonly marker: ProviderDaemonMarkerValue;
  readonly markerPath: string;
  readonly credentialPath: string;
  readonly rootEndpoint: ProviderDaemonClientConfig;
  readonly backendEndpoint: DrainingProviderDaemonClientConfig;
  readonly lastHealth?: ProviderDaemonHealthValue;
}

const decodeMarkerOption = Schema.decodeUnknownOption(Schema.fromJsonString(ProviderDaemonMarker));
const encodeMarkerJson = Schema.encodeSync(Schema.fromJsonString(ProviderDaemonMarker));
const decodeDrainRequestOption = Schema.decodeUnknownOption(ProviderDaemonDrainRequest);
const encodeDrainRequestJson = Schema.encodeSync(Schema.fromJsonString(ProviderDaemonDrainRequest));
const decodeDrainResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonDrainResponse),
);
const decodeHealthJson = Schema.decodeUnknownSync(Schema.fromJsonString(ProviderDaemonHealth));
const encodeLeaseRequestJson = Schema.encodeSync(Schema.fromJsonString(ProviderDaemonLeaseRequest));
const decodeLeaseResponseJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonLeaseResponse),
);

function hasEnoentCode(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

export function isAllowedProviderDaemonIpcSocketPath(
  ipcDir: string,
  socketPath: string | undefined,
): socketPath is string {
  if (typeof socketPath !== "string" || socketPath.length === 0) {
    return false;
  }
  if (path.dirname(socketPath) !== ipcDir) {
    return false;
  }
  const baseName = path.basename(socketPath);
  return baseName === "provider-daemon.sock" || DAEMON_SOCKET_PATTERN.test(baseName);
}

export function providerDaemonDrainRequest(
  marker: ProviderDaemonMarkerValue,
  health: ProviderDaemonHealthValue,
): ProviderDaemonDrainRequest | undefined {
  if (
    marker.version !== 2 ||
    marker.mode !== "provider-daemon" ||
    health.mode !== "provider-daemon" ||
    marker.transport !== "ipc" ||
    health.transport !== "ipc" ||
    marker.protocolVersion !== 1 ||
    health.protocolVersion !== 1 ||
    health.retirementProtocol !== 1 ||
    health.drainProtocol !== 1 ||
    health.upstreamSupervisor !== undefined ||
    health.supervisorProcess !== undefined ||
    marker.pid !== health.pid ||
    marker.appVersion !== health.version ||
    marker.daemonId === undefined ||
    !DAEMON_ID_PATTERN.test(marker.daemonId) ||
    marker.daemonId !== health.daemonId ||
    marker.dataProfile === undefined ||
    marker.dataProfile !== health.dataProfile ||
    marker.dataProfileId === undefined ||
    marker.dataProfileId !== health.dataProfileId ||
    marker.runtimeBuildId === undefined ||
    marker.runtimeBuildId !== health.runtimeBuildId ||
    !/^[a-f0-9]{64}$/.test(marker.runtimeBuildId)
  ) {
    return undefined;
  }
  const candidate = {
    protocolVersion: 1 as const,
    pid: health.pid,
    startedAt: health.startedAt,
    runtimeBuildId: health.runtimeBuildId,
    daemonId: marker.daemonId,
    dataProfile: marker.dataProfile,
    dataProfileId: marker.dataProfileId,
    nonce: crypto.randomBytes(32).toString("hex"),
  };
  return Option.getOrUndefined(decodeDrainRequestOption(candidate));
}

async function verifyPrivateDirectory(dirPath: string): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new ProviderDaemonDrainError();
  }
  const expectedUid = BigInt(uid);
  const stat = await fs.lstat(dirPath, { bigint: true });
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== expectedUid ||
    (stat.mode & 0o077n) !== 0n
  ) {
    throw new ProviderDaemonDrainError();
  }
  const dirHandle = await fs.open(
    dirPath,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const fdStat = await dirHandle.stat({ bigint: true });
    if (
      !fdStat.isDirectory() ||
      fdStat.dev !== stat.dev ||
      fdStat.ino !== stat.ino ||
      fdStat.uid !== expectedUid ||
      fdStat.gid !== stat.gid ||
      fdStat.mode !== stat.mode ||
      (fdStat.mode & 0o077n) !== 0n
    ) {
      throw new ProviderDaemonDrainError();
    }
  } finally {
    await dirHandle.close();
  }
}

async function ensurePrivateDrainingDir(drainingDir: string): Promise<void> {
  try {
    const stat = await fs.lstat(drainingDir, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ProviderDaemonDrainError();
    }
  } catch (error) {
    if (!hasEnoentCode(error)) {
      throw error instanceof ProviderDaemonDrainError ? error : new ProviderDaemonDrainError();
    }
    await fs.mkdir(drainingDir, { recursive: true, mode: 0o700 });
  }
  await fs.chmod(drainingDir, 0o700);
  await verifyPrivateDirectory(drainingDir);
}

async function atomicWritePrivateFile(filePath: string, data: string | Uint8Array): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, data, { mode: 0o600 });
    await fs.chmod(tempPath, 0o600);
    await fs.rename(tempPath, filePath);
    await fs.chmod(filePath, 0o600);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function safeRemovePrivateFile(filePath: string): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new ProviderDaemonDrainError();
  }
  try {
    const stat = await fs.lstat(filePath, { bigint: true });
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1n ||
      stat.uid !== BigInt(uid) ||
      (stat.mode & 0o077n) !== 0n
    ) {
      throw new ProviderDaemonDrainError();
    }
    await fs.unlink(filePath);
  } catch (error) {
    if (hasEnoentCode(error)) {
      return;
    }
    throw error instanceof ProviderDaemonDrainError ? error : new ProviderDaemonDrainError();
  }
}

async function defaultFetchHealth(
  endpoint: ProviderDaemonClientConfig,
  signal?: AbortSignal,
): Promise<ProviderDaemonHealthValue> {
  const response = await requestProviderDaemonJson(endpoint, PROVIDER_DAEMON_HEALTH_PATH, {
    timeoutMs: 5_000,
    maxResponseBytes: 1_048_576,
    ...(signal === undefined ? {} : { signal }),
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new ProviderDaemonDrainError();
  }
  return decodeHealthJson(response.body);
}

async function defaultIssueLease(
  endpoint: ProviderDaemonClientConfig,
  signal?: AbortSignal,
): Promise<ProviderDaemonLeaseResponseValue> {
  const response = await requestProviderDaemonJson(endpoint, PROVIDER_DAEMON_LEASES_PATH, {
    method: "POST",
    body: encodeLeaseRequestJson({
      clientKind: "desktop-main",
      capabilities: ["health", "events", "rpc"],
    }),
    timeoutMs: 5_000,
    ...(signal === undefined ? {} : { signal }),
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new ProviderDaemonDrainError();
  }
  return decodeLeaseResponseJson(response.body);
}

function validateDrainingMarker(input: {
  readonly marker: ProviderDaemonMarkerValue;
  readonly expectedDaemonId: string;
  readonly expectedCredentialPath: string;
  readonly ipcDir: string;
  readonly expectedDataProfile: "production" | "debug";
  readonly expectedDataProfileId: string;
}): boolean {
  const { marker } = input;
  return (
    marker.version === 2 &&
    marker.mode === "provider-daemon" &&
    marker.daemonId === input.expectedDaemonId &&
    marker.dataProfile === input.expectedDataProfile &&
    marker.dataProfileId === input.expectedDataProfileId &&
    marker.transport === "ipc" &&
    isAllowedProviderDaemonIpcSocketPath(input.ipcDir, marker.socketPath) &&
    marker.credentialPath === input.expectedCredentialPath
  );
}

async function resolveRootEndpoint(input: {
  readonly daemonId: string;
  readonly marker: ProviderDaemonMarkerValue;
  readonly credentialPath: string;
  readonly decryptCredential: (bytes: Uint8Array) => Promise<string>;
}): Promise<ProviderDaemonClientConfig> {
  const credentialFile = await readPrivateFile(input.credentialPath, 8_192);
  const token =
    input.marker.credentialEncrypted === false
      ? credentialFile.bytes.toString("utf8")
      : await input.decryptCredential(credentialFile.bytes);
  return {
    daemonId: input.daemonId,
    httpBaseUrl: input.marker.httpBaseUrl,
    transport: "ipc",
    socketPath: input.marker.socketPath,
    token,
  };
}

/**
 * Ask the exact verified primary daemon to transition into draining mode, then
 * record its draining marker & credential in `drainingDir`. Primary recovery
 * files stay untouched until the replacement green daemon commits its own marker.
 */
export async function drainProviderDaemonForStartup(
  input: {
    readonly endpoint: ProviderDaemonClientConfig;
    readonly marker: ProviderDaemonMarkerValue;
    readonly request: ProviderDaemonDrainRequest;
    readonly evidence: ProviderDaemonStartupRetirementEvidence;
    readonly markerPath: string;
    readonly credentialPath: string;
    readonly drainingDir: string;
    readonly signal: AbortSignal;
  },
  dependencies: {
    readonly requestJson?: typeof requestProviderDaemonJson;
  } = {},
): Promise<void> {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(5_000)]);
  try {
    signal.throwIfAborted();
    if (input.marker.daemonId !== input.request.daemonId) {
      throw new ProviderDaemonDrainError();
    }
    await verifyProviderDaemonStartupRetirementEvidence(input.evidence, signal);
    const credentialFile = await readPrivateFile(input.credentialPath, 8_192);
    signal.throwIfAborted();

    const response = await (dependencies.requestJson ?? requestProviderDaemonJson)(
      input.endpoint,
      PROVIDER_DAEMON_DRAIN_PATH,
      {
        method: "POST",
        body: encodeDrainRequestJson(input.request),
        timeoutMs: 5_000,
        maxResponseBytes: 2_048,
        signal,
      },
    );
    if (response.statusCode !== 200) {
      throw new ProviderDaemonDrainError();
    }
    const receipt = decodeDrainResponse(response.body);
    for (const key of Object.keys(input.request) as (keyof ProviderDaemonDrainRequest)[]) {
      if (receipt[key] !== input.request[key]) {
        throw new ProviderDaemonDrainError();
      }
    }

    await ensurePrivateDrainingDir(input.drainingDir);
    const drainingCredentialPath = path.join(
      input.drainingDir,
      `${input.request.daemonId}.token.bin`,
    );
    const drainingMarkerPath = path.join(input.drainingDir, `${input.request.daemonId}.json`);
    const drainingMarker: ProviderDaemonMarkerValue = {
      ...input.marker,
      draining: true,
      credentialPath: drainingCredentialPath,
    };
    await atomicWritePrivateFile(drainingCredentialPath, credentialFile.bytes);
    await atomicWritePrivateFile(drainingMarkerPath, `${encodeMarkerJson(drainingMarker)}\n`);
  } catch {
    throw new ProviderDaemonDrainError();
  }
}

export async function discoverDrainingProviderDaemons(
  input: {
    readonly drainingDir: string;
    readonly ipcDir: string;
    readonly expectedDataProfile: "production" | "debug";
    readonly expectedDataProfileId: string;
    readonly existing?: ReadonlyMap<string, TrackedDrainingDaemon>;
    readonly excludeDaemonId?: string;
    readonly excludePid?: number;
    readonly decryptCredential: (bytes: Uint8Array) => Promise<string>;
    readonly signal?: AbortSignal;
  },
  dependencies: {
    readonly observeProcess?: typeof observeProviderDaemonProcess;
    readonly fetchHealth?: typeof defaultFetchHealth;
    readonly issueLease?: typeof defaultIssueLease;
  } = {},
): Promise<ReadonlyArray<TrackedDrainingDaemon>> {
  try {
    await fs.lstat(input.drainingDir, { bigint: true });
  } catch (error) {
    if (hasEnoentCode(error)) {
      return [];
    }
    throw new ProviderDaemonDrainError();
  }

  try {
    await verifyPrivateDirectory(input.drainingDir);
  } catch {
    throw new ProviderDaemonDrainError();
  }

  const observe = dependencies.observeProcess ?? observeProviderDaemonProcess;
  const fetchHealth = dependencies.fetchHealth ?? defaultFetchHealth;
  const issueLease = dependencies.issueLease ?? defaultIssueLease;
  const entries = (await fs.readdir(input.drainingDir))
    .filter((name) => DRAINING_FILE_PATTERN.test(name))
    .toSorted()
    .slice(0, MAX_DRAINING_SCAN_ENTRIES);

  const tracked: TrackedDrainingDaemon[] = [];
  for (const fileName of entries) {
    if (tracked.length >= MAX_DRAINING_PROVIDER_DAEMONS) {
      break;
    }
    const match = DRAINING_FILE_PATTERN.exec(fileName);
    if (match === null) continue;
    const daemonId = match[1]!;
    const markerPath = path.join(input.drainingDir, fileName);
    const credentialPath = path.join(input.drainingDir, `${daemonId}.token.bin`);

    let marker: ProviderDaemonMarkerValue | undefined;
    try {
      const rawMarker = await readPrivateFile(markerPath, 65_536);
      marker = Option.getOrUndefined(decodeMarkerOption(rawMarker.bytes.toString("utf8")));
    } catch {
      continue;
    }
    if (
      marker === undefined ||
      !validateDrainingMarker({
        marker,
        expectedDaemonId: daemonId,
        expectedCredentialPath: credentialPath,
        ipcDir: input.ipcDir,
        expectedDataProfile: input.expectedDataProfile,
        expectedDataProfileId: input.expectedDataProfileId,
      })
    ) {
      continue;
    }
    if (
      (input.excludeDaemonId !== undefined && marker.daemonId === input.excludeDaemonId) ||
      (input.excludePid !== undefined && marker.pid === input.excludePid)
    ) {
      continue;
    }

    const processState = observe(marker.pid);
    if (processState === "exited") {
      await safeRemovePrivateFile(markerPath).catch(() => undefined);
      await safeRemovePrivateFile(credentialPath).catch(() => undefined);
      continue;
    }
    if (processState === "unknown") {
      continue;
    }

    const previous = input.existing?.get(daemonId);
    if (
      previous !== undefined &&
      previous.marker.pid === marker.pid &&
      previous.marker.createdAt === marker.createdAt &&
      previous.marker.socketPath === marker.socketPath
    ) {
      tracked.push(previous);
      continue;
    }

    try {
      const rootEndpoint = await resolveRootEndpoint({
        daemonId,
        marker,
        credentialPath,
        decryptCredential: input.decryptCredential,
      });
      const health = await fetchHealth(rootEndpoint, input.signal);
      if (
        health.mode !== "provider-daemon" ||
        health.pid !== marker.pid ||
        health.daemonId !== daemonId ||
        health.dataProfile !== input.expectedDataProfile ||
        health.dataProfileId !== input.expectedDataProfileId ||
        health.upstreamSupervisor !== undefined ||
        health.supervisorProcess !== undefined
      ) {
        continue;
      }
      const lease = await issueLease(rootEndpoint, input.signal);
      const backendEndpoint: DrainingProviderDaemonClientConfig = {
        ...rootEndpoint,
        token: lease.token,
        leaseId: lease.leaseId,
        // Only the authenticated process matching this private marker can
        // identify the owner whose eventual absence the backend may observe.
        ...(marker.draining === true && health.draining === true && health.transport === "ipc"
          ? { drainingPid: health.pid }
          : {}),
      };
      tracked.push({
        daemonId,
        marker,
        markerPath,
        credentialPath,
        rootEndpoint,
        backendEndpoint,
        lastHealth: health,
      });
    } catch {
      continue;
    }
  }
  return tracked;
}

/** Pure read-only update preflight for draining daemons. */
export async function verifyDrainingDaemonUpdateReadiness(
  input: {
    readonly drainingDir: string;
    readonly ipcDir: string;
    readonly expectedDataProfile: "production" | "debug";
    readonly expectedDataProfileId: string;
    readonly decryptCredential: (bytes: Uint8Array) => Promise<string>;
    readonly signal: AbortSignal;
  },
  dependencies: {
    readonly observeProcess?: typeof observeProviderDaemonProcess;
    readonly fetchHealth?: typeof defaultFetchHealth;
  } = {},
): Promise<void> {
  try {
    await fs.lstat(input.drainingDir, { bigint: true });
  } catch (error) {
    if (hasEnoentCode(error)) {
      return;
    }
    throw new ProviderDaemonDrainError();
  }

  try {
    input.signal.throwIfAborted();
    await verifyPrivateDirectory(input.drainingDir);
    const jsonEntries = (await fs.readdir(input.drainingDir))
      .filter((name) => name.endsWith(".json"))
      .toSorted();
    if (jsonEntries.length > MAX_DRAINING_SCAN_ENTRIES) {
      throw new ProviderDaemonDrainError();
    }

    const observe = dependencies.observeProcess ?? observeProviderDaemonProcess;
    const fetchHealth = dependencies.fetchHealth ?? defaultFetchHealth;
    for (const fileName of jsonEntries) {
      input.signal.throwIfAborted();
      const match = DRAINING_FILE_PATTERN.exec(fileName);
      if (match === null) {
        throw new ProviderDaemonDrainError();
      }
      const daemonId = match[1]!;
      const markerPath = path.join(input.drainingDir, fileName);
      const credentialPath = path.join(input.drainingDir, `${daemonId}.token.bin`);
      const rawMarker = await readPrivateFile(markerPath, 65_536);
      const marker = Option.getOrUndefined(decodeMarkerOption(rawMarker.bytes.toString("utf8")));
      if (
        marker === undefined ||
        !validateDrainingMarker({
          marker,
          expectedDaemonId: daemonId,
          expectedCredentialPath: credentialPath,
          ipcDir: input.ipcDir,
          expectedDataProfile: input.expectedDataProfile,
          expectedDataProfileId: input.expectedDataProfileId,
        })
      ) {
        throw new ProviderDaemonDrainError();
      }

      const processState = observe(marker.pid);
      if (processState === "exited") {
        continue;
      }
      if (processState === "unknown") {
        throw new ProviderDaemonDrainError();
      }

      const rootEndpoint = await resolveRootEndpoint({
        daemonId,
        marker,
        credentialPath,
        decryptCredential: input.decryptCredential,
      });
      const health = await fetchHealth(rootEndpoint, input.signal);
      if (
        health.dataProfile !== input.expectedDataProfile ||
        health.dataProfileId !== input.expectedDataProfileId ||
        health.upstreamSupervisor !== undefined ||
        health.supervisorProcess !== undefined ||
        providerDaemonRetirementRequest(marker, health) === undefined
      ) {
        throw new ProviderDaemonDrainError();
      }
    }
  } catch {
    throw new ProviderDaemonDrainError();
  }
}

/**
 * Cooperatively retire every live draining daemon on explicit Quit or In-App
 * Update, deleting draining marker/credential pairs only after ESRCH confirms exit.
 */
export async function retireDrainingProviderDaemons(
  input: {
    readonly drainingDir: string;
    readonly ipcDir: string;
    readonly expectedDataProfile: "production" | "debug";
    readonly expectedDataProfileId: string;
    readonly decryptCredential: (bytes: Uint8Array) => Promise<string>;
    readonly signal: AbortSignal;
  },
  dependencies: {
    readonly observeProcess?: typeof observeProviderDaemonProcess;
    readonly fetchHealth?: typeof defaultFetchHealth;
    readonly requestJson?: typeof requestProviderDaemonJson;
  } = {},
): Promise<void> {
  try {
    await fs.lstat(input.drainingDir, { bigint: true });
  } catch (error) {
    if (hasEnoentCode(error)) {
      return;
    }
    throw new ProviderDaemonDrainError();
  }

  try {
    input.signal.throwIfAborted();
    await verifyPrivateDirectory(input.drainingDir);
    const jsonEntries = (await fs.readdir(input.drainingDir))
      .filter((name) => name.endsWith(".json"))
      .toSorted();
    if (jsonEntries.length > MAX_DRAINING_SCAN_ENTRIES) {
      throw new ProviderDaemonDrainError();
    }

    const observe = dependencies.observeProcess ?? observeProviderDaemonProcess;
    const fetchHealth = dependencies.fetchHealth ?? defaultFetchHealth;
    for (const fileName of jsonEntries) {
      input.signal.throwIfAborted();
      const match = DRAINING_FILE_PATTERN.exec(fileName);
      if (match === null) {
        throw new ProviderDaemonDrainError();
      }
      const daemonId = match[1]!;
      const markerPath = path.join(input.drainingDir, fileName);
      const credentialPath = path.join(input.drainingDir, `${daemonId}.token.bin`);
      const rawMarker = await readPrivateFile(markerPath, 65_536);
      const marker = Option.getOrUndefined(decodeMarkerOption(rawMarker.bytes.toString("utf8")));
      if (
        marker === undefined ||
        !validateDrainingMarker({
          marker,
          expectedDaemonId: daemonId,
          expectedCredentialPath: credentialPath,
          ipcDir: input.ipcDir,
          expectedDataProfile: input.expectedDataProfile,
          expectedDataProfileId: input.expectedDataProfileId,
        })
      ) {
        throw new ProviderDaemonDrainError();
      }

      const initialProcessState = observe(marker.pid);
      if (initialProcessState === "exited") {
        await safeRemovePrivateFile(markerPath);
        await safeRemovePrivateFile(credentialPath);
        continue;
      }
      if (initialProcessState === "unknown") {
        throw new ProviderDaemonDrainError();
      }

      const rootEndpoint = await resolveRootEndpoint({
        daemonId,
        marker,
        credentialPath,
        decryptCredential: input.decryptCredential,
      });
      let health: ProviderDaemonHealthValue;
      try {
        health = await fetchHealth(rootEndpoint, input.signal);
      } catch {
        if (observe(marker.pid) === "exited") {
          await safeRemovePrivateFile(markerPath);
          await safeRemovePrivateFile(credentialPath);
          continue;
        }
        throw new ProviderDaemonDrainError();
      }

      const request = providerDaemonRetirementRequest(marker, health);
      if (
        request === undefined ||
        health.dataProfile !== input.expectedDataProfile ||
        health.dataProfileId !== input.expectedDataProfileId ||
        marker.socketPath === undefined
      ) {
        throw new ProviderDaemonDrainError();
      }
      const evidence = await captureProviderDaemonStartupRetirementEvidence({
        endpoint: rootEndpoint,
        marker,
        markerPath,
        credentialPath,
        socketPath: marker.socketPath,
        signal: input.signal,
        decryptCredential: input.decryptCredential,
      });
      const retired = await retireProviderDaemonForStartup(
        {
          endpoint: rootEndpoint,
          marker,
          request,
          evidence,
          markerPath,
          credentialPath,
          socketPath: marker.socketPath,
          signal: input.signal,
          decryptCredential: input.decryptCredential,
        },
        dependencies,
      );
      try {
        await retired.verifyBeforeSpawn();
      } finally {
        await retired.close();
      }
      await safeRemovePrivateFile(markerPath);
      await safeRemovePrivateFile(credentialPath);
    }
  } catch {
    throw new ProviderDaemonDrainError();
  }
}
