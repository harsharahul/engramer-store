import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { NativeMailError, type MailFolder, type MailListed } from "../native";
import type { ImportReport, Ingested, MailIngest } from "./importer";
import type { MailState } from "./live";
import {
  clearMail,
  connectMail,
  disconnectMail,
  imapPreset,
  loadMail,
  mailboxOf,
  saveProgress,
  type Mailbox,
} from "./mailbox";
import { wireMail } from "./wire";

const NOW = 1_784_256_265_000;
const ACCOUNT = "owner@example.com";
const SECRET = "correct-horse-battery";

beforeAll(() => {
  // The device's storage, which the mailbox record is kept in.
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => void backing.set(key, String(value)),
    removeItem: (key: string) => void backing.delete(key),
    clear: () => backing.clear(),
    key: (index: number) => [...backing.keys()][index] ?? null,
    get length() {
      return backing.size;
    },
  } as Storage;
});

afterEach(() => {
  clearMail(ACCOUNT);
});

function rig() {
  /** Every text any port was handed, to search for what must never be in one. */
  const texts: string[] = [];
  const shell = {
    calls: [] as string[],
    kept: new Map<string, string>(),
    mail: [] as MailListed[],
    async secretStore(id: string, host: string, secret: string) {
      shell.calls.push(`secretStore ${id} ${host}`);
      shell.kept.set(id, secret);
    },
    async secretDelete(id: string) {
      shell.calls.push(`secretDelete ${id}`);
      shell.kept.delete(id);
    },
    async open(mailbox: Mailbox): Promise<MailFolder> {
      shell.calls.push(`open ${mailbox.id}`);
      if (!shell.kept.has(mailbox.id)) {
        throw new NativeMailError("no-secret", "this device keeps no password for the mailbox");
      }
      shell.open_.add(mailbox.id);
      return { name: "INBOX", uidValidity: 7, uidNext: 1 + shell.mail.length, exists: shell.mail.length };
    },
    /** The mailboxes the shell holds a connection for, as the real one does. */
    open_: new Set<string>(),
    watch: async (id: string) => void shell.calls.push(`watch ${id}`),
    async close(id: string) {
      shell.calls.push(`close ${id}`);
      shell.open_.delete(id);
    },
    /** What happens while a session lists new mail, once. */
    duringListNew: undefined as (() => void) | undefined,
    async listNew(id: string, after: number) {
      if (!shell.open_.has(id)) {
        throw new NativeMailError("closed", "the connection to the mail server ended");
      }
      shell.duringListNew?.();
      return shell.mail.filter((message) => message.uid > after);
    },
    olderAsked: [] as { before: number; sinceMs: number }[],
    async listOlder(_id: string, before: number, sinceMs: number) {
      shell.olderAsked.push({ before, sinceMs });
      return shell.mail.filter((message) => message.uid < before).reverse();
    },
    async fetch(_id: string, uid: number, offset: number) {
      const raw = new TextEncoder().encode(`Message-ID: <m${uid}@example.com>\r\n\r\nbody`);
      return raw.slice(offset);
    },
  };
  const library = {
    keys: new Set<string>(),
    folders: [] as string[],
    report: { imported: 0, alreadyPresent: 0, skipped: [], attachments: 0, dates: 0 } as ImportReport,
    make(folderPath: string[]): MailIngest {
      library.folders.push(folderPath.join("/"));
      return {
        report: library.report,
        holds: (key) => library.keys.has(key),
        dates: () => 0,
        async ingest(raw, _origin, name): Promise<Ingested> {
          texts.push(name);
          library.keys.add(/Message-ID: (<[^>]+>)/.exec(new TextDecoder().decode(raw))![1]!);
          library.report.imported++;
          return "stored";
        },
      };
    },
  };
  const state = {
    account: ACCOUNT as string | undefined,
    told: [] as MailState[],
    leases: [] as string[],
    inStep: 0,
    /** Holds a session at the point where the library comes in step. */
    gate: undefined as Promise<void> | undefined,
    locked: false,
    available: true,
  };
  const wiring = wireMail({
    shell,
    available: () => state.available,
    account: () => state.account,
    async inStep() {
      state.inStep++;
      await state.gate;
    },
    ingest: (folderPath) => library.make(folderPath),
    serial: (run) => run(),
    lease: {
      async acquire(name) {
        state.leases.push(`acquire ${name}`);
        return { held: true, until: NOW + 120_000 };
      },
      async release(name) {
        state.leases.push(`release ${name}`);
      },
    },
    activity: {
      begin: (total) => void texts.push(`begin ${total}`),
      update: (done, title) => void texts.push(`update ${done} ${title ?? ""}`),
      finish: (line) => void texts.push(`finish ${line ?? ""}`),
      locked: () => state.locked,
      online: () => true,
    },
    tell: (told) => {
      state.told.push(told);
      texts.push(JSON.stringify(told));
    },
    now: () => NOW,
  });
  const deliver = (count: number) => {
    for (let i = 0; i < count; i++) {
      const uid = shell.mail.length + 1;
      shell.mail.push({
        uid,
        size: `Message-ID: <m${uid}@example.com>\r\n\r\nbody`.length,
        internalDateMs: NOW - 86_400_000,
        messageId: `<m${uid}@example.com>`,
        gmMsgId: null,
      });
    }
  };
  return { shell, library, state, wiring, texts, deliver };
}

