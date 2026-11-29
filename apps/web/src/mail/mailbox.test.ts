import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  applyMail,
  clearMail,
  connectMail,
  disconnectMail,
  gmailPreset,
  icloudPreset,
  imapPreset,
  leaseName,
  loadMail,
  mailForSync,
  MAIL_ENDED_MAX,
  MAIL_SKIPPED_MAX,
  MAIL_WINDOW_DAYS,
  mailboxOf,
  saveProgress,
  skipKey,
  withCursor,
  MAIL_TRIES_MAX,
  skippedFull,
  withSkipped,
  withoutSkipped,
  type Mailbox,
  type MailSection,
} from "./mailbox";
import { onSettingChanged } from "../settingsbus";

beforeAll(() => {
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
});

const NOW = Date.UTC(2027, 0, 20, 9);
const account = "owner@example.com";
const INBOX = { uidValidity: 1, newestUid: 9, oldestUid: 1, done: false };

describe("a mailbox, as the account's settings hold it", () => {
  it("a Gmail mailbox uses imap.gmail.com on 993 and the address as the user", () => {
    const mailbox = gmailPreset(" Sam.Rivera@example.com ", NOW);
    expect(mailbox).toMatchObject({
      kind: "gmail",
      address: "Sam.Rivera@example.com",
      host: "imap.gmail.com",
      port: 993,
      user: "Sam.Rivera@example.com",
      windowDays: MAIL_WINDOW_DAYS,
      cursor: {},
      skipped: [],
      connectedAt: NOW,
    });
    expect(MAIL_WINDOW_DAYS).toBe(365);
  });

  it("an iCloud mailbox uses imap.mail.me.com on 993 and the name before the @ as the user", () => {
    expect(icloudPreset("sam.rivera@example.com", NOW)).toMatchObject({
      kind: "icloud",
      address: "sam.rivera@example.com",
      host: "imap.mail.me.com",
      port: 993,
      user: "sam.rivera",
    });
  });

  it("any other mailbox is as the owner stated it", () => {
    expect(imapPreset("sam@example.org", " mail.example.org ", 993, "sam", NOW)).toMatchObject({
      kind: "imap",
      address: "sam@example.org",
      host: "mail.example.org",
      port: 993,
      user: "sam",
    });
  });

  it("each mailbox has an id of its own, which names its lease", () => {
    const one = gmailPreset("sam@example.com", NOW);
    const two = gmailPreset("sam@example.com", NOW);
    expect(one.id).toMatch(/^[0-9a-f]{16}$/);
    expect(two.id).not.toBe(one.id);
    expect(leaseName(one)).toBe(`mail-${one.id}`);
    // The name the server accepts for a lease.
    expect(leaseName(one)).toMatch(/^[a-z0-9-]{8,64}$/);
  });

  it("holds no password: that stays in the device's keychain", () => {
    const fields = Object.keys(gmailPreset("sam@example.com", NOW)).sort();
    expect(fields).toEqual(["address", "connectedAt", "cursor", "host", "id", "kind", "port", "skipped", "user", "windowDays"]);
  });

  it("a folder's cursor is replaced, the other folders' are kept", () => {
    const start = gmailPreset("sam@example.com", NOW);
    const inbox = withCursor(start, "INBOX", { uidValidity: 7, newestUid: 40, oldestUid: 12, done: false });
    const both = withCursor(inbox, "[Gmail]/All Mail", { uidValidity: 9, newestUid: 900, oldestUid: 1, done: true });
    const moved = withCursor(both, "INBOX", { uidValidity: 7, newestUid: 44, oldestUid: 12, done: false });
    expect(moved.cursor).toEqual({
      INBOX: { uidValidity: 7, newestUid: 44, oldestUid: 12, done: false },
      "[Gmail]/All Mail": { uidValidity: 9, newestUid: 900, oldestUid: 1, done: true },
    });
    // The record given is not changed.
    expect(start.cursor).toEqual({});
  });

  it("a message that failed is counted per try, and only the newest fifty are remembered", () => {
    let mailbox = gmailPreset("sam@example.com", NOW);
    // A message is named by its place in the folder the mailbox is fetched from.
    expect(skipKey(7, 12)).toBe("7:12");
    mailbox = withSkipped(mailbox, skipKey(7, 12), "timeout");
    mailbox = withSkipped(mailbox, skipKey(7, 12), "closed");
    expect(mailbox.skipped).toEqual([{ key: "7:12", reason: "closed", tries: 2 }]);
    for (let uid = 100; uid < 100 + MAIL_SKIPPED_MAX + 5; uid++) {
      mailbox = withSkipped(mailbox, skipKey(7, uid), "timeout");
    }
    expect(MAIL_SKIPPED_MAX).toBe(50);
    expect(mailbox.skipped).toHaveLength(MAIL_SKIPPED_MAX);
    expect(mailbox.skipped.at(-1)).toEqual({ key: skipKey(7, 100 + MAIL_SKIPPED_MAX + 4), reason: "timeout", tries: 1 });
    expect(mailbox.skipped.some((entry) => entry.key === "7:12")).toBe(false);
  });

  it("a key longer than the record keeps is cut once, and its tries still add up", () => {
    let mailbox = gmailPreset("sam@example.com", NOW);
    const long = "a-key-that-is-longer-than-the-record-keeps";
    mailbox = withSkipped(mailbox, long, "timeout");
    mailbox = withSkipped(mailbox, long, "timeout");
    expect(mailbox.skipped).toEqual([{ key: long.slice(0, 24), reason: "timeout", tries: 2 }]);
  });

  it("a message can be given up on at once, and one that came through is forgotten", () => {
    let mailbox = gmailPreset("sam@example.com", NOW);
    // Too large to fetch: trying again would not help.
    mailbox = withSkipped(mailbox, skipKey(7, 12), "too-large", 3);
    expect(mailbox.skipped).toEqual([{ key: "7:12", reason: "too-large", tries: 3 }]);
    // The floor never lowers what was counted.
    mailbox = withSkipped(mailbox, skipKey(7, 12), "too-large", 2);
    expect(mailbox.skipped[0]!.tries).toBe(4);
    mailbox = withSkipped(mailbox, skipKey(7, 13), "timeout");
    const without = withoutSkipped(mailbox, skipKey(7, 12));
    expect(without.skipped).toEqual([{ key: "7:13", reason: "timeout", tries: 1 }]);
    // A message that was never listed as failed changes nothing.
    expect(withoutSkipped(without, skipKey(7, 99))).toBe(without);
  });

  it("never forgets a message that was given up on to make room for one that will be tried again", () => {
    let mailbox = gmailPreset("sam@example.com", NOW);
    // Forty given up on, then twenty with one failed try each.
    for (let uid = 1; uid <= 40; uid++) {
      mailbox = withSkipped(mailbox, skipKey(7, uid), "too-large", MAIL_TRIES_MAX);
    }
    for (let uid = 101; uid <= 120; uid++) {
      mailbox = withSkipped(mailbox, skipKey(7, uid), "timeout");
    }
    expect(mailbox.skipped.length).toBe(MAIL_SKIPPED_MAX);
    const givenUp = mailbox.skipped.filter((entry) => entry.tries >= MAIL_TRIES_MAX);
    expect(givenUp.length).toBe(40);
    // The ten oldest that were only waiting for another try made room.
    expect(mailbox.skipped.some((entry) => entry.key === skipKey(7, 101))).toBe(false);
    expect(mailbox.skipped.some((entry) => entry.key === skipKey(7, 120))).toBe(true);
    expect(skippedFull(mailbox)).toBe(false);
    // Fifty given up on: the list is full, and it takes no further one.
    for (let uid = 41; uid <= 50; uid++) {
      mailbox = withSkipped(mailbox, skipKey(7, uid), "too-large", MAIL_TRIES_MAX);
    }
    expect(skippedFull(mailbox)).toBe(true);
    const full = withSkipped(mailbox, skipKey(7, 51), "too-large", MAIL_TRIES_MAX);
    expect(full.skipped).toEqual(mailbox.skipped);
    expect(full.skipped.every((entry) => entry.tries >= MAIL_TRIES_MAX)).toBe(true);
  });

  it("stays small in the settings: under 4 KiB with fifty skipped messages and two folders", () => {
    let mailbox = imapPreset("a-long-address-for-a-person@mail.example.org", "imap.mail.example.org", 993, "a-long-address-for-a-person@mail.example.org", NOW);
    mailbox = withCursor(mailbox, "INBOX", { uidValidity: 4_000_000_000, newestUid: 4_000_000_000, oldestUid: 1, done: false });
    mailbox = withCursor(mailbox, "[Gmail]/All Mail", { uidValidity: 4_000_000_000, newestUid: 4_000_000_000, oldestUid: 1, done: false });
    for (let uid = 0; uid < MAIL_SKIPPED_MAX; uid++) {
      mailbox = withSkipped(mailbox, skipKey(4_000_000_000, 4_000_000_000 - uid), "a reason that is far longer than any reason the loop gives");
    }
    const section: MailSection = { v: 1, changedAt:NOW, mailbox, ended: Array.from({ length: MAIL_ENDED_MAX }, (_, i) => i.toString(16).padStart(16, "0")) };
    expect(JSON.stringify(section).length).toBeLessThan(4096);
  });
});

