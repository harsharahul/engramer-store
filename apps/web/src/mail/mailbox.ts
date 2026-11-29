/**
 * The mailbox an account fetches mail from, as the account's settings
 * hold it.
 *
 * The record says where the mail is (server, port, user) and how far the
 * fetch has come (a cursor per folder, and the messages that failed). It
 * rides the account's sealed settings, so every device knows which mailbox
 * is connected and a fetching device resumes where the last one stopped.
 *
 * It holds no password. The password stays in the keychain of the device
 * it was typed on, under the mailbox's id; a device without it asks.
 *
 * Each change of the record carries the time it was made, and the newer
 * word wins when two devices disagree. Disconnecting is a word too (the
 * mailbox is null), so a device that still holds the mailbox does not
 * bring it back. Settings that say nothing about mail were written by a
 * build from before mail: they leave the record alone, and the device
 * sends it back up.
 */

import { settingChanged } from "../settingsbus";

export type MailboxKind = "gmail" | "icloud" | "imap";

/** How far the fetch of one folder has come. The UIDs mean something only under their UIDVALIDITY. */
export interface Cursor {
  uidValidity: number;
  /** The highest UID fetched or known: new mail lies above it. */
  newestUid: number;
  /** The lowest UID fetched or known: older mail lies below it. */
  oldestUid: number;
  /** The folder's history is fetched back to the window. */
  done: boolean;
}

/** A message that failed to fetch, and how often. */
export interface Skipped {
  key: string;
  reason: string;
  tries: number;
}

export interface Mailbox {
  /** Random, 16 hex characters: names the lease and the keychain entry, and never the address. */
  id: string;
  kind: MailboxKind;
  /** Shown, and the folder name under Mail. */
  address: string;
  host: string;
  port: number;
  user: string;
  /** Mail older than this many days is fetched only when asked for. */
  windowDays: number;
  cursor: Record<string, Cursor>;
  /** At most `MAIL_SKIPPED_MAX`, the newest kept. */
  skipped: Skipped[];
  connectedAt: number;
}

/** What the settings say about mail: the mailbox, or that it was disconnected, and when that was said. */
export interface MailSection {
  changedAt: number;
  mailbox: Mailbox | null;
}

/** The first fetch takes the last year; "Fetch older mail" moves it back. */
export const MAIL_WINDOW_DAYS = 365;
export const MAIL_SKIPPED_MAX = 50;
const REASON_MAX = 12;
const KEY_MAX = 24;
const TEXT_MAX = 254;
const FOLDERS_MAX = 8;

function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function preset(kind: MailboxKind, address: string, host: string, port: number, user: string, now: number): Mailbox {
  return {
    id: newId(),
    kind,
    address: address.trim(),
    host: host.trim(),
    port,
    user: user.trim(),
    windowDays: MAIL_WINDOW_DAYS,
    cursor: {},
    skipped: [],
    connectedAt: now,
  };
}

/** Gmail over IMAP, with an app password. */
export function gmailPreset(address: string, now: number): Mailbox {
  return preset("gmail", address, "imap.gmail.com", 993, address, now);
}

/** iCloud Mail over IMAP, with an app-specific password. The user is the name before the @, as Apple states it. */
export function icloudPreset(address: string, now: number): Mailbox {
  const name = address.trim().split("@")[0] ?? "";
  return preset("icloud", address, "imap.mail.me.com", 993, name, now);
}

export function imapPreset(address: string, host: string, port: number, user: string, now: number): Mailbox {
  return preset("imap", address, host, port, user, now);
}

/** The lease a device holds while it fetches this mailbox. */
export function leaseName(mailbox: Mailbox): string {
  return `mail-${mailbox.id}`;
}

export function withCursor(mailbox: Mailbox, folder: string, cursor: Cursor): Mailbox {
  return { ...mailbox, cursor: { ...mailbox.cursor, [folder]: cursor } };
}

/** How a message that failed is named: by its place in the folder the mailbox is fetched from. */
export function skipKey(uidValidity: number, uid: number): string {
  return `${uidValidity}:${uid}`;
}

