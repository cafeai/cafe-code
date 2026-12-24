// Private profile-scoped MCP config and encrypted vault filesystem boundary.
// Native descriptors retain no-follow, single-link, bigint identity and bounded reads.
// @effect-diagnostics nodeBuiltinImport:off
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  GLOBAL_MCP_MAX_SERVERS,
  GlobalMcpEnvEntry,
  GlobalMcpError,
  GlobalMcpHeaderEntry,
  GlobalMcpProviderKind,
  GlobalMcpRemoteAuthMode,
  GlobalMcpRemoteUrl,
  GlobalMcpServerId,
  GlobalMcpServerName,
  type GlobalMcpOAuthStatus,
  type GlobalMcpSaveInput,
  type GlobalMcpServerSummary,
  GlobalMcpArgs,
  GlobalMcpCommand,
} from "@cafecode/contracts";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const MAX_CONFIG_BYTES = 1_048_576;
const MAX_VAULT_FILE_BYTES = 524_288;
const OAUTH_LOCK_STALE_MS = 30_000;
const OAUTH_LOCK_TIMEOUT_MS = 15_000;

const PersistedBaseFields = {
  id: GlobalMcpServerId,
  name: GlobalMcpServerName,
  enabled: Schema.Boolean,
  disabledProviders: Schema.Array(GlobalMcpProviderKind),
  createdAt: Schema.String,
  updatedAt: Schema.String,
};

const PersistedStdioRecord = Schema.Struct({
  ...PersistedBaseFields,
  transport: Schema.Literal("stdio"),
  command: GlobalMcpCommand,
  args: GlobalMcpArgs,
  env: Schema.Array(GlobalMcpEnvEntry),
});

const PersistedHttpRecord = Schema.Struct({
  ...PersistedBaseFields,
  transport: Schema.Literal("http"),
  url: GlobalMcpRemoteUrl,
  authMode: GlobalMcpRemoteAuthMode,
  headers: Schema.Array(GlobalMcpHeaderEntry),
  oauthClientId: Schema.optional(Schema.String),
  oauthScope: Schema.optional(Schema.String),
});

const PersistedServerRecord = Schema.Union([PersistedStdioRecord, PersistedHttpRecord]);
type PersistedServerRecord = typeof PersistedServerRecord.Type;

const PersistedConfigDocument = Schema.Struct({
  version: Schema.Literal(1),
  servers: Schema.Array(PersistedServerRecord).check(Schema.isMaxLength(GLOBAL_MCP_MAX_SERVERS)),
});

const decodePersistedConfig = Schema.decodeUnknownSync(PersistedConfigDocument);
const isGlobalMcpError = Schema.is(GlobalMcpError);

function nowMillis(): number {
  return DateTime.toEpochMillis(DateTime.nowUnsafe());
}

function nowIso(): string {
  return DateTime.formatIso(DateTime.nowUnsafe());
}

export interface StoredOAuthState {
  readonly clientInformation?: OAuthClientInformationMixed | undefined;
  readonly redirectUrl?: string | undefined;
  readonly tokens?: OAuthTokens | undefined;
  readonly expiresAt?: string | undefined;
  readonly discoveryState?: OAuthDiscoveryState | undefined;
  readonly lastError?: string | undefined;
  readonly updatedAt: string;
}

export interface StoredServerSecrets {
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly oauthClientSecret?: string | undefined;
  readonly oauth?: StoredOAuthState | undefined;
}

export interface ResolvedGlobalMcpStdioServer {
  readonly id: GlobalMcpServerId;
  readonly name: GlobalMcpServerName;
  readonly enabled: boolean;
  readonly disabledProviders: ReadonlyArray<GlobalMcpProviderKind>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly transport: "stdio";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly hasSensitiveEnv: boolean;
}

export interface ResolvedGlobalMcpHttpServer {
  readonly id: GlobalMcpServerId;
  readonly name: GlobalMcpServerName;
  readonly enabled: boolean;
  readonly disabledProviders: ReadonlyArray<GlobalMcpProviderKind>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly transport: "http";
  readonly url: string;
  readonly authMode: GlobalMcpRemoteAuthMode;
  readonly headers: Readonly<Record<string, string>>;
  readonly hasSensitiveHeaders: boolean;
  readonly oauthClientId?: string | undefined;
  readonly oauthClientSecret?: string | undefined;
  readonly oauthScope?: string | undefined;
  readonly oauth?: StoredOAuthState | undefined;
}