describe("the device's copy of the mailbox", () => {
  it("is kept per account, and tells the sync when it changes", () => {
    let heard = 0;
    const stop = onSettingChanged(() => {
      heard += 1;
    });
    const mailbox = gmailPreset("sam@example.com", NOW);
    connectMail(account, mailbox, NOW);
    stop();
    expect(heard).toBe(1);
    expect(loadMail(account)).toEqual({ v: 1, changedAt:NOW, mailbox, ended: [] });
    expect(mailboxOf(loadMail(account))).toEqual(mailbox);
    expect(loadMail("other@example.com")).toBeUndefined();
    expect(mailboxOf(undefined)).toBeUndefined();
  });

  it("a mailbox that is not well formed is refused when it is connected", () => {
    expect(() => connectMail(account, icloudPreset("@example.com", NOW), NOW)).toThrow();
    expect(() => connectMail(account, imapPreset("sam@example.org", "", 993, "sam", NOW), NOW)).toThrow();
    expect(() => connectMail(account, imapPreset("sam@example.org", "mail.example.org", 70_000, "sam", NOW), NOW)).toThrow();
    expect(loadMail(account)).toBeUndefined();
  });

  it("each change is later than the one before, also when the clock stands still or runs back", () => {
    const mailbox = gmailPreset("sam@example.com", NOW);
    connectMail(account, mailbox, NOW);
    expect(saveProgress(account, mailbox.id, (held) => withCursor(held, "INBOX", INBOX), NOW)).toBe(true);
    expect(loadMail(account)!.changedAt).toBe(NOW + 1);
    saveProgress(account, mailbox.id, (held) => held, NOW - 60_000);
    expect(loadMail(account)!.changedAt).toBe(NOW + 2);
    expect(mailboxOf(loadMail(account))!.cursor).toEqual({ INBOX });
  });

  it("disconnecting is a word of its own: the mailbox is gone, and the record says which one ended", () => {
    const mailbox = gmailPreset("sam@example.com", NOW);
    connectMail(account, mailbox, NOW);
    disconnectMail(account, NOW + 5_000);
    expect(loadMail(account)).toEqual({ v: 1, changedAt:NOW + 5_000, mailbox: null, ended: [mailbox.id] });
    // Disconnecting again, or with nothing connected, says nothing new.
    let heard = 0;
    const stop = onSettingChanged(() => {
      heard += 1;
    });
    disconnectMail(account, NOW + 6_000);
    disconnectMail("other@example.com", NOW);
    stop();
    expect(heard).toBe(0);
  });

  it("connecting another mailbox ends the one before it", () => {
    const first = gmailPreset("sam@example.com", NOW);
    const second = icloudPreset("sam@example.org", NOW + 1_000);
    connectMail(account, first, NOW);
    connectMail(account, second, NOW + 1_000);
    expect(loadMail(account)).toEqual({ v: 1, changedAt:NOW + 1_000, mailbox: second, ended: [first.id] });
  });

  it("progress is saved only for the mailbox the device still holds: a fetch that outlives a disconnect writes nothing", () => {
    const mailbox = gmailPreset("sam@example.com", NOW);
    connectMail(account, mailbox, NOW);
    disconnectMail(account, NOW + 1_000);
    const before = loadMail(account);
    let heard = 0;
    const stop = onSettingChanged(() => {
      heard += 1;
    });
    expect(saveProgress(account, mailbox.id, (held) => withCursor(held, "INBOX", INBOX), NOW + 2_000)).toBe(false);
    // Nor for another mailbox than the one connected now.
    const next = gmailPreset("sam@example.org", NOW + 3_000);
    connectMail(account, next, NOW + 3_000);
    expect(saveProgress(account, mailbox.id, (held) => withCursor(held, "INBOX", INBOX), NOW + 4_000)).toBe(false);
    stop();
    expect(heard).toBe(1);
    expect(before).toEqual({ v: 1, changedAt:NOW + 1_000, mailbox: null, ended: [mailbox.id] });
    expect(mailboxOf(loadMail(account))).toEqual(next);
  });

  it("sign-out drops the device's copy", () => {
    connectMail(account, gmailPreset("sam@example.com", NOW), NOW);
    clearMail(account);
    expect(loadMail(account)).toBeUndefined();
  });

  it("the store drops it wherever it drops the account's decisions: sign-out, and removing the vault", () => {
    const source = readFileSync(fileURLToPath(new URL("../store.ts", import.meta.url)), "utf8");
    const decisions = source.match(/clearDecisions\(account\);/g) ?? [];
    const both = source.match(/clearDecisions\(account\);\s*clearMail\(account\);/g) ?? [];
    expect(decisions.length).toBeGreaterThan(0);
    expect(both.length).toBe(decisions.length);
    // And wherever the record is dropped, the mailbox is ended on this
    // device first: its session, its lease, its kept password.
    const ended = source.match(/mailWiring\.end\(\)[\s\S]*?clearMail\(account\);/g) ?? [];
    expect(ended.length).toBe(decisions.length);
  });

  it("a copy that cannot be read is no copy", () => {
    localStorage.setItem(`engram-mail:${account}`, "{not json");
    expect(loadMail(account)).toBeUndefined();
    localStorage.setItem(`engram-mail:${account}`, JSON.stringify({ v: 1, changedAt:"soon", mailbox: { id: 7 } }));
    expect(loadMail(account)).toBeUndefined();
  });
});

