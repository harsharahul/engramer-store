/**
 * Preferences that follow the account.
 *
 * Every switch here used to live only in a device's local storage: the
 * same toggles had to be flipped on every device, and again whenever iOS
 * decided to evict the storage. They now travel as ONE blob, sealed on
 * the client with the master key; the server stores and stamps it and can
 * read nothing.
 *
 * Deliberately per-device, never synced: the backup on/off switch (bound
 * to that device's photo-library permission), the failure memories and
 * the upload ledger (per-device by design), and the theme.
 *
 * Conflict rule: last write wins for the switches, ordered by the
 * server's stamp. A device applies a remote blob only when the stamp is
 * beyond what it has already seen, so applying is idempotent and a
 * device's own push never bounces back onto it. The account's decisions
 * (see decisions.ts) are the exception: they merge by union, and a
 * device that knew more pushes the union straight back.
 */

import { secretBoxOpen, secretBoxSeal, utf8Encode, type SecretBox } from "@engramer/crypto";
import { api } from "./api";
import { autoBackfillEnabled, setAutoBackfillEnabled } from "./backfill";
import { loadPolicy, savePolicy, type BackupWindow } from "./backuppolicy";
import { applyDecisions, loadDecisions, type Decisions } from "./decisions";
import { diag } from "./diag";
import { assistantEnabled, setAssistantEnabled } from "./intel/assistant";
import { entitiesEnabled, setEntitiesEnabled } from "./intel/entities";
import { ocrEnabled, setOcrEnabled } from "./intel/ocr";
import { factsEnabled, setFactsEnabled } from "./intel/scan";
import { semanticEnabled, setSemanticEnabled } from "./intel/semantic";
import { idleLockMinutes, setIdleLockMinutes } from "./idlelock";
import { mergePins, pinnedKeys } from "./keypins";
import { applyMail, mailForSync } from "./mail/mailbox";
import { onSettingChanged } from "./settingsbus";
import { readingWindowMonths, setReadingWindowMonths } from "./intel/reading";
import { assembleTripsEnabled, setAssembleTripsEnabled } from "./intel/trips";
import { homeCity, openOn, setHomeCity, setOpenOn, type OpenOn } from "./timelineprefs";

export interface SyncedSettings {
  version: 1;
  ocr: boolean;
  semantic: boolean;
  facts: boolean;
  entities: boolean;
  autoFill: boolean;
  backup: {
    window: BackupWindow;
    windowAnchorMs?: number;
    includeVideos: boolean;
    includeScreenshots: boolean;
    wifiOnly: boolean;
  };
  /** Lock after this many quiet minutes; 0 or absent means off. */
  idleLockMinutes?: number;
  /** The on-device assistant's switch; absent means the blob predates it. */
  assistant?: boolean;
  /** Months of mail the model reads; absent means the blob predates it. */
  readingWindowMonths?: number;
  /** Whether trips in booking data assemble themselves; absent means the blob predates it. */
  assembleTrips?: boolean;
  /** The home city the Timeline speaks for; "" means use the guess. Absent means the blob predates it. */
  homeCity?: string;
  /** Where the app opens; absent means the blob predates it. */
  openOn?: OpenOn;
  /** The account public key last released to, per email address. */
  contacts?: Record<string, string>;
  /** What the user decided about the library: dismissed notices and
   * trips, notices read, recent searches. Merged by union, never
   * overwritten; absent means the blob predates them. */
  decisions?: Decisions;
  /** What the account says about its mailbox: a `MailSection`
   * (mail/mailbox.ts, which owns its merge), or a later format's section
   * carried whole. It holds no password. Absent means the blob predates
   * mail, or a build from before mail wrote it. */
  mail?: unknown;
}

/** Fires after a remote blob is applied, so open views re-read the
 * switches they hold in state. Its own target rather than `window`: the
 * test environment has no window, and nothing else needs to overhear. */
export const SETTINGS_APPLIED_EVENT = "engram-settings-applied";
export const settingsEvents = new EventTarget();

function markKey(account: string): string {
  return `engram-settings-rev:${account}`;
}

function readMark(account: string): number {
  try {
    return Number(localStorage.getItem(markKey(account)) ?? 0) || 0;
  } catch {
    return 0;
  }
}

/**
 * Forgets how far this device has read the account's settings. Called
 * wherever the device's copies of them (the decisions, the mailbox) are
 * dropped, at a sign-out and when the vault is removed: the next pull then
 * reads the account's settings again in full. Without this, the pull after
 * the next sign-in skipped a blob the device had read before, the device
 * stayed without its copies, and its next push wrote the account's
 * settings without them.
 */
export function forgetSettings(account: string): void {
  try {
    localStorage.removeItem(markKey(account));
  } catch {
    // Best-effort, as the mark itself is.
  }
}

function writeMark(account: string, updatedAt: number): void {
  try {
    localStorage.setItem(markKey(account), String(updatedAt));
  } catch {
    // Best-effort: without the mark the next pull re-applies, harmlessly.
  }
}

/** This device's switches, plus the account's decisions and its mailbox
 * when the account is known (a snapshot taken without one carries
 * neither, so it can never wipe them). */
