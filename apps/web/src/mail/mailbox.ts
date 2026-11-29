/**
 * The mailbox an account fetches mail from, as the account's settings
 * hold it.
 *
 * The record says where the mail is (server, port, user) and how far the
 * fetch has come (a cursor per folder, and the messages that failed). It
 * rides the account's sealed settings, so every device knows which mailbox
 * is connected and a fetching device resumes where the last one stopped.
 *
 * It holds no password. The account keeps the password as an item of its
 * own, sealed with the account's key (secret.ts); a device's keychain holds
 * a copy under the mailbox's id.
 *
 * Two devices may each hold a word on the mailbox. They merge the same
 * way on every device, in either order:
 * - A mailbox that was disconnected is named in `ended`, and no record of
 *   it comes back, whatever the clocks say. So a device that was still
 *   fetching when another one disconnected cannot undo the disconnect.
 * - Among the records still alive, the newer one wins.
 * Settings that say nothing about mail were written by a build from before
 * mail: they leave the record alone, and the device sends it back up. A
 * record a newer build wrote is carried as it is, and used only where this
 * build can read it. A section in a later format (`v` above 1) is carried
 * whole: kept, sent on, never merged and never written over.
 */

import { settingChanged } from "../settingsbus";
import { clearCached } from "./secret";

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

/** What the settings say about mail. */
export interface MailSection {
  /** The format. A build carries a later one whole and does not read it. */
  v: 1;
  /** When the newest word in it was said. */
  changedAt: number;
  /** The connected mailbox, or none. */
  mailbox: Mailbox | null;
  /** The ids of mailboxes that were disconnected: at most `MAIL_ENDED_MAX`, in order. */
  ended: string[];
}

/** The first fetch takes the last year; "Fetch older mail" moves it back. */
export const MAIL_WINDOW_DAYS = 365;
export const MAIL_SKIPPED_MAX = 50;
/** After this many failed tries a message is given up on, and shown as skipped. */
export const MAIL_TRIES_MAX = 3;
export const MAIL_ENDED_MAX = 8;
const REASON_MAX = 12;
const KEY_MAX = 24;
const TEXT_MAX = 254;
const ID_MAX = 64;
const FOLDERS_MAX = 8;
/** A section larger than this is nobody's mailbox record. */
const SECTION_MAX = 6_000;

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
export function leaseName(mailbox: Pick<Mailbox, "id">): string {
  return `mail-${mailbox.id}`;
}

export function withCursor(mailbox: Mailbox, folder: string, cursor: Cursor): Mailbox {
  return { ...mailbox, cursor: { ...mailbox.cursor, [folder]: cursor } };
}

/** How a message that failed is named: by its place in the folder the mailbox is fetched from. */
export function skipKey(uidValidity: number, uid: number): string {
  return `${uidValidity}:${uid}`;
}

/**
 * Notes one more failed try for a message; the newest `MAIL_SKIPPED_MAX`
 * are remembered. `atLeast` counts it as that many tries at once, for a
 * message that another try would not help.
 */
export function withSkipped(mailbox: Mailbox, key: string, reason: string, atLeast = 0): Mailbox {
  // Cut once, so a long key still finds its own entry.
  const kept = key.slice(0, KEY_MAX);
  const before = mailbox.skipped.find((entry) => entry.key === kept);
  const tries = Math.max((before?.tries ?? 0) + 1, atLeast);
  const entry: Skipped = { key: kept, reason: reason.slice(0, REASON_MAX), tries };
  const all = [...mailbox.skipped.filter((other) => other.key !== kept), entry];
  if (all.length <= MAIL_SKIPPED_MAX) {
    return { ...mailbox, skipped: all };
  }
  // Room is made by the oldest message that only waits for another try:
  // its count starts again. A message that was given up on is never
  // forgotten, so a list full of them takes no further one.
  const waiting = all.findIndex((other) => other.tries < MAIL_TRIES_MAX);
  if (waiting === -1) {
    return mailbox;
  }
  return { ...mailbox, skipped: all.filter((_, index) => index !== waiting) };
}

