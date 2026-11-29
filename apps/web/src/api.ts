import type { KdfParams, KeyAttributes, SecretBox } from "@engramer/crypto";
import { diag } from "./diag";

export interface FolderDto {
  id: string;
  parentId: string | null;
  encryptedKey: SecretBox;
  encryptedMeta: SecretBox;
  deleted: boolean;
  updateSeq: number;
  createdAt: number;
  updatedAt: number;
}

export interface FileDto {
  id: string;
  folderId: string | null;
  encryptedKey: SecretBox;
  encryptedMeta: SecretBox;
  /** Rotation counter; absent on rows cached before it existed. */
  keyEpoch?: number;
  /** Content generation; absent on rows cached before it traveled. */
  generation?: number;
  /** Whether anyone else holds a key; absent when the query did not say. */
  hasCollaborators?: boolean;
  size: number;
  thumbSize: number;
  indexSize: number;
  uploaded: boolean;
  trashed: boolean;
  deleted: boolean;
  updateSeq: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * A file shared into this account, shaped for its recipient: the key
 * arrives sealed to the account's public key, the location is the owner's
 * business and so is always null, and the cursor is the membership's own
 * sequence. `revoked` doubles as the tombstone.
 */
export interface SharedFileDto {
  id: string;
  folderId: null;
  encryptedMeta: SecretBox;
  generation?: number;
  size: number;
  thumbSize: number;
  indexSize: number;
  uploaded: boolean;
  updateSeq: number;
  createdAt: number;
  updatedAt: number;
  ownerEmail: string;
  role: "viewer" | "editor";
  sealedKey: string;
  keyEpoch: number;
  revoked: boolean;
}

export interface CollabInviteInfo {
  token: string;
  fileId: string;
  role: "viewer" | "editor";
  createdAt: number;
  expiresAt: number | null;
  revoked: boolean;
  granted: boolean;
  claimed: boolean;
  claimantEmail?: string;
  claimantPublicKey?: string;
}

/** One person on one file, across the whole library's people shares. */
export interface SharedPersonInfo {
  fileId: string;
  userId: number;
  email: string;
  role: "viewer" | "editor";
  createdAt: number;
}

export interface CollaboratorInfo {
  userId: number;
  email: string;
  /** The member's account public key, for re-sealing a rotated file key. */
  publicKey: string;
  role: "viewer" | "editor";
  keyEpoch: number;
  createdAt: number;
}

export interface SyncResponse {
  seq: number;
  folders: FolderDto[];
  files: FileDto[];
  /** Absent from rows cached before sharing existed; treat as empty. */
  shared?: SharedFileDto[];
}

/** Rows one batch request may carry; the server refuses more. */
export const BATCH_MAX = 500;

export type BatchRequest =
  | {
      action: "patch";
      items: Array<{ id: string; folderId?: string | null; encryptedMeta?: SecretBox }>;
    }
  | { action: "trash"; ids: string[] }
  | { action: "restore"; ids: string[] };

export interface BatchRowResult {
  id: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface BatchResponse {
  results: BatchRowResult[];
  files: FileDto[];
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

let authToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

const RETRYABLE = new Set([429, 503]);
const MAX_ATTEMPTS = 5;

/**
 * Mass transfers must survive throttling: 429/503 responses are retried with
 * the server's Retry-After when present, otherwise exponential backoff.
 */
export async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await run();
    } catch (err) {
      attempt++;
      if (!(err instanceof ApiError) || !RETRYABLE.has(err.status) || attempt >= MAX_ATTEMPTS) {
        throw err;
      }
      // The server's pacing wins, but clamped: a proxy in front can
      // stamp an hours-long retry-after, and a transfer loop must
      // never sleep that long on one response.
      const wait = err.retryAfterMs
        ? Math.min(err.retryAfterMs, 60_000)
        : Math.min(15_000, 500 * 2 ** attempt);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

interface ApiInit extends RequestInit {
  /** A 401 here is an answer, not a verdict on the session: the caller
   * decides what it means instead of the global sign-out handler. */
  quiet?: boolean;
}

/** A request that is given up on after `ms`, where a time is given. */
function timed(ms: number | undefined): RequestInit {
  return ms ? { signal: AbortSignal.timeout(ms) } : {};
}

async function request<T>(path: string, init: ApiInit = {}): Promise<T> {
  const { quiet, ...fetchInit } = init;
  const headers = new Headers(fetchInit.headers);
  if (authToken) {
    headers.set("authorization", `Bearer ${authToken}`);
  }
  if (fetchInit.body && typeof fetchInit.body === "string") {
    headers.set("content-type", "application/json");
  }
  // The token this request actually carries. A 401 is a verdict on
  // THAT token only: if a newer session has since signed in, a late
  // failure from a superseded attempt must not sign the new one out.
  const sent = authToken;
  const response = await fetch(path, { ...fetchInit, headers });
  if (response.status === 401 && sent && sent === authToken && !quiet) {
    onUnauthorized?.();
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    const retryAfter = Number(response.headers.get("retry-after"));
    throw new ApiError(
      response.status,
      body.error ?? `request failed (${response.status})`,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
    );
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

export const api = {
  register: (email: string, loginKey: string, keyAttributes: KeyAttributes, inviteToken?: string) =>
    request<{ token: string }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, loginKey, keyAttributes, ...(inviteToken ? { inviteToken } : {}) }),
    }),