export function snapshotSettings(account?: string): SyncedSettings {
  const policy = loadPolicy();
  const mail = account ? mailForSync(account) : undefined;
  return {
    ...(account ? { decisions: loadDecisions(account) } : {}),
    ...(mail !== undefined ? { mail } : {}),
    version: 1,
    ocr: ocrEnabled(),
    semantic: semanticEnabled(),
    facts: factsEnabled(),
    entities: entitiesEnabled(),
    autoFill: autoBackfillEnabled(),
    backup: {
      window: policy.window,
      ...(policy.windowAnchorMs !== undefined ? { windowAnchorMs: policy.windowAnchorMs } : {}),
      includeVideos: policy.includeVideos,
      includeScreenshots: policy.includeScreenshots,
      wifiOnly: policy.wifiOnly,
    },
    idleLockMinutes: idleLockMinutes(),
    assistant: assistantEnabled(),
    readingWindowMonths: readingWindowMonths(),
    assembleTrips: assembleTripsEnabled(),
    homeCity: homeCity() ?? "",
    openOn: openOn(),
    contacts: pinnedKeys(),
  };
}

/** True while a remote blob is being written into the local setters, so
 * their announcements do not echo straight back as a push. */
let applying = false;

/**
 * Writes a remote blob into the local setters. Returns whether this
 * device held decisions the blob lacked, or a newer word on the mailbox,
 * in which case the caller pushes so the account converges on it.
 */
export function applySettings(values: SyncedSettings, account?: string): boolean {
  let knewMore = false;
  applying = true;
  try {
    applyInner(values);
    if (account) {
      knewMore = applyDecisions(account, values.decisions);
      knewMore = applyMail(account, values.mail) || knewMore;
    }
  } finally {
    applying = false;
  }
  settingsEvents.dispatchEvent(new Event(SETTINGS_APPLIED_EVENT));
  return knewMore;
}

function applyInner(values: SyncedSettings): void {
  setOcrEnabled(values.ocr);
  setSemanticEnabled(values.semantic);
  setFactsEnabled(values.facts);
  setEntitiesEnabled(values.entities);
  setAutoBackfillEnabled(values.autoFill);
  const local = loadPolicy();
  savePolicy({
    ...local,
    // The on/off switch is this device's own; only the knobs travel.
    window: values.backup.window,
    ...(values.backup.windowAnchorMs !== undefined
      ? { windowAnchorMs: values.backup.windowAnchorMs }
      : {}),
    includeVideos: values.backup.includeVideos,
    includeScreenshots: values.backup.includeScreenshots,
    wifiOnly: values.backup.wifiOnly,
  });
  // Fields a device from before they existed never writes: absent means
  // "no word on it", not "off", so such a blob leaves the local value be.
  if (values.idleLockMinutes !== undefined) {
    setIdleLockMinutes(values.idleLockMinutes);
  }
  if (values.assistant !== undefined) {
    setAssistantEnabled(values.assistant);
  }
  if (values.readingWindowMonths !== undefined) {
    setReadingWindowMonths(values.readingWindowMonths);
  }
  if (values.assembleTrips !== undefined) {
    setAssembleTripsEnabled(values.assembleTrips);
  }
  if (values.homeCity !== undefined) {
    setHomeCity(values.homeCity);
  }
  if (values.openOn !== undefined) {
    setOpenOn(values.openOn);
  }
  mergePins(values.contacts);
}

function seal(values: SyncedSettings, masterKey: Uint8Array): string {
  return JSON.stringify(secretBoxSeal(utf8Encode(JSON.stringify(values)), masterKey));
}

function open(blob: string, masterKey: Uint8Array): SyncedSettings | null {
  try {
    const box = JSON.parse(blob) as SecretBox;
    const bytes = secretBoxOpen(box, masterKey);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as SyncedSettings;
    return parsed && parsed.version === 1 ? parsed : null;
  } catch {
    // A blob from a future version, or a foreign key: leave local alone.
    return null;
  }
}

/** Pushes this device's switches; the account's newest word is now ours. */
export async function pushSettings(account: string, masterKey: Uint8Array): Promise<void> {
  const { updatedAt } = await api.putSettings(seal(snapshotSettings(account), masterKey));
  writeMark(account, updatedAt);
}

/**
 * Fetches the account's settings and applies them when they are newer
 * than what this device has seen. An account with none yet is seeded
 * from this device, so the first device's choices become the account's.
 */
export async function pullSettings(account: string, masterKey: Uint8Array): Promise<void> {
  const remote = await api.getSettings();
  if (remote.updatedAt === 0 || remote.blob === null) {
    await pushSettings(account, masterKey);
    return;
  }
  if (remote.updatedAt <= readMark(account)) {
    return;
  }
  const values = open(remote.blob, masterKey);
  if (!values) {
    diag("settings", "the account blob is unreadable here; keeping local switches");
    return;
  }
  const knewMore = applySettings(values, account);
  writeMark(account, remote.updatedAt);
  if (knewMore) {
    // Decisions merge by union: what this device knew and the account
    // did not goes back up, so every device ends on the same record.
    await pushSettings(account, masterKey);
  }
}

/** How long a flurry of toggle flips coalesces before one push. */
const PUSH_DEBOUNCE_MS = 1_500;

let installed = false;

/**
 * Wires the setters' announcements to a debounced push. `session` is
 * read per change, so sign-out simply stops the pushes.
 */
export function installSettingsSync(
  session: () => { email: string; masterKey: Uint8Array } | null,
): void {
  if (installed) {
    return;
  }
  installed = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  onSettingChanged(() => {
    if (applying) {
      return;
    }
    const live = session();
    if (!live) {
      return;
    }
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      const current = session();
      if (current) {
        void pushSettings(current.email, current.masterKey).catch(() => {
          // Offline now; the next pull-or-toggle tries again.
        });
      }
    }, PUSH_DEBOUNCE_MS);
  });
}