export type ResolvedGlobalMcpServer = ResolvedGlobalMcpStdioServer | ResolvedGlobalMcpHttpServer;

const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const hasCode = (error: unknown, code: string) =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

const privateIdentity = (info: BigIntStats, directory: boolean): boolean =>
  (directory ? info.isDirectory() : info.isFile() && info.nlink === 1n) &&
  !info.isSymbolicLink() &&
  (process.platform === "win32" ||
    (info.uid === BigInt(process.getuid!()) && (info.mode & 0o077n) === 0n));

function storageError(message = "Global MCP storage is unavailable."): GlobalMcpError {
  return new GlobalMcpError({ code: "storage_unavailable", message });
}

function invalidInput(message: string): GlobalMcpError {
  return new GlobalMcpError({ code: "invalid_input", message });
}

function sanitizeErrorText(text: string | undefined): string | null {
  if (!text) return null;
  const cleaned = text.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

export function deriveOAuthStatus(input: {
  readonly authMode: GlobalMcpRemoteAuthMode;
  readonly oauth?: StoredOAuthState | undefined;
  readonly pending?: boolean;
  readonly nowMs?: number;
}): {
  readonly oauthStatus: GlobalMcpOAuthStatus;
  readonly oauthExpiresAt: string | null;
  readonly oauthHasRefreshToken: boolean;
  readonly oauthLastError: string | null;
} {
  if (input.authMode !== "oauth") {
    return {
      oauthStatus: "not_required",
      oauthExpiresAt: null,
      oauthHasRefreshToken: false,
      oauthLastError: null,
    };
  }
  const oauth = input.oauth;
  const hasAccessToken =
    typeof oauth?.tokens?.access_token === "string" && oauth.tokens.access_token.length > 0;
  const hasRefreshToken =
    typeof oauth?.tokens?.refresh_token === "string" && oauth.tokens.refresh_token.length > 0;
  const expiresAt = oauth?.expiresAt ?? null;
  const lastError = sanitizeErrorText(oauth?.lastError);
  if (input.pending) {
    return {
      oauthStatus: "pending",
      oauthExpiresAt: expiresAt,
      oauthHasRefreshToken: hasRefreshToken,
      oauthLastError: lastError,
    };
  }
  if (!hasAccessToken) {
    return {
      oauthStatus: lastError ? "error" : "signed_out",
      oauthExpiresAt: null,
      oauthHasRefreshToken: hasRefreshToken,
      oauthLastError: lastError,
    };
  }
  if (expiresAt !== null) {
    const expiresMs = Date.parse(expiresAt);
    if (
      Number.isFinite(expiresMs) &&
      expiresMs <= (input.nowMs ?? nowMillis()) &&
      !hasRefreshToken
    ) {
      return {
        oauthStatus: "expired",
        oauthExpiresAt: expiresAt,
        oauthHasRefreshToken: false,
        oauthLastError: lastError,
      };
    }
  }
  return {
    oauthStatus: "connected",
    oauthExpiresAt: expiresAt,
    oauthHasRefreshToken: hasRefreshToken,
    oauthLastError: lastError,
  };
}

const configWriteQueues = new Map<string, Promise<unknown>>();
const pendingVaultKeys = new Map<string, Promise<Buffer>>();

function withSerializedWrite<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
  const previous = configWriteQueues.get(queueKey) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  configWriteQueues.set(queueKey, next);
  void next
    .finally(() => {
      if (configWriteQueues.get(queueKey) === next) {
        configWriteQueues.delete(queueKey);
      }
    })
    .catch(() => undefined);
  return next;
}

export class GlobalMcpStore {
  readonly configPath: string;
  readonly vaultRoot: string;

  constructor(input: { readonly stateDir: string; readonly secretsDir: string }) {
    this.configPath = path.resolve(input.stateDir, "global-mcp.json");
    this.vaultRoot = path.resolve(input.secretsDir, "global-mcp");
  }

  private vaultFilename(serverId: string): string {
    const digest = createHash("sha256").update(serverId).digest("hex");
    return path.join(this.vaultRoot, `${digest}.bin`);
  }

  private oauthLockFilename(serverId: string): string {
    const digest = createHash("sha256").update(serverId).digest("hex");
    return path.join(this.vaultRoot, `${digest}.oauth.lock`);
  }