/** Notes one more failed try for a message; the newest `MAIL_SKIPPED_MAX` are remembered. */
export function withSkipped(mailbox: Mailbox, key: string, reason: string): Mailbox {
  const before = mailbox.skipped.find((entry) => entry.key === key);
  const entry: Skipped = { key: key.slice(0, KEY_MAX), reason: reason.slice(0, REASON_MAX), tries: (before?.tries ?? 0) + 1 };
  const rest = mailbox.skipped.filter((other) => other.key !== key);
  return { ...mailbox, skipped: [...rest, entry].slice(-MAIL_SKIPPED_MAX) };
}

/** Fired after the device's record changed, by this device or by the account's settings. */
export const MAIL_EVENT = "engram-mail-changed";
export const mailEvents = new EventTarget();

function storageKey(account: string): string {
  return `engram-mail:${account}`;
}

const isText = (value: unknown, max = TEXT_MAX): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validCursor(value: unknown): value is Cursor {
  const cursor = value as Cursor | null;
  return (
    typeof cursor === "object" &&
    cursor !== null &&
    isCount(cursor.uidValidity) &&
    isCount(cursor.newestUid) &&
    isCount(cursor.oldestUid) &&
    typeof cursor.done === "boolean"
  );
}

function validMailbox(value: unknown): value is Mailbox {
  const mailbox = value as Mailbox | null;
  if (typeof mailbox !== "object" || mailbox === null) {
    return false;
  }
  const folders = typeof mailbox.cursor === "object" && mailbox.cursor !== null ? Object.entries(mailbox.cursor) : null;
  return (
    typeof mailbox.id === "string" &&
    /^[0-9a-f]{16}$/.test(mailbox.id) &&
    (mailbox.kind === "gmail" || mailbox.kind === "icloud" || mailbox.kind === "imap") &&
    isText(mailbox.address) &&
    isText(mailbox.host) &&
    isCount(mailbox.port) &&
    mailbox.port > 0 &&
    mailbox.port < 65_536 &&
    isText(mailbox.user) &&
    isCount(mailbox.windowDays) &&
    isCount(mailbox.connectedAt) &&
    folders !== null &&
    folders.length <= FOLDERS_MAX &&
    folders.every(([folder, cursor]) => isText(folder) && validCursor(cursor)) &&
    Array.isArray(mailbox.skipped) &&
    mailbox.skipped.length <= MAIL_SKIPPED_MAX &&
    mailbox.skipped.every((entry) => isText(entry?.key, KEY_MAX) && typeof entry.reason === "string" && entry.reason.length <= REASON_MAX && isCount(entry.tries))
  );
}

function validSection(value: unknown): value is MailSection {
  const section = value as MailSection | null;
  return typeof section === "object" && section !== null && isCount(section.changedAt) && (section.mailbox === null || validMailbox(section.mailbox));
}

/** The device's copy of what the account says about mail; undefined when it says nothing. */
export function loadMail(account: string): MailSection | undefined {
  try {
    const raw = localStorage.getItem(storageKey(account));
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    return validSection(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function write(account: string, section: MailSection): void {
  try {
    localStorage.setItem(storageKey(account), JSON.stringify(section));
  } catch {
    // Best-effort, as every device-side copy of a setting is.
  }
  mailEvents.dispatchEvent(new Event(MAIL_EVENT));
}

/**
 * Sets the account's mailbox on this device (null disconnects) and tells
 * the sync. The change is stamped later than the word it replaces, also
 * when the clock stands still or runs back, so it wins on every device.
 */
export function saveMail(account: string, mailbox: Mailbox | null, now: number): void {
  const before = loadMail(account);
  write(account, { changedAt: Math.max(now, (before?.changedAt ?? -1) + 1), mailbox });
  settingChanged();
}

/**
 * Takes what the account's settings say about mail. The newer word wins.
 * Returns whether this device knew more (its word is newer, or the
 * settings said nothing and it holds a word), in which case the caller
 * pushes the settings so the account has it again.
 */
export function applyMail(account: string, remote: MailSection | undefined): boolean {
  const local = loadMail(account);
  if (!validSection(remote)) {
    return local !== undefined;
  }
  if (local && local.changedAt >= remote.changedAt) {
    return local.changedAt > remote.changedAt;
  }
  write(account, remote);
  return false;
}

/** Drops the device's copy at sign-out: an address is a fragment of the account. The account's settings keep theirs. */
export function clearMail(account: string): void {
  try {
    localStorage.removeItem(storageKey(account));
  } catch {
    // Best-effort, as above.
  }
}