  registration: () =>
    request<{
      mode: "open" | "invite" | "closed";
      macAppUrl?: string | null;
      /** Set by the on-device backend: the vault lives on this device. */
      local?: boolean;
      /** On the device: whether the vault already has its account. */
      vault?: "empty" | "created";
    }>("/api/auth/registration"),

  // Account settings: one client-sealed blob; the server stores and
  // stamps it, and can read nothing.
  getSettings: () => request<{ blob: string | null; updatedAt: number }>("/api/settings"),

  putSettings: (blob: string) =>
    request<{ updatedAt: number }>("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ blob }),
    }),

  // A named lease: one of the account's devices holds it at a time (the
  // device that fetches a mailbox). What comes back is checked by the caller.
  acquireLease: (name: string, device: string, ttlMs: number) =>
    request<unknown>(`/api/leases/${encodeURIComponent(name)}/acquire`, {
      method: "POST",
      body: JSON.stringify({ device, ttlMs }),
    }),

  releaseLease: (name: string, device: string) =>
    request<void>(`/api/leases/${encodeURIComponent(name)}/release`, {
      method: "POST",
      body: JSON.stringify({ device }),
    }),

  // Small items the account keeps apart from its settings, sealed on the
  // client (a mailbox's password). The server stores and stamps them, and
  // can read nothing. What comes back is checked by the caller.
  listSecrets: (timeoutMs?: number) =>
    request<{ items?: { name?: unknown; updatedAt?: unknown }[] }>("/api/secrets", timed(timeoutMs)),

  getSecret: (name: string, timeoutMs?: number) =>
    request<{ blob?: unknown; updatedAt?: unknown }>(`/api/secrets/${encodeURIComponent(name)}`, timed(timeoutMs)),