  private async dirIdentity(dirPath: string, create = false): Promise<BigIntStats | undefined> {
    try {
      if (create) await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
      const info = await fs.lstat(dirPath, { bigint: true });
      if (!privateIdentity(info, true)) throw storageError();
      return info;
    } catch (error) {
      if (!create && hasCode(error, "ENOENT")) return undefined;
      if (isGlobalMcpError(error)) throw error;
      throw storageError();
    }
  }

  private async assertDir(dirPath: string, identity: BigIntStats): Promise<void> {
    const current = await this.dirIdentity(dirPath);
    if (!current || !sameFile(current, identity)) throw storageError();
  }

  private async readPrivateFile(
    filePath: string,
    parentDir: string,
    parentIdentity: BigIntStats,
    limit: number,
  ): Promise<Buffer | undefined> {
    await this.assertDir(parentDir, parentIdentity);
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(
        filePath,
        constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
      );
      const before = await handle.stat({ bigint: true });
      if (!privateIdentity(before, false) || before.size > BigInt(limit)) {
        throw storageError();
      }
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let size = 0;
      while (size < buffer.length) {
        const read = await handle.read(buffer, size, buffer.length - size, size);
        if (!read.bytesRead) break;
        size += read.bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      const current = await fs.lstat(filePath, { bigint: true });
      await this.assertDir(parentDir, parentIdentity);
      if (
        BigInt(size) !== before.size ||
        !sameFile(before, after) ||
        !sameFile(after, current) ||
        !privateIdentity(current, false) ||
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs
      ) {
        throw storageError();
      }
      return buffer.subarray(0, size);
    } catch (error) {
      if (!handle && hasCode(error, "ENOENT")) return undefined;
      if (isGlobalMcpError(error)) throw error;
      throw storageError();
    } finally {
      await handle?.close();
    }
  }