const draft = () => imapPreset("sam@example.com", "imap.example.com", 993, "sam", NOW);

describe("wireMail", () => {
  it("connects a mailbox, fetches it, and stores its mail under the mailbox's address", async () => {
    const t = rig();
    t.deliver(2);
    const mailbox = draft();
    const said = await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    expect(said.ok).toBe(true);
    expect(mailboxOf(loadMail(ACCOUNT))?.id).toBe(mailbox.id);
    expect(t.library.keys.size).toBe(2);
    expect(t.library.folders.at(-1)).toBe("Mail/sam@example.com");
    // The library was brought in step with the server before the listing.
    expect(t.state.inStep).toBeGreaterThanOrEqual(1);
    expect(t.state.leases[0]).toBe(`acquire mail-${mailbox.id}`);
    expect(t.state.told.at(-1)?.kind).toBe("idle");
    // The password is in the shell's keeping, and in no text any other part was handed.
    expect(t.shell.kept.get(mailbox.id)).toBe(SECRET);
    for (const text of [...t.texts, ...t.shell.calls, ...t.state.leases, localStorage.getItem(`engram-mail:${ACCOUNT}`) ?? ""]) {
      expect(text).not.toContain(SECRET);
    }
  });

  it("keeps nothing when the login is refused", async () => {
    const t = rig();
    t.shell.open = async () => {
      throw new NativeMailError("login", "the mail server refused the user or the password");
    };
    const said = await t.wiring.connect(draft(), SECRET);
    await t.wiring.settled();
    expect(said).toEqual({ ok: false, state: { kind: "refused", reason: "login" } });
    expect(loadMail(ACCOUNT)).toBeUndefined();
    expect(t.shell.kept.size).toBe(0);
    expect(t.state.leases).toEqual([]);
  });

  it("ends the mailbox at a sign-out: the session stops, the lease is let go, the kept password is deleted", async () => {
    const t = rig();
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    t.shell.calls.length = 0;
    t.state.leases.length = 0;
    await t.wiring.end();
    expect(t.shell.calls).toEqual([`close ${mailbox.id}`, `secretDelete ${mailbox.id}`]);
    expect(t.shell.kept.size).toBe(0);
    expect(t.state.leases).toEqual([`release mail-${mailbox.id}`]);
    expect(t.state.told.at(-1)).toEqual({ kind: "off" });
    // The app drops the device's copy of the record next. With nothing
    // left to end, ending again does nothing.
    clearMail(ACCOUNT);
    await t.wiring.end();
    expect(t.shell.calls.length).toBe(2);
  });

  it("ends a mailbox it never fetched in this run: the app was opened and signed out", async () => {
    const t = rig();
    const mailbox = draft();
    connectMail(ACCOUNT, mailbox, NOW);
    t.shell.kept.set(mailbox.id, SECRET);
    await t.wiring.end();
    expect(t.shell.kept.size).toBe(0);
    expect(t.state.leases).toEqual([`release mail-${mailbox.id}`]);
  });

  it("disconnects: the password, the record and the lease go, and the mail stays", async () => {
    const t = rig();
    t.deliver(2);
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    await t.wiring.disconnect();
    expect(mailboxOf(loadMail(ACCOUNT))).toBeUndefined();
    expect(loadMail(ACCOUNT)?.ended).toEqual([mailbox.id]);
    expect(t.shell.kept.size).toBe(0);
    expect(t.shell.calls).toContain(`close ${mailbox.id}`);
    expect(t.state.leases.at(-1)).toBe(`release mail-${mailbox.id}`);
    expect(t.library.keys.size).toBe(2);
    expect(t.state.told.at(-1)).toEqual({ kind: "off" });
  });

  it("ends here a mailbox that another device disconnected", async () => {
    const t = rig();
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    // The account's settings arrive with the word of the other device.
    disconnectMail(ACCOUNT, NOW + 1);
    await t.wiring.recordChanged();
    expect(t.shell.kept.size).toBe(0);
    expect(t.shell.calls).toContain(`close ${mailbox.id}`);
    expect(t.state.told.at(-1)).toEqual({ kind: "off" });
  });

  it("says that the password is missing for a mailbox that another device connected, and fetches once it is typed", async () => {
    const t = rig();
    t.deliver(1);
    const mailbox = draft();
    connectMail(ACCOUNT, mailbox, NOW);
    await t.wiring.recordChanged();
    await t.wiring.settled();
    expect(t.state.told.at(-1)).toEqual({ kind: "refused", reason: "no-secret" });
    expect(t.library.keys.size).toBe(0);
    // It does not try again by itself.
    const opens = t.shell.calls.filter((call) => call.startsWith("open")).length;
    for (let minute = 0; minute < 40; minute++) {
      t.wiring.tick(mailbox.id);
    }
    t.wiring.changed(mailbox.id);
    await t.wiring.settled();
    expect(t.shell.calls.filter((call) => call.startsWith("open")).length).toBe(opens);
    const said = await t.wiring.retype(SECRET);
    await t.wiring.settled();
    expect(said.ok).toBe(true);
    expect(t.library.keys.size).toBe(1);
    // The record is the same one: nothing was connected anew.
    expect(loadMail(ACCOUNT)?.ended).toEqual([]);
  });

  it("acts on new mail and on ticks for its own mailbox only", async () => {
    const t = rig();
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    const sessions = () => t.state.leases.filter((line) => line.startsWith("acquire")).length;
    const before = sessions();
    t.wiring.changed("ffffffffffffffff");
    for (let minute = 0; minute < 40; minute++) {
      t.wiring.tick("ffffffffffffffff");
    }
    await t.wiring.settled();
    expect(sessions()).toBe(before);
    t.deliver(1);
    t.wiring.changed(mailbox.id);
    await t.wiring.settled();
    expect(sessions()).toBe(before + 1);
    expect(t.library.keys.size).toBe(1);
  });

  it("keeps the lease on each minute tick while a session runs, and waits for that session at a sign-out", async () => {
    const t = rig();
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    const acquires = () => t.state.leases.filter((line) => line.startsWith("acquire")).length;
    let open!: () => void;
    t.state.gate = new Promise<void>((resolve) => (open = resolve));
    t.deliver(1);
    t.wiring.changed(mailbox.id);
    await Promise.resolve();
    const before = acquires();
    t.wiring.tick(mailbox.id);
    expect(acquires()).toBe(before + 1);
    // A tick for another mailbox is not this session's.
    t.wiring.tick("ffffffffffffffff");
    expect(acquires()).toBe(before + 1);
    let ended = false;
    const ending = t.wiring.end().then(() => {
      ended = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ended).toBe(false);
    t.state.gate = undefined;
    open();
    await ending;
    expect(ended).toBe(true);
    // The session that was in hand stored nothing after the sign-out began.
    expect(t.library.keys.size).toBe(0);
  });

  it("fetches a year more of older mail on request: the window moves back and the history opens again", async () => {
    const t = rig();
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    // The history inside the first year is done.
    saveProgress(
      ACCOUNT,
      mailbox.id,
      (held) => ({ ...held, cursor: { INBOX: { uidValidity: 7, newestUid: 40, oldestUid: 9, done: true } } }),
      NOW,
    );
    const sessions = () => t.state.leases.filter((line) => line.startsWith("acquire")).length;
    const before = sessions();
    t.wiring.older();
    await t.wiring.settled();
    const held = mailboxOf(loadMail(ACCOUNT))!;
    expect(held.windowDays).toBe(730);
    expect(sessions()).toBe(before + 1);
    // The history is walked again from the newest message, not only below
    // the old end: a message with an old day and a high UID (mail that was
    // moved into the folder) lay inside the part already walked, and the
    // first window passed it by. What the library holds is only listed.
    expect(t.shell.olderAsked.at(-1)).toEqual({ before: 41, sinceMs: NOW - 730 * 86_400_000 });
    expect(held.cursor.INBOX).toMatchObject({ newestUid: 40, done: true });
  });

  it("keeps a request that is made while a fetch runs: the fetch does not write its older cursor back", async () => {
    const t = rig();
    t.deliver(3);
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    t.wiring.tick(mailbox.id);
    await t.wiring.settled();
    expect(mailboxOf(loadMail(ACCOUNT))!.cursor.INBOX).toEqual({ uidValidity: 7, newestUid: 3, oldestUid: 1, done: true });
    // A new message is fetched, and in the middle of that session the
    // person asks for the skipped messages again.
    t.deliver(1);
    t.shell.duringListNew = () => {
      t.shell.duringListNew = undefined;
      t.wiring.retrySkipped();
    };
    const walksBefore = t.shell.olderAsked.length;
    t.wiring.changed(mailbox.id);
    await t.wiring.settled();
    // The walk that was asked for happened after it: the history was listed again from the top.
    expect(t.shell.olderAsked.slice(walksBefore).some((asked) => asked.before === 4)).toBe(true);
    for (let minute = 0; minute < 3; minute++) {
      t.wiring.tick(mailbox.id);
      await t.wiring.settled();
    }
    expect(mailboxOf(loadMail(ACCOUNT))!.cursor.INBOX).toEqual({ uidValidity: 7, newestUid: 4, oldestUid: 1, done: true });
    expect(t.library.keys.size).toBe(4);
  });

  it("keeps the typed password when the server could not be reached, and removes it when the server refused it", async () => {
    const t = rig();
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    const opened = t.shell.open;
    t.shell.open = async () => {
      throw new NativeMailError("unreachable", "the mail server could not be reached");
    };
    const lost = await t.wiring.retype("another password");
    expect(lost).toMatchObject({ ok: false, state: { kind: "refused", reason: "unreachable" } });
    // Nothing says that the password is wrong: it stays for the next try.
    expect(t.shell.kept.get(mailbox.id)).toBe("another password");
    t.shell.open = async () => {
      throw new NativeMailError("login", "the mail server refused the user or the password");
    };
    const refused = await t.wiring.retype("a wrong password");
    expect(refused).toMatchObject({ ok: false, state: { kind: "refused", reason: "login" } });
    expect(t.shell.kept.has(mailbox.id)).toBe(false);
    t.shell.open = opened;
  });

  it("tries skipped messages again on request: the list is emptied and the history is walked again", async () => {
    const t = rig();
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    saveProgress(
      ACCOUNT,
      mailbox.id,
      (held) => ({
        ...held,
        skipped: [{ key: "7:12", reason: "protocol", tries: 3 }],
        cursor: { INBOX: { uidValidity: 7, newestUid: 40, oldestUid: 9, done: true } },
      }),
      NOW,
    );
    t.wiring.retrySkipped();
    await t.wiring.settled();
    const held = mailboxOf(loadMail(ACCOUNT))!;
    expect(held.skipped).toEqual([]);
    // Everything at or below the newest message was listed again; what the library holds was not fetched.
    expect(t.shell.olderAsked.at(-1)?.before).toBe(41);
    // Dismissing only empties the list.
    saveProgress(ACCOUNT, mailbox.id, (kept) => ({ ...kept, skipped: [{ key: "7:13", reason: "too-large", tries: 3 }] }), NOW);
    const asked = t.shell.olderAsked.length;
    t.wiring.dismissSkipped();
    await t.wiring.settled();
    expect(mailboxOf(loadMail(ACCOUNT))!.skipped).toEqual([]);
    expect(t.shell.olderAsked.length).toBe(asked);
  });

  it("after a sign-out and a sign-in, the first fetch opens a fresh connection and says what it needs", async () => {
    const t = rig();
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    // The sign-out: the shell's connection closes and the password goes.
    await t.wiring.end();
    clearMail(ACCOUNT);
    // The sign-in, in the app's order: the library is ready first, and the
    // account's settings bring the mailbox back a moment later.
    t.wiring.ready();
    await t.wiring.settled();
    connectMail(ACCOUNT, mailbox, NOW);
    await t.wiring.recordChanged();
    await t.wiring.settled();
    // Not "could not be reached": the connection of before is not used again.
    expect(t.state.told.at(-1)).toEqual({ kind: "refused", reason: "no-secret" });
  });

  it("checks by the page's clock while the shell has no connection to tick for, and only then", async () => {
    const t = rig();
    const mailbox = draft();
    let reachable = false;
    const opened = t.shell.open;
    t.shell.open = async (held) => {
      if (!reachable) {
        throw new NativeMailError("unreachable", "the mail server could not be reached");
      }
      return opened(held);
    };
    t.shell.kept.set(mailbox.id, SECRET);
    connectMail(ACCOUNT, mailbox, NOW);
    await t.wiring.recordChanged();
    await t.wiring.settled();
    expect(t.state.told.at(-1)).toEqual({ kind: "refused", reason: "unreachable" });
    // No connection is open, so the shell sends no tick: the page's clock
    // stands in, and the session is tried again by itself.
    reachable = true;
    t.wiring.pageTick();
    await t.wiring.settled();
    expect(t.state.told.at(-1)?.kind).toBe("idle");
    // With a connection watched, the shell's tick counts and the page's is not needed.
    const sessions = () => t.state.leases.filter((line) => line.startsWith("acquire")).length;
    const before = sessions();
    t.wiring.tick(mailbox.id);
    for (let minute = 0; minute < 30; minute++) {
      t.wiring.pageTick();
    }
    await t.wiring.settled();
    expect(sessions()).toBe(before);
  });

  it("does not fetch on a device that cannot read mail, and says so", async () => {
    const t = rig();
    t.state.available = false;
    connectMail(ACCOUNT, draft(), NOW);
    await t.wiring.recordChanged();
    t.wiring.ready();
    await t.wiring.settled();
    expect(t.state.told.at(-1)).toEqual({ kind: "refused", reason: "unavailable" });
    expect(t.shell.calls).toEqual([]);
    expect(t.state.leases).toEqual([]);
  });

  it("waits while the library is not open, and fetches when it is", async () => {
    const t = rig();
    t.deliver(1);
    t.state.locked = true;
    const mailbox = draft();
    await t.wiring.connect(mailbox, SECRET);
    await t.wiring.settled();
    expect(t.state.told.at(-1)).toEqual({ kind: "waiting", reason: "locked" });
    t.state.locked = false;
    t.wiring.ready();
    await t.wiring.settled();
    expect(t.library.keys.size).toBe(1);
  });
});
