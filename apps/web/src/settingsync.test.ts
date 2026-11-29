import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKey, ready, secretBoxOpen } from "@engramer/crypto";

const rig = vi.hoisted(() => ({
  remote: { blob: null as string | null, updatedAt: 0 },
  puts: [] as string[],
}));

vi.mock("./api", () => ({
  api: {
    getSettings: async () => ({ ...rig.remote }),
    putSettings: async (blob: string) => {
      rig.puts.push(blob);
      rig.remote = { blob, updatedAt: rig.remote.updatedAt + 10 };
      return { updatedAt: rig.remote.updatedAt };
    },
  },
}));

import {
  applySettings,
  forgetSettings,
  pullSettings,
  pushSettings,
  settingsEvents,
  snapshotSettings,
  SETTINGS_APPLIED_EVENT,
  type SyncedSettings,
} from "./settingsync";
import { ocrEnabled, setOcrEnabled } from "./intel/ocr";
import { semanticEnabled } from "./intel/semantic";
import { assistantEnabled, setAssistantEnabled } from "./intel/assistant";
import { readingWindowMonths, setReadingWindowMonths } from "./intel/reading";
import { assembleTripsEnabled, setAssembleTripsEnabled } from "./intel/trips";
import { homeCity, openOn, setHomeCity, setOpenOn } from "./timelineprefs";
import { loadPolicy, savePolicy, DEFAULT_POLICY } from "./backuppolicy";

// Prefs live in localStorage; give the node test env one.
beforeAll(async () => {
  await ready();
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => void backing.set(k, String(v)),
    removeItem: (k: string) => void backing.delete(k),
    clear: () => backing.clear(),
    key: (i: number) => [...backing.keys()][i] ?? null,
    get length() {
      return backing.size;
    },
  } as Storage;
});

beforeEach(() => {
  localStorage.clear();
  rig.remote = { blob: null, updatedAt: 0 };
  rig.puts.length = 0;
});

const account = "s@example.com";

/**
 * Preferences lived only in each device's local storage: the same
 * switches had to be flipped on every device, and again whenever iOS
 * evicted the storage. They now follow the account as one sealed blob;
 * the backup on/off switch stays per device, because it is bound to that
 * device's photo-library permission.
 */
describe("settings snapshot and apply", () => {
  it("carries the assistant switch, and an older blob leaves it alone", () => {
    setAssistantEnabled(false);
    const snapshot = snapshotSettings();
    expect(snapshot.assistant).toBe(false);
    localStorage.clear();
    expect(assistantEnabled()).toBe(true);
    applySettings(snapshot);
    expect(assistantEnabled()).toBe(false);
    const older = { ...snapshot } as Partial<SyncedSettings>;
    delete older.assistant;
    setAssistantEnabled(true);
    applySettings(older as SyncedSettings);
    expect(assistantEnabled()).toBe(true);
  });

  it("the reading window follows the account, and an older blob leaves it alone", () => {
    setReadingWindowMonths(6);
    const snapshot = snapshotSettings();
    expect(snapshot.readingWindowMonths).toBe(6);
    localStorage.clear();
    expect(readingWindowMonths()).toBe(12);
    applySettings(snapshot);
    expect(readingWindowMonths()).toBe(6);
    const older = { ...snapshot } as Partial<SyncedSettings>;
    delete older.readingWindowMonths;
    applySettings(older as SyncedSettings);
    expect(readingWindowMonths()).toBe(6);
  });

  it("home city and open on follow the account, and an older blob leaves them alone", () => {
    setHomeCity("Lisbon");
    setOpenOn("files");
    const snapshot = snapshotSettings();
    expect(snapshot).toMatchObject({ homeCity: "Lisbon", openOn: "files" });
    localStorage.clear();
    applySettings(snapshot);
    expect(homeCity()).toBe("Lisbon");
    expect(openOn()).toBe("files");
    const older = { ...snapshot } as Partial<SyncedSettings>;
    delete older.homeCity;
    delete older.openOn;
    applySettings(older as SyncedSettings);
    expect(homeCity()).toBe("Lisbon");
    expect(openOn()).toBe("files");
  });

  it("the assemble switch follows the account, and an older blob leaves it alone", () => {
    expect(assembleTripsEnabled()).toBe(true);
    setAssembleTripsEnabled(false);
    const snapshot = snapshotSettings();
    expect(snapshot.assembleTrips).toBe(false);
    localStorage.clear();
    expect(assembleTripsEnabled()).toBe(true);
    applySettings(snapshot);
    expect(assembleTripsEnabled()).toBe(false);
    const older = { ...snapshot } as Partial<SyncedSettings>;
    delete older.assembleTrips;
    applySettings(older as SyncedSettings);
    expect(assembleTripsEnabled()).toBe(false);
  });

  it("round-trips every synced switch", () => {
    setOcrEnabled(true);
    savePolicy({ ...DEFAULT_POLICY, enabled: true, includeVideos: false, window: "30d" });
    const snapshot = snapshotSettings();
    localStorage.clear();
    expect(ocrEnabled()).toBe(false);
    applySettings(snapshot);
    expect(ocrEnabled()).toBe(true);
    expect(semanticEnabled()).toBe(false);
    expect(loadPolicy().includeVideos).toBe(false);
    expect(loadPolicy().window).toBe("30d");
  });

  it("never touches the device's backup on/off switch", () => {
    savePolicy({ ...DEFAULT_POLICY, enabled: true });
    const remote: SyncedSettings = { ...snapshotSettings(), backup: { ...snapshotSettings().backup } };
    savePolicy({ ...DEFAULT_POLICY, enabled: false });
    applySettings(remote);
    expect(loadPolicy().enabled).toBe(false);
  });
});

