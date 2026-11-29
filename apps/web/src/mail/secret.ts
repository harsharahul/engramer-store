/**
 * A mailbox's password as the account keeps it: sealed on the device with
 * the account's key, stored by the server as an item of its own beside the
 * settings, and read back by a device that fetches the mailbox.
 *
 * The seal holds the item's name and the mail server's host with the
 * password, so the server cannot hand one mailbox's password to another,
 * and a password goes only to the server it was typed for.
 *
 * The device's keychain holds a copy. The device notes which stamp of the
 * item that copy came from, so it can tell when the account holds a newer
 * password than the one it tried. The note holds no secret.
 */

import { secretBoxOpen, secretBoxSeal, utf8Encode, type SecretBox } from "@engramer/crypto";
import { api, ApiError } from "../api";
import { OldServer } from "./lease";
import type { Mailbox } from "./mailbox";

/** How long a request about the password may take before it counts as unreachable. */
export const SECRET_TIMEOUT_MS = 15_000;

const PREFIX = "mail-";
const MAIL_ITEM = /^mail-([0-9a-f]{16})$/;

type Place = Pick<Mailbox, "id" | "host">;

interface Sealed {
  v: 1;
  name: string;
  host: string;
  secret: string;
}

/** The name of a mailbox's item: by its random id, never by its address. */
export function secretName(id: string): string {
  return `${PREFIX}${id}`;
}

export function sealMailSecret(mailbox: Place, secret: string, key: Uint8Array): string {
  const sealed: Sealed = { v: 1, name: secretName(mailbox.id), host: mailbox.host, secret };
  return JSON.stringify(secretBoxSeal(utf8Encode(JSON.stringify(sealed)), key));
}

/** The password in an item, where the item is this mailbox's, for this server. */
export function openMailSecret(blob: string, mailbox: Place, key: Uint8Array): string | undefined {
  try {
    const box = JSON.parse(blob) as SecretBox;
    const sealed = JSON.parse(new TextDecoder().decode(secretBoxOpen(box, key))) as Partial<Sealed> | null;
    if (
      sealed?.v === 1 &&
      sealed.name === secretName(mailbox.id) &&
      sealed.host === mailbox.host &&
      typeof sealed.secret === "string" &&
      sealed.secret.length > 0
    ) {
      return sealed.secret;
    }
  } catch {
    // Not sealed under this account's key, or not an item at all.
  }
  return undefined;
}

/** What the account keeps of its mailboxes' passwords. */
export interface AccountSecrets {
  /** The account's password for this mailbox; undefined when it holds none. Rejects when the server cannot say. */
  read(mailbox: Mailbox): Promise<{ secret: string; updatedAt: number } | undefined>;
  /** Puts the password on the account; answers the item's stamp. */
  write(mailbox: Mailbox, secret: string): Promise<number>;
  remove(id: string): Promise<void>;
  /** The ids of the mailboxes whose passwords the account holds. */
  ids(): Promise<string[]>;
}

const isStamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A 404 is a server from before secrets, as for leases. */
async function asked<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (caught) {
    if (caught instanceof ApiError && caught.status === 404) {
      throw new OldServer();
    }
    throw caught;
  }
}

export function accountSecrets(key: () => Uint8Array): AccountSecrets {
  return {
    async read(mailbox) {
      const answer = await asked(() => api.getSecret(secretName(mailbox.id), SECRET_TIMEOUT_MS));
      if (!isStamp(answer?.updatedAt)) {
        throw new Error("the server's answer about the password could not be read");
      }
      if (typeof answer.blob !== "string") {
        return undefined;
      }
      const secret = openMailSecret(answer.blob, mailbox, key());
      return secret === undefined ? undefined : { secret, updatedAt: answer.updatedAt };
    },
    async write(mailbox, secret) {
      const blob = sealMailSecret(mailbox, secret, key());
      const answer = await asked(() => api.putSecret(secretName(mailbox.id), blob, SECRET_TIMEOUT_MS));
      if (!isStamp(answer?.updatedAt)) {
        throw new Error("the server's answer about the password could not be read");
      }
      return answer.updatedAt;
    },
    async remove(id) {
      await asked(() => api.deleteSecret(secretName(id), SECRET_TIMEOUT_MS));
    },
    async ids() {
      const answer = await asked(() => api.listSecrets(SECRET_TIMEOUT_MS));
      return (Array.isArray(answer?.items) ? answer.items : []).flatMap((item) => {
        const found = typeof item?.name === "string" ? MAIL_ITEM.exec(item.name) : null;
        return found ? [found[1]!] : [];
      });
    },
  };
}

function noteKey(account: string): string {
  return `engram-mail-secret:${account}`;
}

/** Notes that the keychain's copy of this mailbox's password came from the item of this stamp. */
export function noteCached(account: string, id: string, updatedAt: number): void {
  try {
    localStorage.setItem(noteKey(account), JSON.stringify({ id, updatedAt }));
  } catch {
    // Best-effort: without the note, any item on the account counts as newer.
  }
}

/** The stamp the keychain's copy came from; 0 when nothing is noted for this mailbox. */
export function cachedStamp(account: string, id: string): number {
  try {
    const raw = localStorage.getItem(noteKey(account));
    const note = raw ? (JSON.parse(raw) as { id?: unknown; updatedAt?: unknown } | null) : null;
    return note?.id === id && isStamp(note.updatedAt) ? note.updatedAt : 0;
  } catch {
    return 0;
  }
}

function goneKey(account: string): string {
  return `engram-mail-secret-gone:${account}`;
}

/** The mailboxes whose passwords this device still has to take off the account: ids only. */
export function pendingRemovals(account: string): string[] {
  try {
    const raw = localStorage.getItem(goneKey(account));
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && /^[0-9a-f]{16}$/.test(id)) : [];
  } catch {
    return [];
  }
}

function writeRemovals(account: string, ids: string[]): void {
  try {
    if (ids.length === 0) {
      localStorage.removeItem(goneKey(account));
    } else {
      localStorage.setItem(goneKey(account), JSON.stringify(ids));
    }
  } catch {
    // Best-effort: the record's list of ended mailboxes is the other way back.
  }
}

export function notePendingRemoval(account: string, id: string): void {
  const ids = pendingRemovals(account);
  if (!ids.includes(id)) {
    // A handful at most: one mailbox per account, each ended once.
    writeRemovals(account, [...ids, id].slice(-16));
  }
}

export function dropPendingRemoval(account: string, id: string): void {
  const ids = pendingRemovals(account);
  if (ids.includes(id)) {
    writeRemovals(account, ids.filter((other) => other !== id));
  }
}

/** Drops what the device noted about the account's passwords: at sign-out, with the mailbox record. */
export function clearCached(account: string): void {
  try {
    localStorage.removeItem(noteKey(account));
    localStorage.removeItem(goneKey(account));
  } catch {
    // Best-effort, as above.
  }
}
