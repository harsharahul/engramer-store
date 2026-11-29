import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  applyMail,
  clearMail,
  gmailPreset,
  icloudPreset,
  imapPreset,
  leaseName,
  loadMail,
  MAIL_SKIPPED_MAX,
  MAIL_WINDOW_DAYS,
  saveMail,
  skipKey,
  withCursor,
  withSkipped,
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

  it("stays small in the settings: under 4 KiB with fifty skipped messages and two folders", () => {
    let mailbox = imapPreset("a-long-address-for-a-person@mail.example.org", "imap.mail.example.org", 993, "a-long-address-for-a-person@mail.example.org", NOW);
    mailbox = withCursor(mailbox, "INBOX", { uidValidity: 4_000_000_000, newestUid: 4_000_000_000, oldestUid: 1, done: false });
    mailbox = withCursor(mailbox, "[Gmail]/All Mail", { uidValidity: 4_000_000_000, newestUid: 4_000_000_000, oldestUid: 1, done: false });
    for (let uid = 0; uid < MAIL_SKIPPED_MAX; uid++) {
      mailbox = withSkipped(mailbox, skipKey(4_000_000_000, 4_000_000_000 - uid), "a reason that is far longer than any reason the loop gives");
    }
    const section: MailSection = { changedAt: NOW, mailbox };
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
    saveMail(account, mailbox, NOW);
    stop();
    expect(heard).toBe(1);
    expect(loadMail(account)).toEqual({ changedAt: NOW, mailbox });
    expect(loadMail("other@example.com")).toBeUndefined();
  });

  it("each change is later than the one before, also when the clock stands still or runs back", () => {
    const mailbox = gmailPreset("sam@example.com", NOW);
    saveMail(account, mailbox, NOW);
    saveMail(account, withCursor(mailbox, "INBOX", { uidValidity: 1, newestUid: 2, oldestUid: 1, done: false }), NOW);
    expect(loadMail(account)!.changedAt).toBe(NOW + 1);
    saveMail(account, mailbox, NOW - 60_000);
    expect(loadMail(account)!.changedAt).toBe(NOW + 2);
  });

  it("disconnecting is a word of its own: the mailbox is gone, and the time it was said stays", () => {
    saveMail(account, gmailPreset("sam@example.com", NOW), NOW);
    saveMail(account, null, NOW + 5_000);
    expect(loadMail(account)).toEqual({ changedAt: NOW + 5_000, mailbox: null });
  });

  it("sign-out drops the device's copy", () => {
    saveMail(account, gmailPreset("sam@example.com", NOW), NOW);
    clearMail(account);
    expect(loadMail(account)).toBeUndefined();
  });

  it("the store drops it wherever it drops the account's decisions: sign-out, and removing the vault", () => {
    const source = readFileSync(fileURLToPath(new URL("../store.ts", import.meta.url)), "utf8");
    const decisions = source.match(/clearDecisions\(account\);/g) ?? [];
    const both = source.match(/clearDecisions\(account\);\s*clearMail\(account\);/g) ?? [];
    expect(decisions.length).toBeGreaterThan(0);
    expect(both.length).toBe(decisions.length);
  });

  it("a copy that cannot be read is no copy", () => {
    localStorage.setItem(`engram-mail:${account}`, "{not json");
    expect(loadMail(account)).toBeUndefined();
    localStorage.setItem(`engram-mail:${account}`, JSON.stringify({ changedAt: "soon", mailbox: { id: 7 } }));
    expect(loadMail(account)).toBeUndefined();
  });
});

describe("the mailbox that arrives with the account's settings", () => {
  const mine = gmailPreset("sam@example.com", NOW);
  const theirs: MailSection = { changedAt: NOW + 10_000, mailbox: withCursor(mine, "INBOX", { uidValidity: 1, newestUid: 9, oldestUid: 1, done: false }) };

  it("the newer word wins: a newer one from the account replaces the device's", () => {
    saveMail(account, mine, NOW);
    expect(applyMail(account, theirs)).toBe(false);
    expect(loadMail(account)).toEqual(theirs);
  });

  it("an older one is left, and the device says it knew more", () => {
    saveMail(account, mine, NOW + 20_000);
    expect(applyMail(account, theirs)).toBe(true);
    expect(loadMail(account)!.changedAt).toBe(NOW + 20_000);
  });

  it("the same word again changes nothing and is not news", () => {
    applyMail(account, theirs);
    expect(applyMail(account, theirs)).toBe(false);
    expect(loadMail(account)).toEqual(theirs);
  });

  it("settings that say nothing about mail (an older build wrote them) leave the mailbox, and it goes back up", () => {
    saveMail(account, mine, NOW);
    expect(applyMail(account, undefined)).toBe(true);
    expect(loadMail(account)!.mailbox).toEqual(mine);
    // With no mailbox on this device either, there is nothing to send.
    expect(applyMail("other@example.com", undefined)).toBe(false);
  });

  it("a disconnect said later than the device's mailbox removes it; one said earlier does not", () => {
    saveMail(account, mine, NOW);
    expect(applyMail(account, { changedAt: NOW + 1, mailbox: null })).toBe(false);
    expect(loadMail(account)).toEqual({ changedAt: NOW + 1, mailbox: null });
    saveMail(account, mine, NOW + 5_000);
    expect(applyMail(account, { changedAt: NOW + 1, mailbox: null })).toBe(true);
    expect(loadMail(account)!.mailbox).toEqual(mine);
  });

  it("a mailbox that is not well formed is not taken", () => {
    saveMail(account, mine, NOW);
    const broken = { changedAt: NOW + 50_000, mailbox: { ...mine, port: "993", host: 7 } } as unknown as MailSection;
    expect(applyMail(account, broken)).toBe(true);
    expect(loadMail(account)!.mailbox).toEqual(mine);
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