describe("pull and push", () => {
  it("seeds an account that has no settings yet from this device, sealed", async () => {
    const key = generateKey();
    setOcrEnabled(true);
    await pullSettings(account, key);
    expect(rig.puts).toHaveLength(1);
    // Sealed, not readable: the blob is exactly a nonce and ciphertext
    // (checking for absent plaintext substrings instead was a flake:
    // random base64 eventually spells any three letters), it opens only
    // under the right key, and what it opens to is the settings.
    const box = JSON.parse(rig.puts[0]!) as { nonce: string; ciphertext: string };
    expect(Object.keys(box).sort()).toEqual(["ciphertext", "nonce"]);
    expect(() => secretBoxOpen(box, generateKey())).toThrow();
    const opened = JSON.parse(
      new TextDecoder().decode(secretBoxOpen(box, key)),
    ) as SyncedSettings;
    expect(opened.ocr).toBe(true);
  });

  it("applies a newer remote blob and remembers how far it read", async () => {
    const key = generateKey();
    setOcrEnabled(true);
    await pushSettings(account, key);
    const pushed = { ...rig.remote };
    setOcrEnabled(false);
    rig.remote = { ...pushed, updatedAt: pushed.updatedAt + 100 };
    await pullSettings(account, key);
    expect(ocrEnabled()).toBe(true);
    // The same blob again changes nothing and re-applies nothing.
    setOcrEnabled(false);
    await pullSettings(account, key);
    expect(ocrEnabled()).toBe(false);
  });

  it("leaves local settings alone when the remote is older than what was read", async () => {
    const key = generateKey();
    await pushSettings(account, key);
    setOcrEnabled(true);
    rig.remote = { ...rig.remote, updatedAt: 0 };
    await pullSettings(account, key);
    expect(ocrEnabled()).toBe(true);
  });

  it("carries the account's decisions and merges them by union, pushing what this device knew more of", async () => {
    const { decide, decided } = await import("./decisions");
    const key = generateKey();
    // Another device dismissed one notice and pushed.
    decide("other-device", "dismissedInsights", ["dup:remote"]);
    rig.remote = {
      blob: JSON.stringify(
        (await import("@engramer/crypto")).secretBoxSeal(
          new TextEncoder().encode(
            JSON.stringify({
              ...snapshotSettings("other-device"),
            }),
          ),
          key,
        ),
      ),
      updatedAt: 50,
    };
    // This device dismissed a different one before hearing about it.
    decide(account, "dismissedInsights", ["dup:local"]);
    rig.puts.length = 0;
    await pullSettings(account, key);
    const mine = decided(account, "dismissedInsights");
    expect(mine.has("dup:remote")).toBe(true);
    expect(mine.has("dup:local")).toBe(true);
    // The union went back up, so the account converges on it.
    expect(rig.puts).toHaveLength(1);
    const pushed = JSON.parse(
      new TextDecoder().decode(secretBoxOpen(JSON.parse(rig.puts[0]!), key)),
    ) as SyncedSettings;
    expect([...(pushed.decisions?.dismissedInsights ?? [])].sort()).toEqual(["dup:local", "dup:remote"]);
    // Pulling the same blob again is quiet.
    await pullSettings(account, key);
    expect(rig.puts).toHaveLength(1);
  });

  /** A settings blob another device pushed, as the server holds it. */
  const sealedBy = async (key: Uint8Array, values: Partial<SyncedSettings>, updatedAt: number) => {
    const { secretBoxSeal } = await import("@engramer/crypto");
    const plain = new TextEncoder().encode(JSON.stringify({ ...snapshotSettings(), ...values }));
    return { blob: JSON.stringify(secretBoxSeal(plain, key)), updatedAt };
  };
  const pushedSettings = (key: Uint8Array, index: number) =>
    JSON.parse(new TextDecoder().decode(secretBoxOpen(JSON.parse(rig.puts[index]!), key))) as SyncedSettings;

  it("carries the account's mailbox, and holds none for a device that has no account in hand", async () => {
    const { gmailPreset, connectMail, loadMail } = await import("./mail/mailbox");
    connectMail(account, gmailPreset("sam@example.com", 1_000), 1_000);
    expect(snapshotSettings(account).mail).toEqual(loadMail(account));
    expect(snapshotSettings().mail).toBeUndefined();
    expect(snapshotSettings("nobody@example.com").mail).toBeUndefined();
  });

  it("brings the account's mailbox and decisions back after a sign-out on this device, and never sends a device without them up", async () => {
    const { gmailPreset, connectMail, clearMail, loadMail } = await import("./mail/mailbox");
    const { clearDecisions, decide, decided } = await import("./decisions");
    const key = generateKey();
    connectMail(account, gmailPreset("sam@example.com", 1_000), 1_000);
    decide(account, "dismissedInsights", ["notice-1"]);
    // This device sends its settings up, and so knows that it has read them.
    await pushSettings(account, key);
    const held = loadMail(account);
    expect(held?.mailbox).toBeDefined();
    // The sign-out drops this device's copies, as the store does.
    clearDecisions(account);
    clearMail(account);
    forgetSettings(account);
    // Signed in again: the account's settings are read again in full.
    await pullSettings(account, key);
    expect(loadMail(account)).toEqual(held);
    expect([...decided(account, "dismissedInsights")]).toEqual(["notice-1"]);
    expect(rig.puts).toHaveLength(1);
  });

  it("the store forgets what it read wherever it drops the device's copies", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(fileURLToPath(new URL("./store.ts", import.meta.url)), "utf8");
    const dropped = source.match(/clearMail\(account\);/g) ?? [];
    const forgotten = source.match(/clearMail\(account\);\s*forgetSettings\(account\);/g) ?? [];
    expect(dropped.length).toBeGreaterThan(0);
    expect(forgotten.length).toBe(dropped.length);
  });

  it("takes a mailbox another device connected, with nothing to send back", async () => {
    const { gmailPreset, loadMail } = await import("./mail/mailbox");
    const key = generateKey();
    const mail = { v: 1, changedAt: 5_000, mailbox: gmailPreset("sam@example.com", 5_000), ended: [] };
    rig.remote = await sealedBy(key, { mail }, 50);
    await pullSettings(account, key);
    expect(loadMail(account)).toEqual(mail);
    expect(rig.puts).toHaveLength(0);
  });

  it("settings an older build wrote, with no word on mail, leave the mailbox, and it goes back up once", async () => {
    const { gmailPreset, connectMail, mailboxOf, loadMail } = await import("./mail/mailbox");
    const key = generateKey();
    const mailbox = gmailPreset("sam@example.com", 1_000);
    connectMail(account, mailbox, 1_000);
    rig.remote = await sealedBy(key, {}, 50);
    await pullSettings(account, key);
    expect(mailboxOf(loadMail(account))).toEqual(mailbox);
    expect(rig.puts).toHaveLength(1);
    expect(pushedSettings(key, 0).mail).toEqual({ v: 1, changedAt: 1_000, mailbox, ended: [] });
    // Pulling what it just pushed is quiet.
    await pullSettings(account, key);
    expect(rig.puts).toHaveLength(1);
  });

  it("a disconnect made on another device removes the mailbox here, and the two end on one word", async () => {
    const { gmailPreset, connectMail, loadMail } = await import("./mail/mailbox");
    const key = generateKey();
    const mailbox = gmailPreset("sam@example.com", 1_000);
    connectMail(account, mailbox, 1_000);
    const disconnect = { v: 1, changedAt: 9_000, mailbox: null, ended: [mailbox.id] };
    rig.remote = await sealedBy(key, { mail: disconnect }, 50);
    await pullSettings(account, key);
    expect(loadMail(account)).toEqual(disconnect);
    expect(rig.puts).toHaveLength(0);
  });

  it("a later format's mail section is sent on with the settings exactly as it arrived", async () => {
    const { connectMail, gmailPreset, loadMail } = await import("./mail/mailbox");
    const key = generateKey();
    connectMail(account, gmailPreset("sam@example.com", 1_000), 1_000);
    const later = { v: 2, changedAt: 500, mailboxes: [{ id: "one" }] };
    rig.remote = await sealedBy(key, { mail: later }, 50);
    await pullSettings(account, key);
    expect(rig.puts).toHaveLength(0);
    expect(loadMail(account)).toBeUndefined();
    // A switch flipped on this device pushes the settings: the section rides along untouched.
    await pushSettings(account, key);
    expect(pushedSettings(key, 0).mail).toEqual(later);
  });

  it("announces an applied change so open views re-read their switches", async () => {
    const key = generateKey();
    setOcrEnabled(true);
    await pushSettings(account, key);
    setOcrEnabled(false);
    rig.remote = { ...rig.remote, updatedAt: rig.remote.updatedAt + 100 };
    let announced = 0;
    const listener = () => announced++;
    settingsEvents.addEventListener(SETTINGS_APPLIED_EVENT, listener);
    await pullSettings(account, key);
    settingsEvents.removeEventListener(SETTINGS_APPLIED_EVENT, listener);
    expect(announced).toBe(1);
  });
});