  private async writePrivateFile(
    filePath: string,
    parentDir: string,
    parentIdentity: BigIntStats,
    bytes: Buffer | string,
  ): Promise<void> {
    await this.assertDir(parentDir, parentIdentity);
    const tempPath = path.join(parentDir, `.global-mcp-${randomUUID()}.tmp`);
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      const info = await handle.stat({ bigint: true });
      if (!privateIdentity(info, false)) throw storageError();
      await this.assertDir(parentDir, parentIdentity);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await this.assertDir(parentDir, parentIdentity);
      await fs.rename(tempPath, filePath);
      await this.assertDir(parentDir, parentIdentity);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.unlink(tempPath).catch(() => undefined);
      if (isGlobalMcpError(error)) throw error;
      throw storageError();
    }
  }

  private async getOrCreateVaultKey(
    root: BigIntStats,
    create: boolean,
  ): Promise<Buffer | undefined> {
    const existingPending = pendingVaultKeys.get(this.vaultRoot);
    if (existingPending) {
      const key = await existingPending;
      await this.assertDir(this.vaultRoot, root);
      return key;
    }
    const load = (async () => {
      const keyPath = path.join(this.vaultRoot, "key.bin");
      let key = await this.readPrivateFile(keyPath, this.vaultRoot, root, 32);
      if (!key && create) {
        const candidate = randomBytes(32);
        await this.assertDir(this.vaultRoot, root);
        try {
          const handle = await fs.open(
            keyPath,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
            0o600,
          );
          try {
            const info = await handle.stat({ bigint: true });
            if (!privateIdentity(info, false)) throw storageError();
            await this.assertDir(this.vaultRoot, root);
            await handle.writeFile(candidate);
            await handle.sync();
          } finally {
            await handle.close();
          }
          key = candidate;
        } catch (error) {
          if (!hasCode(error, "EEXIST")) throw storageError();
          key = await this.readPrivateFile(keyPath, this.vaultRoot, root, 32);
        }
      }
      if (key && key.length !== 32) throw storageError();
      return key;
    })();
    if (create) {
      const nonNullLoad = load.then((k) => {
        if (!k) throw storageError();
        return k;
      });
      pendingVaultKeys.set(this.vaultRoot, nonNullLoad);
      void nonNullLoad
        .finally(() => {
          if (pendingVaultKeys.get(this.vaultRoot) === nonNullLoad) {
            pendingVaultKeys.delete(this.vaultRoot);
          }
        })
        .catch(() => undefined);
      return nonNullLoad;
    }
    return load;
  }

  private async readServerSecrets(serverId: string): Promise<StoredServerSecrets> {
    const root = await this.dirIdentity(this.vaultRoot, false);
    if (!root) return {};
    const key = await this.getOrCreateVaultKey(root, false);
    if (!key) return {};
    const raw = await this.readPrivateFile(
      this.vaultFilename(serverId),
      this.vaultRoot,
      root,
      MAX_VAULT_FILE_BYTES,
    );
    if (!raw) return {};
    if (raw.length < 29) throw storageError();
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(Buffer.from(`cafe-global-mcp-v1:${serverId}`, "utf8"));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
        "utf8",
      );
      const parsed: unknown = JSON.parse(plaintext);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw storageError();
      }
      return parsed as StoredServerSecrets;
    } catch (error) {
      if (isGlobalMcpError(error)) throw error;
      throw storageError();
    }
  }

  private async writeServerSecrets(serverId: string, secrets: StoredServerSecrets): Promise<void> {
    const hasEnv = secrets.env !== undefined && Object.keys(secrets.env).length > 0;
    const hasHeaders = secrets.headers !== undefined && Object.keys(secrets.headers).length > 0;
    const hasOAuthClientSecret =
      typeof secrets.oauthClientSecret === "string" && secrets.oauthClientSecret.length > 0;
    const hasOAuth = secrets.oauth !== undefined;
    if (!hasEnv && !hasHeaders && !hasOAuthClientSecret && !hasOAuth) {
      await this.deleteServerSecrets(serverId);
      return;
    }
    const root = await this.dirIdentity(this.vaultRoot, true);
    if (!root) throw storageError();
    const key = await this.getOrCreateVaultKey(root, true);
    if (!key) throw storageError();
    const payload = Buffer.from(JSON.stringify(secrets), "utf8");
    if (payload.length + 28 > MAX_VAULT_FILE_BYTES) {
      throw invalidInput("Global MCP server secret material exceeds the allowed size limit.");
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`cafe-global-mcp-v1:${serverId}`, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    const tag = cipher.getAuthTag();
    const encoded = Buffer.concat([iv, tag, ciphertext]);
    await this.writePrivateFile(this.vaultFilename(serverId), this.vaultRoot, root, encoded);
  }

  private async deleteServerSecrets(serverId: string): Promise<void> {
    const root = await this.dirIdentity(this.vaultRoot, false);
    if (!root) return;
    const filePath = this.vaultFilename(serverId);
    try {
      const info = await fs.lstat(filePath, { bigint: true });
      if (!privateIdentity(info, false)) throw storageError();
      await this.assertDir(this.vaultRoot, root);
      await fs.unlink(filePath);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return;
      if (isGlobalMcpError(error)) throw error;
      throw storageError();
    }
  }

  private async readConfigRecords(): Promise<ReadonlyArray<PersistedServerRecord>> {
    const configDir = path.dirname(this.configPath);
    try {
      const dirInfo = await fs.lstat(configDir, { bigint: true });
      if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) throw storageError();
      const raw = await fs.open(
        this.configPath,
        constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
      );
      let text: string;
      try {
        const before = await raw.stat({ bigint: true });
        if (!privateIdentity(before, false) || before.size > BigInt(MAX_CONFIG_BYTES)) {
          throw storageError();
        }
        const buffer = Buffer.alloc(Number(before.size) + 1);
        let size = 0;
        while (size < buffer.length) {
          const read = await raw.read(buffer, size, buffer.length - size, size);
          if (!read.bytesRead) break;
          size += read.bytesRead;
        }
        const after = await raw.stat({ bigint: true });
        if (
          BigInt(size) !== before.size ||
          !sameFile(before, after) ||
          after.size !== before.size
        ) {
          throw storageError();
        }
        text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
      } finally {
        await raw.close();
      }
      const parsed: unknown = JSON.parse(text);
      return decodePersistedConfig(parsed).servers;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      if (isGlobalMcpError(error)) throw error;
      throw storageError("Global MCP configuration could not be read safely.");
    }
  }

  private async writeConfigRecords(records: ReadonlyArray<PersistedServerRecord>): Promise<void> {
    const configDir = path.dirname(this.configPath);
    await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
    const dirInfo = await fs.lstat(configDir, { bigint: true });
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) throw storageError();
    const encoded = `${JSON.stringify({ version: 1, servers: records }, null, 2)}\n`;
    if (Buffer.byteLength(encoded, "utf8") > MAX_CONFIG_BYTES) {
      throw invalidInput("Global MCP configuration exceeds the maximum size limit.");
    }
    const tempPath = path.join(configDir, `.global-mcp-${randomUUID()}.tmp`);
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      const info = await handle.stat({ bigint: true });
      if (!privateIdentity(info, false)) throw storageError();
      await handle.writeFile(encoded, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(tempPath, this.configPath);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.unlink(tempPath).catch(() => undefined);
      if (isGlobalMcpError(error)) throw error;
      throw storageError("Global MCP configuration could not be saved safely.");
    }
  }

  private toSummary(
    record: PersistedServerRecord,
    secrets: StoredServerSecrets,
    pendingIds?: ReadonlySet<string>,
  ): GlobalMcpServerSummary {
    if (record.transport === "stdio") {
      return {
        id: record.id,
        name: record.name,
        enabled: record.enabled,
        disabledProviders: [...record.disabledProviders],
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        transport: "stdio",
        command: record.command,
        args: [...record.args],
        env: record.env.map((entry) =>
          entry.sensitive
            ? { name: entry.name, value: "", sensitive: true, valueRedacted: true }
            : { name: entry.name, value: entry.value, sensitive: false },
        ),
      };
    }
    const oauthState = deriveOAuthStatus({
      authMode: record.authMode,
      oauth: secrets.oauth,
      pending: pendingIds?.has(record.id) ?? false,
    });
    return {
      id: record.id,
      name: record.name,
      enabled: record.enabled,
      disabledProviders: [...record.disabledProviders],
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      transport: "http",
      url: record.url,
      authMode: record.authMode,
      headers: record.headers.map((entry) =>
        entry.sensitive
          ? { name: entry.name, value: "", sensitive: true, valueRedacted: true }
          : { name: entry.name, value: entry.value, sensitive: false },
      ),
      ...(record.oauthClientId ? { oauthClientId: record.oauthClientId } : {}),
      ...(secrets.oauthClientSecret ? { oauthClientSecretConfigured: true } : {}),
      ...(record.oauthScope ? { oauthScope: record.oauthScope } : {}),
      ...oauthState,
    };
  }

  private toResolved(
    record: PersistedServerRecord,
    secrets: StoredServerSecrets,
  ): ResolvedGlobalMcpServer {
    if (record.transport === "stdio") {
      const env: Record<string, string> = {};
      let hasSensitiveEnv = false;
      for (const entry of record.env) {
        if (entry.sensitive) {
          hasSensitiveEnv = true;
          const secretValue = secrets.env?.[entry.name];
          if (secretValue !== undefined) env[entry.name] = secretValue;
        } else {
          env[entry.name] = entry.value;
        }
      }
      return {
        id: record.id,
        name: record.name,
        enabled: record.enabled,
        disabledProviders: [...record.disabledProviders],
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        transport: "stdio",
        command: record.command,
        args: [...record.args],
        env,
        hasSensitiveEnv,
      };
    }
    const headers: Record<string, string> = {};
    let hasSensitiveHeaders = false;
    for (const entry of record.headers) {
      if (entry.sensitive) {
        hasSensitiveHeaders = true;
        const secretValue = secrets.headers?.[entry.name];
        if (secretValue !== undefined) headers[entry.name] = secretValue;
      } else {
        headers[entry.name] = entry.value;
      }
    }
    return {
      id: record.id,
      name: record.name,
      enabled: record.enabled,
      disabledProviders: [...record.disabledProviders],
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      transport: "http",
      url: record.url,
      authMode: record.authMode,
      headers,
      hasSensitiveHeaders,
      ...(record.oauthClientId ? { oauthClientId: record.oauthClientId } : {}),
      ...(secrets.oauthClientSecret ? { oauthClientSecret: secrets.oauthClientSecret } : {}),
      ...(record.oauthScope ? { oauthScope: record.oauthScope } : {}),
      ...(secrets.oauth ? { oauth: secrets.oauth } : {}),
    };
  }

  async listSummaries(
    pendingIds?: ReadonlySet<string>,
  ): Promise<ReadonlyArray<GlobalMcpServerSummary>> {
    const records = await this.readConfigRecords();
    const summaries: GlobalMcpServerSummary[] = [];
    for (const record of records) {
      const secrets = await this.readServerSecrets(record.id);
      summaries.push(this.toSummary(record, secrets, pendingIds));
    }
    return summaries;
  }

  async getSummary(
    id: GlobalMcpServerId,
    pendingIds?: ReadonlySet<string>,
  ): Promise<GlobalMcpServerSummary | undefined> {
    const records = await this.readConfigRecords();
    const found = records.find((entry) => entry.id === id);
    if (!found) return undefined;
    const secrets = await this.readServerSecrets(found.id);
    return this.toSummary(found, secrets, pendingIds);
  }

  async getResolved(id: GlobalMcpServerId): Promise<ResolvedGlobalMcpServer | undefined> {
    const records = await this.readConfigRecords();
    const found = records.find((entry) => entry.id === id);
    if (!found) return undefined;
    const secrets = await this.readServerSecrets(found.id);
    return this.toResolved(found, secrets);
  }

  async listEnabledForProvider(
    provider: GlobalMcpProviderKind,
  ): Promise<ReadonlyArray<ResolvedGlobalMcpServer>> {
    const records = await this.readConfigRecords();
    const enabled: ResolvedGlobalMcpServer[] = [];
    for (const record of records) {
      if (!record.enabled) continue;
      if (record.disabledProviders.includes(provider)) continue;
      const secrets = await this.readServerSecrets(record.id);
      enabled.push(this.toResolved(record, secrets));
    }
    return enabled;
  }

  async save(
    input: GlobalMcpSaveInput,
    pendingIds?: ReadonlySet<string>,
  ): Promise<GlobalMcpServerSummary> {
    return withSerializedWrite(this.configPath, async () => {
      const records = [...(await this.readConfigRecords())];
      const existingIndex = input.id ? records.findIndex((entry) => entry.id === input.id) : -1;
      if (input.id && existingIndex < 0) {
        throw new GlobalMcpError({
          code: "not_found",
          message: "The selected MCP server no longer exists.",
        });
      }
      if (existingIndex < 0 && records.length >= GLOBAL_MCP_MAX_SERVERS) {
        throw new GlobalMcpError({
          code: "limit_exceeded",
          message: `At most ${GLOBAL_MCP_MAX_SERVERS} global MCP servers can be configured.`,
        });
      }
      const existing = existingIndex >= 0 ? records[existingIndex] : undefined;
      const normalizedName = input.name.toLowerCase();
      if (
        records.some(
          (entry) => entry.id !== existing?.id && entry.name.toLowerCase() === normalizedName,
        )
      ) {
        throw new GlobalMcpError({
          code: "conflict",
          message: `An MCP server named "${input.name}" already exists.`,
        });
      }

      const now = nowIso();
      const id = existing ? existing.id : GlobalMcpServerId.make(randomUUID());
      const existingSecrets = existing ? await this.readServerSecrets(existing.id) : {};
      const disabledProviders = [...new Set(input.disabledProviders ?? [])];

      let nextRecord: PersistedServerRecord;
      let nextSecrets: StoredServerSecrets;

      if (input.transport === "stdio") {
        const nextEnvSecrets: Record<string, string> = {};
        const persistedEnv: Array<GlobalMcpEnvEntry> = [];
        for (const entry of input.env) {
          if (entry.sensitive) {
            if (entry.value.length > 0) {
              nextEnvSecrets[entry.name] = entry.value;
            } else if (entry.valueRedacted && existingSecrets.env?.[entry.name] !== undefined) {
              nextEnvSecrets[entry.name] = existingSecrets.env[entry.name]!;
            } else {
              throw invalidInput(
                `Sensitive environment variable "${entry.name}" requires a nonempty value.`,
              );
            }
            persistedEnv.push({
              name: entry.name,
              value: "",
              sensitive: true,
              valueRedacted: true,
            });
          } else {
            persistedEnv.push({
              name: entry.name,
              value: entry.value,
              sensitive: false,
            });
          }
        }
        nextRecord = {
          id,
          name: input.name,
          enabled: input.enabled,
          disabledProviders,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          transport: "stdio",
          command: input.command,
          args: [...input.args],
          env: persistedEnv,
        };
        nextSecrets = Object.keys(nextEnvSecrets).length > 0 ? { env: nextEnvSecrets } : {};
      } else {
        const nextHeaderSecrets: Record<string, string> = {};
        const persistedHeaders: Array<GlobalMcpHeaderEntry> = [];
        for (const entry of input.headers) {
          if (entry.sensitive) {
            if (entry.value.length > 0) {
              nextHeaderSecrets[entry.name] = entry.value;
            } else if (entry.valueRedacted && existingSecrets.headers?.[entry.name] !== undefined) {
              nextHeaderSecrets[entry.name] = existingSecrets.headers[entry.name]!;
            } else {
              throw invalidInput(`Sensitive header "${entry.name}" requires a nonempty value.`);
            }
            persistedHeaders.push({
              name: entry.name,
              value: "",
              sensitive: true,
              valueRedacted: true,
            });
          } else {
            persistedHeaders.push({
              name: entry.name,
              value: entry.value,
              sensitive: false,
            });
          }
        }
        const nextOAuthClientId = input.oauthClientId ?? undefined;
        const nextOAuthScope = input.oauthScope ?? undefined;
        // Tri-state client secret: omitted preserves the vaulted secret (while
        // authMode stays oauth and a client ID remains configured); null clears;
        // nonempty string replaces it inside the encrypted vault.
        const nextOAuthClientSecret =
          input.authMode !== "oauth" || !nextOAuthClientId
            ? undefined
            : input.oauthClientSecret === undefined
              ? existingSecrets.oauthClientSecret
              : (input.oauthClientSecret ?? undefined);
        // Changing the remote destination, client credentials, scope, or auth mode
        // invalidates any stored OAuth grant so tokens can never be replayed.
        const preserveOAuth =
          existing?.transport === "http" &&
          existing.url === input.url &&
          existing.authMode === "oauth" &&
          input.authMode === "oauth" &&
          existing.oauthClientId === nextOAuthClientId &&
          existingSecrets.oauthClientSecret === nextOAuthClientSecret &&
          existing.oauthScope === nextOAuthScope;
        nextRecord = {
          id,
          name: input.name,
          enabled: input.enabled,
          disabledProviders,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          transport: "http",
          url: input.url,
          authMode: input.authMode,
          headers: persistedHeaders,
          ...(nextOAuthClientId ? { oauthClientId: nextOAuthClientId } : {}),
          ...(nextOAuthScope ? { oauthScope: nextOAuthScope } : {}),
        };
        nextSecrets = {
          ...(Object.keys(nextHeaderSecrets).length > 0 ? { headers: nextHeaderSecrets } : {}),
          ...(nextOAuthClientSecret ? { oauthClientSecret: nextOAuthClientSecret } : {}),
          ...(preserveOAuth && existingSecrets.oauth ? { oauth: existingSecrets.oauth } : {}),
        };
      }

      if (existingIndex >= 0) {
        records[existingIndex] = nextRecord;
      } else {
        records.push(nextRecord);
      }

      if (
        existing?.transport === "http" &&
        nextRecord.transport === "http" &&
        existing.url === nextRecord.url &&
        existing.authMode === "oauth" &&
        nextRecord.authMode === "oauth" &&
        existing.oauthClientId === nextRecord.oauthClientId &&
        existingSecrets.oauthClientSecret === nextSecrets.oauthClientSecret &&
        existing.oauthScope === nextRecord.oauthScope
      ) {
        // Coordinate with any concurrent OAuth token refresh in the provider daemon
        // so editing headers or disabledProviders never overwrites a rotated token.
        let latestOAuth: StoredOAuthState | undefined;
        await this.withOAuthLock(id, async () => {
          const latestSecrets = await this.readServerSecrets(id);
          latestOAuth = latestSecrets.oauth;
          await this.writeServerSecrets(id, {
            ...(nextSecrets.headers ? { headers: nextSecrets.headers } : {}),
            ...(nextSecrets.oauthClientSecret
              ? { oauthClientSecret: nextSecrets.oauthClientSecret }
              : {}),
            ...(latestOAuth ? { oauth: latestOAuth } : {}),
          });
        });
        await this.writeConfigRecords(records);
        return this.toSummary(
          nextRecord,
          {
            ...(nextSecrets.headers ? { headers: nextSecrets.headers } : {}),
            ...(nextSecrets.oauthClientSecret
              ? { oauthClientSecret: nextSecrets.oauthClientSecret }
              : {}),
            ...(latestOAuth ? { oauth: latestOAuth } : {}),
          },
          pendingIds,
        );
      }

      await this.writeServerSecrets(id, nextSecrets);
      await this.writeConfigRecords(records);
      return this.toSummary(nextRecord, nextSecrets, pendingIds);
    });
  }

  async setEnabled(
    id: GlobalMcpServerId,
    enabled: boolean,
    pendingIds?: ReadonlySet<string>,
  ): Promise<GlobalMcpServerSummary> {
    return withSerializedWrite(this.configPath, async () => {
      const records = [...(await this.readConfigRecords())];
      const index = records.findIndex((entry) => entry.id === id);
      if (index < 0) {
        throw new GlobalMcpError({
          code: "not_found",
          message: "The selected MCP server no longer exists.",
        });
      }
      const updated: PersistedServerRecord = {
        ...records[index]!,
        enabled,
        updatedAt: nowIso(),
      };
      records[index] = updated;
      await this.writeConfigRecords(records);
      const secrets = await this.readServerSecrets(id);
      return this.toSummary(updated, secrets, pendingIds);
    });
  }

  async delete(id: GlobalMcpServerId): Promise<boolean> {
    return withSerializedWrite(this.configPath, async () => {
      const records = [...(await this.readConfigRecords())];
      const next = records.filter((entry) => entry.id !== id);
      if (next.length === records.length) return false;
      await this.writeConfigRecords(next);
      await this.deleteServerSecrets(id);
      return true;
    });
  }

  /**
   * Cross-process exclusive OAuth lock for one server. Prevents the main
   * backend and detached provider daemon from concurrently consuming a
   * rotating refresh_token and invalidating the grant.
   */
  async withOAuthLock<T>(
    id: GlobalMcpServerId,
    fn: (context: {
      readonly server: ResolvedGlobalMcpHttpServer;
      readonly updateOAuth: (next: StoredOAuthState | undefined) => Promise<void>;
    }) => Promise<T>,
  ): Promise<T> {
    const root = await this.dirIdentity(this.vaultRoot, true);
    if (!root) throw storageError();
    const lockPath = this.oauthLockFilename(id);
    const deadline = nowMillis() + OAUTH_LOCK_TIMEOUT_MS;
    let lockIdentity: BigIntStats | undefined;

    while (!lockIdentity) {
      await this.assertDir(this.vaultRoot, root);
      try {
        const handle = await fs.open(
          lockPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
          0o600,
        );
        try {
          lockIdentity = await handle.stat({ bigint: true });
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, createdAt: nowMillis() }),
            "utf8",
          );
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw storageError();
        try {
          const existing = await fs.lstat(lockPath, { bigint: true });
          if (
            existing.isFile() &&
            !existing.isSymbolicLink() &&
            nowMillis() - Number(existing.mtimeMs) > OAUTH_LOCK_STALE_MS
          ) {
            const recheck = await fs.lstat(lockPath, { bigint: true });
            if (sameFile(existing, recheck)) {
              await fs.unlink(lockPath).catch(() => undefined);
              continue;
            }
          }
        } catch {
          // Lock vanished concurrently; retry immediately.
          continue;
        }
        if (nowMillis() >= deadline) {
          throw new GlobalMcpError({
            code: "oauth_failed",
            message: "Timed out waiting for another OAuth operation on this server.",
          });
        }
        // Native timer boundary: bounded backoff while waiting for a cross-process OAuth lock.
        // @effect-diagnostics-next-line globalTimers:off
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }

    try {
      const resolved = await this.getResolved(id);
      if (!resolved || resolved.transport !== "http") {
        throw new GlobalMcpError({
          code: "not_found",
          message: "The selected remote MCP server no longer exists.",
        });
      }
      const updateOAuth = async (next: StoredOAuthState | undefined) => {
        const currentSecrets = await this.readServerSecrets(id);
        await this.writeServerSecrets(id, {
          ...(currentSecrets.env ? { env: currentSecrets.env } : {}),
          ...(currentSecrets.headers ? { headers: currentSecrets.headers } : {}),
          ...(currentSecrets.oauthClientSecret
            ? { oauthClientSecret: currentSecrets.oauthClientSecret }
            : {}),
          ...(next ? { oauth: next } : {}),
        });
      };
      return await fn({ server: resolved, updateOAuth });
    } finally {
      try {
        const current = await fs.lstat(lockPath, { bigint: true });
        if (lockIdentity && sameFile(current, lockIdentity)) {
          await fs.unlink(lockPath);
        }
      } catch {
        // Best-effort cleanup of our exact lock file.
      }
    }
  }

  async clearOAuth(
    id: GlobalMcpServerId,
    pendingIds?: ReadonlySet<string>,
  ): Promise<GlobalMcpServerSummary> {
    await this.withOAuthLock(id, async ({ updateOAuth }) => {
      await updateOAuth(undefined);
    });
    const summary = await this.getSummary(id, pendingIds);
    if (!summary) {
      throw new GlobalMcpError({
        code: "not_found",
        message: "The selected MCP server no longer exists.",
      });
    }
    return summary;
  }
}