/** Whether the list holds as many given-up messages as it can: no further one can be given up on. */
export function skippedFull(mailbox: Mailbox): boolean {
  return mailbox.skipped.filter((entry) => entry.tries >= MAIL_TRIES_MAX).length >= MAIL_SKIPPED_MAX;
}

/** Forgets a message's failed tries: it came through. The same record when there were none. */
export function withoutSkipped(mailbox: Mailbox, key: string): Mailbox {
  const kept = key.slice(0, KEY_MAX);
  if (!mailbox.skipped.some((entry) => entry.key === kept)) {
    return mailbox;
  }
  return { ...mailbox, skipped: mailbox.skipped.filter((entry) => entry.key !== kept) };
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

/** A mailbox this build can connect to and fetch. */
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

/**
 * Reads a section as far as the merge needs it: its time, the id of its
 * mailbox, the ids that ended. What else the mailbox holds is left as it
 * is, so a record a newer build wrote passes through this one unchanged.
 */
function readSection(value: unknown): MailSection | undefined {
  const section = value as Partial<MailSection> | null;
  if (typeof section !== "object" || section === null || section.v !== 1 || !isCount(section.changedAt)) {
    return undefined;
  }
  const mailbox = section.mailbox as Mailbox | null | undefined;
  const named = mailbox === null || (typeof mailbox === "object" && isText(mailbox.id, ID_MAX));
  const ended = section.ended ?? [];
  if (!named || !Array.isArray(ended) || ended.length > MAIL_ENDED_MAX || !ended.every((id) => isText(id, ID_MAX))) {
    return undefined;
  }
  try {
    if (JSON.stringify(section).length > SECTION_MAX) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return { v: 1, changedAt: section.changedAt, mailbox: mailbox as Mailbox | null, ended: [...ended] };
}

/** A section in a format later than this build's: carried whole, never read. */
function isLater(value: unknown): boolean {
  const section = value as { v?: unknown } | null;
  if (typeof section !== "object" || section === null || typeof section.v !== "number" || !(section.v > 1)) {
    return false;
  }
  try {
    return JSON.stringify(section).length <= SECTION_MAX;
  } catch {
    return false;
  }
}

/** The connected mailbox, where this build can use it. */
export function mailboxOf(section: MailSection | undefined): Mailbox | undefined {
  return section && validMailbox(section.mailbox) ? section.mailbox : undefined;
}

function stored(account: string): unknown {
  try {
    const raw = localStorage.getItem(storageKey(account));
    return raw ? (JSON.parse(raw) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

/** The device's copy of what the account says about mail, where this build can read it; undefined when it says nothing. */
export function loadMail(account: string): MailSection | undefined {
  return readSection(stored(account));
}

/**
 * What the device's settings carry about mail to the account: its record,
 * or a later format's section exactly as it arrived. Undefined when the
 * device holds no word.
 */
export function mailForSync(account: string): unknown {
  const held = stored(account);
  return isLater(held) ? held : readSection(held);
}

function write(account: string, section: unknown): void {
  try {
    localStorage.setItem(storageKey(account), JSON.stringify(section));
  } catch {
    // Best-effort, as every device-side copy of a setting is.
  }
  mailEvents.dispatchEvent(new Event(MAIL_EVENT));
}

/** A time later than the word it replaces, also when the clock stands still or runs back. */
function later(now: number, before: MailSection | undefined): number {
  return Math.max(now, (before?.changedAt ?? -1) + 1);
}

/** The newest `MAIL_ENDED_MAX` ended ids, in one order on every device. */
function endedOf(...lists: readonly string[][]): string[] {
  return [...new Set(lists.flat())].sort().slice(-MAIL_ENDED_MAX);
}

/**
 * Connects a mailbox for the account on this device and tells the sync.
 * The mailbox connected before, if another, ends. Throws for a record
 * this build could not fetch (an empty host or user, a port out of range).
 */
export function connectMail(account: string, mailbox: Mailbox, now: number): void {
  if (!validMailbox(mailbox)) {
    throw new Error("the mailbox is not well formed");
  }
  if (isLater(stored(account))) {
    throw new Error("the account's mail was set up by a newer version of the app");
  }
  const before = loadMail(account);
  const replaced = before?.mailbox && before.mailbox.id !== mailbox.id ? [before.mailbox.id] : [];
  const section: MailSection = { v: 1, changedAt: later(now, before), mailbox, ended: endedOf(before?.ended ?? [], replaced) };
  write(account, section);
  settingChanged();
}

/** Disconnects the account's mailbox and tells the sync. The mail already kept stays. */
export function disconnectMail(account: string, now: number): void {
  const before = loadMail(account);
  if (!before?.mailbox) {
    return;
  }
  const section: MailSection = { v: 1, changedAt: later(now, before), mailbox: null, ended: endedOf(before.ended, [before.mailbox.id]) };
  write(account, section);
  settingChanged();
}

/**
 * Saves a fetch's progress (a cursor, a message that failed) and tells the
 * sync. Only for the mailbox the device still holds: a fetch that outlives
 * a disconnect, or the connecting of another mailbox, writes nothing and
 * learns so from the answer.
 */
export function saveProgress(account: string, id: string, change: (mailbox: Mailbox) => Mailbox, now: number): boolean {
  const before = loadMail(account);
  const held = mailboxOf(before);
  if (!before || !held || held.id !== id) {
    return false;
  }
  const changed = change(held);
  if (!validMailbox(changed) || changed.id !== id) {
    return false;
  }
  const section: MailSection = { v: 1, changedAt: later(now, before), mailbox: changed, ended: before.ended };
  write(account, section);
  settingChanged();
  return true;
}

/** Two words on the account's mailbox as one, the same in either order. */
function merged(a: MailSection, b: MailSection): MailSection {
  const ended = endedOf(a.ended, b.ended);
  const alive = [a, b].filter((section) => section.mailbox !== null && !ended.includes(section.mailbox.id));
  // The newer record wins; two said at one instant are told apart by their text.
  alive.sort((x, y) => y.changedAt - x.changedAt || (JSON.stringify(x.mailbox) < JSON.stringify(y.mailbox) ? 1 : -1));
  return { v: 1, changedAt: Math.max(a.changedAt, b.changedAt), mailbox: alive[0]?.mailbox ?? null, ended };
}

/**
 * Takes what the account's settings say about mail and merges it with the
 * device's word. Returns whether the device knew more than the settings
 * said, in which case the caller pushes so the account has it again.
 *
 * Settings with no word on mail leave the device's record. A section in a
 * later format is kept whole in place of the device's own word, and a
 * device that holds one sends it back over an older format's. A section
 * this build cannot read at all is not its to judge: nothing changes and
 * nothing is pushed. So two builds never push over each other in turns.
 */
export function applyMail(account: string, remote: unknown): boolean {
  const held = stored(account);
  if (remote === undefined) {
    return mailForSync(account) !== undefined;
  }
  if (isLater(remote)) {
    if (JSON.stringify(held) !== JSON.stringify(remote)) {
      write(account, remote);
    }
    return false;
  }
  const theirs = readSection(remote);
  if (!theirs) {
    return false;
  }
  if (isLater(held)) {
    return true;
  }
  const local = readSection(held);
  const result = local ? merged(local, theirs) : theirs;
  const text = JSON.stringify(result);
  if (!local || text !== JSON.stringify(local)) {
    write(account, result);
  }
  return text !== JSON.stringify(theirs);
}

/**
 * Drops the device's copy at sign-out: an address is a fragment of the
 * account. The note of which password the keychain held goes with it. The
 * account's settings and its password keep theirs.
 */
export function clearMail(account: string): void {
  try {
    localStorage.removeItem(storageKey(account));
  } catch {
    // Best-effort, as above.
  }
  clearCached(account);
}