  putSecret: (name: string, blob: string, timeoutMs?: number) =>
    request<{ updatedAt?: unknown }>(`/api/secrets/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify({ blob }),
      ...timed(timeoutMs),
    }),

  deleteSecret: (name: string, timeoutMs?: number) =>
    request<{ deleted?: unknown }>(`/api/secrets/${encodeURIComponent(name)}`, {
      method: "DELETE",
      ...timed(timeoutMs),
    }),

  kdfAttributes: (email: string) =>
    request<{ kdf: KdfParams }>(`/api/auth/attributes?email=${encodeURIComponent(email)}`),

  login: (email: string, loginKey: string) =>
    request<{
      token?: string;
      keyAttributes?: KeyAttributes;
      twoFactorRequired?: boolean;
      pendingToken?: string;
    }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, loginKey }),
    }),

  twoFactor: (pendingToken: string, code: string) =>
    request<{ token: string; keyAttributes: KeyAttributes; recoveryCodesLeft?: number }>(
      "/api/auth/2fa",
      { method: "POST", body: JSON.stringify({ pendingToken, code }) },
    ),

  recoveryBegin: (email: string) =>
    request<{
      challengeId: string;
      publicKey: string;
      masterKeyEncryptedWithRecoveryKey: SecretBox;
      encryptedPrivateKey: SecretBox;
      sealedChallenge: string;
    }>("/api/auth/recovery/begin", { method: "POST", body: JSON.stringify({ email }) }),

  recoveryProve: (challengeId: string, nonce: string) =>
    request<{ resetToken: string; twoFactorRequired: boolean }>("/api/auth/recovery/prove", {
      method: "POST",
      body: JSON.stringify({ challengeId, nonce }),
    }),

  recoveryTwoFactor: (resetToken: string, code: string) =>
    request<{ resetToken: string }>("/api/auth/recovery/2fa", {
      method: "POST",
      body: JSON.stringify({ resetToken, code }),
    }),

  recoveryFinish: (
    resetToken: string,
    loginKey: string,
    kdf: KdfParams,
    encryptedMasterKey: SecretBox,
  ) =>
    request<{ token: string; keyAttributes: KeyAttributes }>("/api/auth/recovery/finish", {
      method: "POST",
      body: JSON.stringify({ resetToken, loginKey, kdf, encryptedMasterKey }),
    }),

  keyAttributes: () => request<{ keyAttributes: KeyAttributes }>("/api/user/key-attributes"),

  // A random key the server keeps for this live session; the tab seals its
  // keys under it so a reload costs no password and the disk holds no key.
  createSessionKey: () =>
    request<{ id: string; key: string }>("/api/auth/session-key", { method: "POST" }),
  getSessionKey: (id: string) =>
    request<{ key: string }>(`/api/auth/session-key/${encodeURIComponent(id)}`, { quiet: true }),
  deleteSessionKey: (id: string) =>
    request<void>(`/api/auth/session-key/${encodeURIComponent(id)}`, { method: "DELETE", quiet: true }),
  /** A fresh 30-day token for a session still standing; nothing else
   * moves, so every other device stays signed in. A 401 here means the
   * session has ended and the password takes over. */
  refreshSession: () => request<{ token: string }>("/api/auth/refresh", { method: "POST" }),
  /** Signs every device out; the caller gets a fresh token and stays in. */
  revokeAllSessions: () =>
    request<{ token: string }>("/api/auth/sessions/revoke-all", { method: "POST" }),
  /** Deletes the signed-in account for good; the proof is the login key. */
  deleteAccount: (loginKey: string, code?: string) =>
    request<void>("/api/user", {
      method: "DELETE",
      body: JSON.stringify(code ? { loginKey, code } : { loginKey }),
    }),

  changePassword: (
    currentLoginKey: string,
    loginKey: string,
    kdf: KdfParams,
    encryptedMasterKey: SecretBox,
  ) =>
    request<{ token: string }>("/api/auth/password", {
      method: "POST",
      body: JSON.stringify({ currentLoginKey, loginKey, kdf, encryptedMasterKey }),
    }),

  rotateRecoveryKey: (
    currentLoginKey: string,
    masterKeyEncryptedWithRecoveryKey: SecretBox,
    recoveryKeyEncryptedWithMasterKey: SecretBox,
  ) =>
    request<{ ok: boolean }>("/api/user/recovery-key", {
      method: "POST",
      body: JSON.stringify({
        currentLoginKey,
        masterKeyEncryptedWithRecoveryKey,
        recoveryKeyEncryptedWithMasterKey,
      }),
    }),

  totpSetup: () =>
    request<{ secret: string; otpauthUri: string }>("/api/auth/totp/setup", { method: "POST", body: "{}" }),

  totpConfirm: (code: string) =>
    request<{ recoveryCodes: string[] }>("/api/auth/totp/confirm", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),

  totpDisable: (code: string) =>
    request<{ disabled: boolean }>("/api/auth/totp/disable", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),

  user: () =>
    request<{
      email: string;
      usedBytes: number;
      quotaBytes: number;
      createdAt: number;
      displayName: string | null;
      totpEnabled: boolean;
      recoveryCodesLeft: number;
      isAdmin: boolean;
      /** Present only when the vault lives on this device. */
      local?: LocalCapability;
    }>("/api/user"),

  // Feature packs of a vault on this device: the office editor and the
  // on-device intelligence models, downloaded on request.
  localPacks: () => request<{ packs: Record<string, PackStatus> }>("/api/local/packs"),

  localPackStart: (name: PackName) =>
    request<{ packs: Record<string, PackStatus> }>(`/api/local/packs/${name}`, { method: "POST" }),

  localPackRemove: (name: PackName) =>
    request<{ packs: Record<string, PackStatus> }>(`/api/local/packs/${name}`, { method: "DELETE" }),

  // Connecting a vault on this device to a server: the backend copies the
  // vault there and reports each step; the client follows and switches.
  localConnect: () => request<ConnectStatus>("/api/local/connect"),

  localConnectStart: (body: ConnectRequest) =>
    request<ConnectStatus>("/api/local/connect", { method: "POST", body: JSON.stringify(body) }),

  /** Stops a running copy; it resumes on the next start. */
  localConnectCancel: () => request<ConnectStatus>("/api/local/connect", { method: "DELETE" }),

  /** Forgets a finished or stopped copy's bookkeeping, so the next start begins afresh. */
  localConnectForget: () => request<ConnectStatus>("/api/local/connect/plan", { method: "DELETE" }),

  /** The name collaborators see instead of this account's address. */
  setDisplayName: (displayName: string | null) =>
    request<{ displayName: string | null }>("/api/user", {
      method: "PATCH",
      body: JSON.stringify({ displayName }),
    }),

  adminListUsers: () =>
    request<{ users: AdminUserInfo[]; registration: "open" | "invite" | "closed" }>(
      "/api/admin/users",
    ),
  adminCreateInvite: () =>
    request<{ token: string }>("/api/admin/invites", { method: "POST", body: "{}" }),
  adminListInvites: () => request<{ invites: AdminInviteInfo[] }>("/api/admin/invites"),
  adminRevokeInvite: (token: string) =>
    request<void>(`/api/admin/invites/${token}`, { method: "DELETE" }),
  adminSetDisabled: (id: number, disabled: boolean) =>
    request<void>(`/api/admin/users/${id}/${disabled ? "disable" : "enable"}`, {
      method: "POST",
      body: "{}",
    }),
  adminSetQuota: (id: number, quotaBytes: number | null) =>
    request<void>(`/api/admin/users/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ quotaBytes }),
    }),
  adminDeleteUser: (id: number) => request<void>(`/api/admin/users/${id}`, { method: "DELETE" }),

  sync: (since: number) => request<SyncResponse>(`/api/sync?since=${since}`),

  createCollabInvite: (fileId: string, role: "viewer" | "editor", expiresAt?: number | null) =>
    request<{ token: string }>("/api/collab/invites", {
      method: "POST",
      body: JSON.stringify({ fileId, role, ...(expiresAt ? { expiresAt } : {}) }),
    }),
  listCollabInvites: () => request<{ invites: CollabInviteInfo[] }>("/api/collab/invites"),
  revokeCollabInvite: (token: string) =>
    request<void>(`/api/collab/invites/${token}`, { method: "DELETE" }),
  claimCollabInvite: (token: string) =>
    request<{ ownerEmail: string; role: "viewer" | "editor" }>(
      `/api/collab/invites/${token}/claim`,
      { method: "POST", body: "{}" },
    ),
  grantCollabInvite: (token: string, sealedKey: string) =>
    request<{ ok: boolean }>(`/api/collab/invites/${token}/grant`, {
      method: "POST",
      body: JSON.stringify({ sealedKey }),
    }),
  listCollaborators: (fileId: string) =>
    request<{ collaborators: CollaboratorInfo[] }>(`/api/collab/files/${fileId}/collaborators`),
  listSharedPeople: () =>
    request<{ shared: SharedPersonInfo[] }>("/api/collab/files"),
  patchCollaborator: (fileId: string, userId: number, role: "viewer" | "editor") =>
    request<void>(`/api/collab/files/${fileId}/collaborators/${userId}`, {
      method: "PATCH",
      body: JSON.stringify({ role }),
    }),
  removeCollaborator: (fileId: string, userId: number) =>
    request<void>(`/api/collab/files/${fileId}/collaborators/${userId}`, { method: "DELETE" }),
  leaveShared: (fileId: string) =>
    request<void>(`/api/collab/files/${fileId}/me`, { method: "DELETE" }),
  rekeyShared: (fileId: string, epoch: number, keys: Array<{ userId: number; sealedKey: string }>) =>
    request<void>(`/api/collab/files/${fileId}/rekey`, {
      method: "POST",
      body: JSON.stringify({ epoch, keys }),
    }),
  collabTicket: (fileId: string) =>
    request<{ ticket: string; expiresIn: number }>(`/api/collab/${fileId}/ticket`, {
      method: "POST",
      body: "{}",
    }),

  createFolder: (parentId: string | null, encryptedKey: SecretBox, encryptedMeta: SecretBox) =>
    request<FolderDto>("/api/folders", {
      method: "POST",
      body: JSON.stringify({ parentId, encryptedKey, encryptedMeta }),
    }),

  patchFolder: (id: string, patch: { parentId?: string | null; encryptedMeta?: SecretBox }) =>
    request<FolderDto>(`/api/folders/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),

  deleteFolder: (id: string) => request<void>(`/api/folders/${id}`, { method: "DELETE" }),

  createFile: (
    folderId: string | null,
    encryptedKey: SecretBox,
    encryptedMeta: SecretBox,
    seekable?: boolean,
  ) =>
    request<FileDto>("/api/files", {
      method: "POST",
      // The flag marks random-access ciphertext so the server can place hot
      // copies where seeks will land. A hint only: decryption identifies the
      // format from the blob header, never from anything the server holds.
      body: JSON.stringify({
        folderId,
        encryptedKey,
        encryptedMeta,
        ...(seekable ? { seekable: true } : {}),
      }),
    }),

  patchFile: (
    id: string,
    patch: { folderId?: string | null; encryptedMeta?: SecretBox; encryptedKey?: SecretBox },
  ) => request<FileDto>(`/api/files/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),

  /**
   * Many files in one request. Each row is answered on its own line; the
   * rows that changed come back as DTOs. Absent on servers older than the
   * route, which answer 404: callers fall back to the single routes.
   */
  batchFiles: (body: BatchRequest) =>
    request<BatchResponse>("/api/files/batch", { method: "POST", body: JSON.stringify(body) }),

  trashFile: (id: string) => request<void>(`/api/files/${id}`, { method: "DELETE" }),
  restoreFile: (id: string) => request<void>(`/api/trash/${id}/restore`, { method: "POST" }),
  deleteForever: (id: string) => request<void>(`/api/trash/${id}`, { method: "DELETE" }),

  downloadBlob: async (
    id: string,
    kind: "data" | "thumbnail" | "index",
    opts?: { timeoutMs?: number },
  ): Promise<Uint8Array> => {
    const { bytes } = await api.downloadBlobDetailed(id, kind, opts);
    return bytes;
  },

  /**
   * The same download, keeping the generation the server names for the
   * bytes, so callers can pair them with the channel's content marker
   * exactly. Null on an older server that does not name one.
   *
   * With `timeoutMs`, the request is abandoned if it goes that long
   * without finishing: a failing radio produces connections that neither
   * complete nor error, and a background pass awaiting one would hang
   * until the tab closed. Interactive downloads pass nothing and wait as
   * long as the person is willing to.
   */
  /**
   * Many files' search index blobs in one request. The answer is frames of
   * [u32 id length][id][u32 blob length][blob], big-endian; a file the
   * server left out (unreadable, or no index) is simply absent. Both the
   * server and the local vault answer it; an older server answers 404.
   */
  downloadIndexBatch: async (ids: string[]): Promise<Map<string, Uint8Array>> => {
    const response = await fetch("/api/files/index/batch", {
      method: "POST",
      headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    if (!response.ok) {
      throw new ApiError(response.status, `index batch failed (${response.status})`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoder = new TextDecoder();
    const blobs = new Map<string, Uint8Array>();
    let at = 0;
    while (at + 4 <= bytes.length) {
      const idLength = view.getUint32(at);
      const id = decoder.decode(bytes.subarray(at + 4, at + 4 + idLength));
      at += 4 + idLength;
      const size = view.getUint32(at);
      blobs.set(id, bytes.slice(at + 4, at + 4 + size));
      at += 4 + size;
    }
    return blobs;
  },

  downloadBlobDetailed: async (
    id: string,
    kind: "data" | "thumbnail" | "index",
    opts?: {
      timeoutMs?: number;
      /** Byte progress as the body streams in; total is null when the
       * server does not name a length. */
      onProgress?: (loaded: number, total: number | null) => void;
    },
  ): Promise<{ bytes: Uint8Array; generation: number | null }> => {
    const controller = opts?.timeoutMs ? new AbortController() : null;
    const timer =
      controller && opts?.timeoutMs
        ? setTimeout(() => controller.abort(), opts.timeoutMs)
        : null;
    try {
      const response = await fetch(`/api/files/${id}/${kind}`, {
        headers: { authorization: `Bearer ${authToken}` },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!response.ok) {
        throw new ApiError(response.status, `download failed (${response.status})`);
      }
      const named = response.headers.get("x-generation");
      const readBody = async (): Promise<Uint8Array> => {
        if (!opts?.onProgress || !response.body) {
          return new Uint8Array(await response.arrayBuffer());
        }
        const length = Number(response.headers.get("content-length"));
        const total = Number.isFinite(length) && length > 0 ? length : null;
        const reader = response.body.getReader();
        const pieces: Uint8Array[] = [];
        let loaded = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          pieces.push(value);
          loaded += value.length;
          opts.onProgress(loaded, total);
        }
        const bytes = new Uint8Array(loaded);
        let offset = 0;
        for (const piece of pieces) {
          bytes.set(piece, offset);
          offset += piece.length;
        }
        return bytes;
      };
      return {
        bytes: await readBody(),
        generation: named === null ? null : Number(named),
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  },

  /**
   * Asks the server whether the blobs it holds are still what it was given.
   * No file content crosses the wire, so a vault of any size can be checked
   * without downloading it. Bounded per call so the caller drives progress.
   */
  verifyStored: (ids: string[]) =>
    request<{ results: { id: string; verdict: string }[] }>(`/api/files/verify`, {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),

  listVersions: (fileId: string) =>
    request<{ versions: FileVersionInfo[] }>(`/api/files/${fileId}/versions`),

  downloadVersionBlob: async (fileId: string, generation: number): Promise<Uint8Array> => {
    const response = await fetch(`/api/files/${fileId}/versions/${generation}/data`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    if (!response.ok) {
      throw new ApiError(response.status, `download failed (${response.status})`);
    }
    return new Uint8Array(await response.arrayBuffer());
  },

  restoreVersion: (fileId: string, generation: number, encryptedMeta: SecretBox) =>
    request<FileDto>(`/api/files/${fileId}/versions/${generation}/restore`, {
      method: "POST",
      body: JSON.stringify({ encryptedMeta }),
    }),

  createShare: (fileId: string, options?: ShareOptions) =>
    request<{ token: string }>("/api/shares", {
      method: "POST",
      body: JSON.stringify({ fileId, ...options }),
    }),

  listShares: () => request<{ shares: ShareInfo[] }>("/api/shares"),

  revokeShare: (token: string) => request<void>(`/api/shares/${token}`, { method: "DELETE" }),

  publicMeta: (token: string, accessKey?: string) =>
    request<PublicMeta>(`/api/public/${token}/meta`, {
      headers: accessKey ? { "x-share-access": accessKey } : {},
    }),

  publicData: async (token: string, accessKey?: string): Promise<Uint8Array> => {
    const response = await fetch(`/api/public/${token}/data`, {
      headers: accessKey ? { "x-share-access": accessKey } : {},
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new ApiError(response.status, body.error ?? "this link is no longer available");
    }
    return new Uint8Array(await response.arrayBuffer());
  },

  createFileRequest: (folderId: string | null, encryptedMeta: SecretBox, expiresAt?: number | null) =>
    request<{ token: string }>("/api/requests", {
      method: "POST",
      body: JSON.stringify({ folderId, encryptedMeta, expiresAt }),
    }),

  listFileRequests: () => request<{ requests: FileRequestInfo[] }>("/api/requests"),

  revokeFileRequest: (token: string) => request<void>(`/api/requests/${token}`, { method: "DELETE" }),

  listRequestUploads: () => request<{ uploads: RequestUploadInfo[] }>("/api/requests/uploads"),

  acceptRequestUpload: (id: string, encryptedKey: SecretBox, encryptedMeta: SecretBox) =>
    request<FileDto>(`/api/requests/uploads/${id}/accept`, {
      method: "POST",
      body: JSON.stringify({ encryptedKey, encryptedMeta }),
    }),

  discardRequestUpload: (id: string) =>
    request<void>(`/api/requests/uploads/${id}`, { method: "DELETE" }),

  publicRequestInfo: (token: string) =>
    request<{ publicKey: string; maxBytes: number }>(`/api/public/requests/${token}`),

  publicRequestCreateFile: (token: string, sealedKey: string, encryptedMeta: SecretBox) =>
    request<{ id: string }>(`/api/public/requests/${token}/files`, {
      method: "POST",
      body: JSON.stringify({ sealedKey, encryptedMeta }),
    }),
};

export interface AdminUserInfo {
  id: number;
  email: string;
  createdAt: number;
  usedBytes: number;
  quotaBytes: number;
  quotaOverride: boolean;
  totpEnabled: boolean;
  disabled: boolean;
  isAdmin: boolean;
}

export interface AdminInviteInfo {
  token: string;
  createdAt: number;
  expiresAt: number | null;
  used: boolean;
  usedAt: number | null;
}

export interface FileVersionInfo {
  generation: number;
  size: number;
  encryptedMeta: SecretBox;
  createdAt: number;
}

export interface ShareOptions {
  expiresAt?: number | null;
  maxDownloads?: number | null;
  password?: {
    digest: string;
    kdf: KdfParams;
    wrappedKey: SecretBox;
  } | null;
}

export interface ShareInfo {
  token: string;
  fileId: string;
  createdAt: number;
  expiresAt: number | null;
  maxDownloads: number | null;
  downloadCount: number;
  protected: boolean;
}

export interface PublicMeta {
  protected: boolean;
  kdf?: KdfParams;
  encryptedMeta?: SecretBox;
  size?: number;
  wrappedKey?: SecretBox;
}

export interface FileRequestInfo {
  token: string;
  folderId: string | null;
  encryptedMeta: SecretBox;
  expiresAt: number | null;
  revoked: boolean;
  createdAt: number;
  received: number;
  pending: number;
}

export interface RequestUploadInfo {
  id: string;
  requestToken: string;
  sealedKey: string;
  encryptedMeta: SecretBox;
  size: number;
  thumbSize: number;
  createdAt: number;
}

/** ApiError status used when the user cancels; never retried anywhere. */
export const UPLOAD_CANCELLED = -1;

// A body that moves no bytes for this long is a dead connection, not a slow
// one; the request is aborted so the retry layer can start a fresh attempt
// instead of hanging the queue forever (seen with a stalled VPN tunnel).
const UPLOAD_STALL_MS = 30_000;
// After the body is fully sent the server may legitimately take a while
// (writing a part to object storage), so the response phase gets more room.
const RESPONSE_STALL_MS = 180_000;

/**
 * One PUT with progress, a stall watchdog, and optional cancellation.
 * XHR rather than fetch because fetch cannot observe upload progress.
 */
/**
 * Sends bytes and returns the number the server says it wrote.
 *
 * That count is the one independent measurement available at upload time,
 * and it was being discarded: an upload that stored fewer bytes than it sent
 * reported success like any other.
 */
function putBytes(
  url: string,
  payload: Uint8Array,
  opts: {
    auth?: boolean;
    onProgress?: (fraction: number) => void;
    signal?: AbortSignal;
    errorFor?: (status: number) => string | undefined;
    headers?: Record<string, string>;
    /** The parsed response body, for callers that need more than size. */
    onBody?: (body: unknown) => void;
  },
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new ApiError(UPLOAD_CANCELLED, "upload cancelled"));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    if (opts.auth && authToken) {
      xhr.setRequestHeader("authorization", `Bearer ${authToken}`);
    }
    for (const [name, value] of Object.entries(opts.headers ?? {})) {
      xhr.setRequestHeader(name, value);
    }
    let lastMovement = Date.now();
    let bodySent = false;
    const watchdog = setInterval(() => {
      if (Date.now() - lastMovement > (bodySent ? RESPONSE_STALL_MS : UPLOAD_STALL_MS)) {
        xhr.abort();
      }
    }, 5_000);
    const onCancel = () => xhr.abort();
    opts.signal?.addEventListener("abort", onCancel);
    const settle = (outcome: () => void) => {
      clearInterval(watchdog);
      opts.signal?.removeEventListener("abort", onCancel);
      outcome();
    };
    xhr.upload.onprogress = (event) => {
      lastMovement = Date.now();
      if (event.lengthComputable && opts.onProgress) {
        opts.onProgress(event.loaded / event.total);
      }
    };
    xhr.upload.onload = () => {
      bodySent = true;
      lastMovement = Date.now();
    };
    xhr.onload = () =>
      settle(() => {
        if (xhr.status >= 200 && xhr.status < 300) {
          let written: number | null = null;
          try {
            const body = JSON.parse(xhr.responseText) as { size?: unknown };
            written = typeof body.size === "number" ? body.size : null;
            opts.onBody?.(body);
          } catch {
            // Not every endpoint answers with a body; absence is not failure.
          }
          resolve(written);
        } else {
          reject(
            new ApiError(xhr.status, opts.errorFor?.(xhr.status) ?? `upload failed (${xhr.status})`),
          );
        }
      });
    xhr.onerror = () =>
      settle(() => {
        diag("upload", `network error on PUT ${url.split("?")[0]}`);
        reject(new ApiError(0, "network error during upload"));
      });
    xhr.onabort = () =>
      settle(() => {
        if (!opts.signal?.aborted) {
          diag("upload", `stalled request aborted after no progress: ${url.split("?")[0]}`);
        }
        reject(
          opts.signal?.aborted
            ? new ApiError(UPLOAD_CANCELLED, "upload cancelled")
            : new ApiError(0, "upload stalled"),
        );
      });
    xhr.send(sendable(payload));
  });
}

/** Anonymous upload to a file request; same PUT machinery, no auth. */
export function uploadRequestBlob(
  requestToken: string,
  uploadId: string,
  kind: "data" | "thumbnail" | "index",
  payload: Uint8Array,
  onProgress?: (fraction: number) => void,
): Promise<number | null> {
  return putBytes(`/api/public/requests/${requestToken}/files/${uploadId}/${kind}`, payload, {
    onProgress,
    errorFor: (status) => (status === 413 ? "the recipient is out of storage space" : undefined),
  });
}

// ----- part uploads: large content in bounded requests -----

/** Opens a part-upload session; the size is the exact ciphertext length. */
export function beginPartUpload(fileId: string, size: number): Promise<{ session: string }> {
  return request(`/api/files/${fileId}/data/parts`, {
    method: "POST",
    body: JSON.stringify({ size }),
  });
}

export function completePartUpload(fileId: string, session: string): Promise<{ size: number }> {
  return request(`/api/files/${fileId}/data/parts/${session}/complete`, { method: "POST" });
}

export function abortPartUpload(fileId: string, session: string): Promise<void> {
  return request(`/api/files/${fileId}/data/parts/${session}`, { method: "DELETE" });
}

/** Uploads one numbered part with progress; parts are retryable in place. */
export function uploadPart(
  fileId: string,
  session: string,
  partNo: number,
  payload: Uint8Array,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<number | null> {
  return putBytes(`/api/files/${fileId}/data/parts/${session}/${partNo}`, payload, {
    auth: true,
    onProgress,
    signal,
    errorFor: (status) => `part upload failed (${status})`,
  });
}

/** Sends without copying when the array owns its whole buffer, which is the
 * case for freshly encrypted payloads; a view into a larger buffer is sliced. */
function sendable(payload: Uint8Array): ArrayBuffer {
  return payload.byteOffset === 0 && payload.byteLength === payload.buffer.byteLength
    ? (payload.buffer as ArrayBuffer)
    : (payload.slice().buffer as ArrayBuffer);
}

/** Upload with real progress reporting; fetch cannot observe upload progress. */
export function uploadBlob(
  fileId: string,
  kind: "data" | "thumbnail" | "index",
  payload: Uint8Array,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
  opts?: {
    collabSnapshot?: boolean;
    collabUpTo?: number;
    /** "content" writes bytes and stamps the marker without trimming the
     * log; "checkpoint" (or absence, for older bundles) trims as before. */
    collabMode?: "content" | "checkpoint";
    /** This member's channel connection, so the room's broadcasts can
     * skip the author of the save they describe. */
    collabConn?: string;
    /** Metadata to commit in the same transaction as the bytes, closing
     * the window where a reader sees a new generation beside an old
     * digest. An older server ignores it; the reply says whether it
     * landed by carrying the committed file. */
    encryptedMeta?: SecretBox;
    onBody?: (body: unknown) => void;
  },
): Promise<number | null> {
  // One headers object: metadata riding the save and the live-save
  // markers can travel together.
  const headers: Record<string, string> = {};
  if (opts?.encryptedMeta) {
    headers["x-encrypted-meta"] = btoa(JSON.stringify(opts.encryptedMeta));
  }
  // Marks this whole-document write as a claimed snapshot of the live
  // channel, which is what lets it through the tail-base guard. The
  // snapshot header always travels with a live save, even for a content
  // save, so an older server still admits the write.
  if (opts?.collabSnapshot) {
    headers["x-collab-snapshot"] = "1";
    headers["x-collab-upto"] = String(opts.collabUpTo ?? 0);
    if (opts.collabMode) {
      headers["x-collab-mode"] = opts.collabMode;
    }
    if (opts.collabConn) {
      headers["x-collab-conn"] = opts.collabConn;
    }
  }
  return putBytes(`/api/files/${fileId}/${kind}`, payload, {
    auth: true,
    onProgress,
    signal,
    errorFor: (status) => (status === 413 ? "storage quota exceeded" : undefined),
    onBody: opts?.onBody,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  });
}

/** The two optional feature packs of a vault kept on this device. */
export type PackName = "office" | "intelligence";

export type PackState = "installed" | "missing" | "downloading";

/** One pack as the on-device backend reports it. */
export interface PackStatus {
  state: PackState;
  archiveBytes: number;
  installedBytes: number;
  downloadedBytes: number;
  /** Why the last attempt did not install the pack, until the next one. */
  error: string | null;
}

/** What the user record carries when the vault lives on this device. */
export interface LocalCapability {
  packs: Partial<Record<PackName, PackState>>;
  vault: { bytes: number; directory: string };
}

/** What the client asks the on-device backend to copy the vault with. */
export interface ConnectRequest {
  /** The server as typed: a host, or an origin with its port. */
  server: string;
  /** The address of the account on the server. */
  email: string;
  /** Derived from the vault's passphrase; what a sign-in there would send. */
  loginKey: string;
  /** Create the account there, or sign in to an empty one. */
  create: boolean;
  inviteToken?: string;
}

export type ConnectStep =
  | "reaching"
  | "account"
  | "folders"
  | "files"
  | "settings"
  | "verifying"
  | "done"
  | "failed";

/** Where the copy of this vault to a server stands. */
export interface ConnectStatus {
  running: boolean;
  server: string | null;
  host: string | null;
  email: string | null;
  step: ConnectStep | null;
  foldersDone: number;
  foldersTotal: number;
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  verified: {
    folders: number;
    files: number;
    bytes: number;
    /** Files the server read back and found intact. */
    checked: number;
    problems: string[];
  } | null;
  error: string | null;
  /** The vault changed since the checked copy was taken: the server does
   * not hold the changes until the copy runs again. */
  stale: boolean;
}