describe("the mailbox that arrives with the account's settings", () => {
  const mine = gmailPreset("sam@example.com", NOW);
  const section = (changedAt: number, mailbox: Mailbox | null, ended: string[] = []): MailSection => ({ v: 1, changedAt, mailbox, ended });
  const theirs = section(NOW + 10_000, withCursor(mine, "INBOX", INBOX));

  it("the newer word wins: a newer one from the account replaces the device's", () => {
    connectMail(account, mine, NOW);
    expect(applyMail(account, theirs)).toBe(false);
    expect(loadMail(account)).toEqual(theirs);
  });

  it("an older one is left, and the device says it knew more", () => {
    connectMail(account, mine, NOW + 20_000);
    expect(applyMail(account, theirs)).toBe(true);
    expect(loadMail(account)).toEqual(section(NOW + 20_000, mine));
  });

  it("the same word again changes nothing and is not news", () => {
    applyMail(account, theirs);
    expect(applyMail(account, theirs)).toBe(false);
    expect(loadMail(account)).toEqual(theirs);
  });

  it("settings that say nothing about mail (an older build wrote them) leave the mailbox, and it goes back up", () => {
    connectMail(account, mine, NOW);
    expect(applyMail(account, undefined)).toBe(true);
    expect(mailboxOf(loadMail(account))).toEqual(mine);
    // With no mailbox on this device either, there is nothing to send.
    expect(applyMail("other@example.com", undefined)).toBe(false);
  });

  it("a disconnect made elsewhere removes the mailbox here, whatever the two clocks say", () => {
    // This device's clock runs ahead: its word is stamped later than the disconnect.
    connectMail(account, mine, NOW + 60_000);
    expect(applyMail(account, section(NOW + 1, null, [mine.id]))).toBe(true);
    expect(loadMail(account)).toEqual(section(NOW + 60_000, null, [mine.id]));
  });

  it("a cursor saved after another device disconnected the same mailbox does not bring it back", () => {
    // The phone holds the disconnect; the Mac, which had not heard, saved its cursor later.
    applyMail(account, section(NOW + 1_000, null, [mine.id]));
    const stale = section(NOW + 9_000, withCursor(mine, "INBOX", INBOX));
    expect(applyMail(account, stale)).toBe(true);
    expect(loadMail(account)).toEqual(section(NOW + 9_000, null, [mine.id]));
  });

  it("nor does it put the old mailbox back over the one connected since", () => {
    const next = icloudPreset("sam@example.org", NOW + 2_000);
    applyMail(account, section(NOW + 2_000, next, [mine.id]));
    const stale = section(NOW + 9_000, withCursor(mine, "INBOX", INBOX));
    expect(applyMail(account, stale)).toBe(true);
    expect(loadMail(account)).toEqual(section(NOW + 9_000, next, [mine.id]));
    // Seen from the Mac, which held the old mailbox: it takes the new one and has nothing to send.
    localStorage.clear();
    applyMail(account, stale);
    expect(applyMail(account, section(NOW + 9_000, next, [mine.id]))).toBe(false);
    expect(mailboxOf(loadMail(account))).toEqual(next);
  });

  it("two devices that take each other's word end on the same record, in either order", () => {
    const a = section(NOW + 5_000, withCursor(mine, "INBOX", INBOX), ["00000000000000aa"]);
    const b = section(NOW + 5_000, withCursor(mine, "INBOX", { ...INBOX, newestUid: 12 }), ["00000000000000bb"]);
    applyMail(account, a);
    applyMail(account, b);
    const one = loadMail(account);
    localStorage.clear();
    applyMail(account, b);
    applyMail(account, a);
    expect(loadMail(account)).toEqual(one);
    expect(one!.ended).toEqual(["00000000000000aa", "00000000000000bb"]);
    // And taking the result again is not news: no device pushes twice.
    expect(applyMail(account, one)).toBe(false);
  });

  it("a section a newer build wrote is carried as it is, and never judged or pushed over", () => {
    connectMail(account, mine, NOW);
    // A kind and a field this build does not know.
    const newer = { v: 1, changedAt:NOW + 50_000, mailbox: { ...mine, kind: "microsoft", tenant: "common" }, ended: [] } as unknown as MailSection;
    expect(applyMail(account, newer)).toBe(false);
    expect(loadMail(account)).toEqual(newer);
    // This build cannot use it, and writes no progress over it.
    expect(mailboxOf(loadMail(account))).toBeUndefined();
    expect(saveProgress(account, mine.id, (held) => withCursor(held, "INBOX", INBOX), NOW + 60_000)).toBe(false);
    expect(loadMail(account)).toEqual(newer);
  });

  it("a section in a later format is carried whole: kept, sent on with the settings, never merged and never written over", () => {
    connectMail(account, mine, NOW);
    const later = { v: 2, changedAt: NOW - 5_000, mailboxes: [{ id: "one", address: "sam@example.com" }], note: "a shape this build does not know" };
    expect(applyMail(account, later)).toBe(false);
    // This build has no mailbox it can use, and what the settings carry is the later build's word, untouched.
    expect(loadMail(account)).toBeUndefined();
    expect(mailForSync(account)).toEqual(later);
    expect(saveProgress(account, mine.id, (held) => withCursor(held, "INBOX", INBOX), NOW + 60_000)).toBe(false);
    disconnectMail(account, NOW + 70_000);
    expect(() => connectMail(account, gmailPreset("sam@example.org", NOW), NOW + 80_000)).toThrow();
    expect(mailForSync(account)).toEqual(later);
    // Settings from a build that knows only this format arrive: the later word goes back up.
    expect(applyMail(account, section(NOW + 90_000, mine))).toBe(true);
    expect(mailForSync(account)).toEqual(later);
    expect(applyMail(account, undefined)).toBe(true);
  });

  it("a section that cannot be read at all is not this device's to judge: nothing changes, nothing is pushed", () => {
    connectMail(account, mine, NOW);
    for (const broken of [{ v: 1, changedAt:"soon", mailbox: mine }, { v: 1, changedAt:NOW + 1, mailbox: 7 }, "mail", { v: 1, changedAt:NOW + 1, mailbox: { ...mine, note: "x".repeat(8_000) } }]) {
      expect(applyMail(account, broken)).toBe(false);
    }
    expect(loadMail(account)).toEqual(section(NOW, mine));
  });

  it("applying what arrived does not tell the sync to push", () => {
    let heard = 0;
    const stop = onSettingChanged(() => {
      heard += 1;
    });
    applyMail(account, theirs);
    stop();
    expect(heard).toBe(0);
  });
});
