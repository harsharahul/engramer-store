import { describe, expect, it } from "vitest";
import { NativeMailError, type MailFolder, type MailListed } from "../native";
import type { ImportReport, Ingested, MailIngest, MessageOrigin } from "./importer";
import { MESSAGE_MAX } from "./importer";
import { OldServer } from "./lease";
import {
  CHECK_EVERY_TICKS,
  connectMailbox,
  endMailbox,
  fetchRun,
  MAIL_RANGE,
  mailScheduler,
  runMailSession,
  shellTransport,
  THROTTLE_WAIT_MS,
  type MailNative,
  type MailState,
  type MailTransport,
  type RunPort,
  type SessionCounts,
  type SessionEnd,
} from "./live";
import { icloudPreset, imapPreset, skipKey, withSkipped, type Mailbox } from "./mailbox";
import { fetchedLine } from "./states";
import { SESSION_MAX, TRIES_MAX } from "./worklist";

const NOW = 1_784_256_265_000;
const DAY = 86_400_000;
const SECRET = "correct-horse-battery";

/** A message of `bytes` bytes that states its Message-ID. */
function message(uid: number, bytes = 300): Uint8Array {
  const raw = new Uint8Array(bytes).fill(120);
  raw.set(new TextEncoder().encode(`Message-ID: <m${uid}@example.com>\r\nSubject: Message ${uid}\r\n\r\n`));
  return raw;
}

/** A mailbox on a server, as the session sees it through the transport. */
class FakeServer implements MailTransport {
  uidValidity = 7;
  uidNext = 1;
  mail = new Map<number, { bytes: Uint8Array; at: number; size: number; id: string | null }>();
  calls: string[] = [];
  /** Set by a dropped connection: every step fails until the mailbox is opened again. */
  dead = false;
  /** What a step fails with, if it does. */
  fail: (step: string, uid: number, offset: number) => NativeMailError | undefined = () => undefined;

  deliver(count: number, at = NOW - DAY, bytes = 300): number[] {
    return Array.from({ length: count }, () => {
      const uid = this.uidNext++;
      this.mail.set(uid, { bytes: message(uid, bytes), at, size: bytes, id: `<m${uid}@example.com>` });
      return uid;
    });
  }

  private step(step: string, uid = 0, offset = 0): void {
    this.calls.push(uid ? `${step} ${uid} ${offset}` : step);
    const failure = this.dead ? new NativeMailError("closed", "the connection ended") : this.fail(step, uid, offset);
    if (failure) {
      this.dead ||= failure.code === "closed" || failure.code === "timeout";
      throw failure;
    }
  }

  private listed(uid: number): MailListed {
    const held = this.mail.get(uid)!;
    return { uid, size: held.size, internalDateMs: held.at, messageId: held.id, gmMsgId: null };
  }

  async open(): Promise<MailFolder> {
    this.dead = false;
    this.step("open");
    return { name: "INBOX", uidValidity: this.uidValidity, uidNext: this.uidNext, exists: this.mail.size };
  }

  async listNew(after: number, limit: number): Promise<MailListed[]> {
    this.step("listNew");
    const uids = [...this.mail.keys()].filter((uid) => uid > after).sort((a, b) => a - b);
    return uids.slice(0, limit).map((uid) => this.listed(uid));
  }

  async listOlder(before: number, sinceMs: number, limit: number): Promise<MailListed[]> {
    this.step("listOlder");
    const uids = [...this.mail.keys()]
      .filter((uid) => uid < before && this.mail.get(uid)!.at >= sinceMs)
      .sort((a, b) => b - a);
    return uids.slice(0, limit).map((uid) => this.listed(uid));
  }

  async fetch(uid: number, offset: number, len: number): Promise<Uint8Array> {
    this.step("fetch", uid, offset);
    const held = this.mail.get(uid);
    if (!held) {
      throw new NativeMailError("no-message", "the folder no longer holds the message");
    }
    return held.bytes.slice(offset, offset + len);
  }

  async close(): Promise<void> {
    this.calls.push("close");
  }

  fetched(): number[] {
    return this.calls.filter((call) => call.startsWith("fetch ")).map((call) => Number(call.split(" ")[1]));
  }
}

/** The library, as the session sees it through the ingest path. */
class FakeLibrary implements MailIngest {
  keys = new Set<string>();
  stored: { key: string; bytes: number; origin: MessageOrigin }[] = [];
  report: ImportReport = { imported: 0, alreadyPresent: 0, skipped: [], attachments: 0, dates: 0 };
  /** Answers to give for a message, in order, before the usual one. */
  scripted = new Map<string, { said: Ingested; reason?: string }[]>();
  /** Messages that handing in fails for outright. */
  throws = new Set<string>();

  holds(key: string): boolean {
    return this.keys.has(key);
  }

  dates(): number {
    return 0;
  }

  async ingest(raw: Uint8Array, origin: MessageOrigin, name: string): Promise<Ingested> {
    const head = new TextDecoder().decode(raw.subarray(0, 120));
    const key = /Message-ID: (<[^>]+>)/.exec(head)?.[1] ?? `nomid:${raw.length}`;
    if (this.throws.has(key)) {
      throw new Error("the message could not be taken apart");
    }
    const scripted = this.scripted.get(key)?.shift();
    if (scripted?.said === "skipped" || scripted?.said === "unstored") {
      this.report.skipped.push({ name, reason: scripted.reason ?? "not an email" });
      return scripted.said;
    }
    if (this.keys.has(key)) {
      this.report.alreadyPresent++;
      return scripted?.said ?? "present";
    }
    this.keys.add(key);
    this.stored.push({ key, bytes: raw.length, origin });
    this.report.imported++;
    return scripted?.said ?? "stored";
  }
}

function setup(mailbox: Mailbox | undefined = imapPreset("sam@example.com", "imap.example.com", 993, "sam", NOW)) {
  const server = new FakeServer();
  const library = new FakeLibrary();
  const controller = new AbortController();
  const clock = { now: NOW };
  const settings = {
    held: mailbox as Mailbox | undefined,
    writes: 0,
    gone: false,
    mailbox: () => settings.held,
    save(change: (mailbox: Mailbox) => Mailbox): boolean {
      if (settings.gone || !settings.held) {
        return false;
      }
      settings.held = change(settings.held);
      settings.writes++;
      return true;
    },
  };
  const lease = {
    acquires: 0,
    releases: 0,
    answer: (): { held: boolean; until: number } => ({ held: true, until: clock.now + 120_000 }),
    async acquire() {
      lease.acquires++;
      return lease.answer();
    },
    async release() {
      lease.releases++;
    },
  };
  const activity = {
    said: [] as string[],
    isLocked: false,
    isOnline: true,
    onUpdate: (_done: number) => {},
    begin: (total: number) => void activity.said.push(`begin ${total}`),
    update(done: number, title?: string) {
      activity.said.push(`update ${done}${title ? ` ${title}` : ""}`);
      activity.onUpdate(done);
    },
    finish: (counts: SessionCounts) =>
      void activity.said.push(`finish ${fetchedLine(counts.kept, counts.gaveUp) ?? ""}`.trim()),
    locked: () => activity.isLocked,
    online: () => activity.isOnline,
  };
  /** What bringing the library in step with the server does, before a session lists. */
  const inStep = { run: async () => {}, calls: 0 };
  /** The minute tick, as a running session hears it. */
  const ticker = {
    heard: new Set<() => void>(),
    fire: () => ticker.heard.forEach((run) => run()),
  };
  const session = (): Promise<SessionEnd> =>
    runMailSession({
      transport: server,
      library: async () => {
        inStep.calls++;
        await inStep.run();
        return library;
      },
      settings,
      lease,
      activity,
      now: () => clock.now,
      signal: controller.signal,
      onTick(run) {
        ticker.heard.add(run);
        return () => void ticker.heard.delete(run);
      },
    });
  /** Sessions until none has work left; answers the last one's end. */
  const untilQuiet = async (): Promise<SessionEnd> => {
    for (let round = 0; round < 20; round++) {
      const end = await session();
      if (!end.more) {
        return end;
      }
    }
    throw new Error("the sessions did not come to an end");
  };
  return { server, library, controller, clock, settings, lease, activity, inStep, ticker, session, untilQuiet };
}

describe("runMailSession", () => {
  it("stores the newest mail first and leaves the cursor where it stopped", async () => {
    const t = setup();
    t.server.deliver(5);
    const end = await t.session();
    // Not "up to date" yet: the history may go on below.
    expect(end.state).toEqual({ kind: "idle", lastChecked: NOW, kept: 5, more: true });
    expect(t.library.stored.map((stored) => stored.key)).toEqual([5, 4, 3, 2, 1].map((uid) => `<m${uid}@example.com>`));
    // Every byte of each message, and where it came from.
    expect(t.library.stored.every((stored) => stored.bytes === 300)).toBe(true);
    expect(t.library.stored[0]!.origin).toEqual({
      kind: "imap",
      account: "sam@example.com",
      folder: "INBOX",
      uidValidity: 7,
      uid: 5,
    });
    expect(t.settings.held!.cursor.INBOX).toEqual({ uidValidity: 7, newestUid: 5, oldestUid: 1, done: false });
    // The history may go on below: a further session finds out.
    expect(end.more).toBe(true);
    expect((await t.session()).more).toBe(false);
    expect(t.settings.held!.cursor.INBOX!.done).toBe(true);
    expect(t.lease.acquires).toBe(t.lease.releases);
    expect(t.activity.said).toEqual([
      "begin 5",
      "update 1",
      "update 2",
      "update 3",
      "update 4",
      "update 5",
      "finish Fetched 5 emails",
    ]);
  });

  it("does nothing a second time: no fetch and no write when nothing is new", async () => {
    const t = setup();
    t.server.deliver(3);
    await t.untilQuiet();
    const [fetches, writes, said] = [t.server.fetched().length, t.settings.writes, t.activity.said.length];
    const end = await t.session();
    expect(end).toEqual({ state: { kind: "idle", lastChecked: NOW, kept: 0 }, more: false });
    expect(t.server.fetched().length).toBe(fetches);
    expect(t.settings.writes).toBe(writes);
    // And it says nothing: a session with no work is not an activity.
    expect(t.activity.said.length).toBe(said);
  });

  it("fetches what arrived since, oldest first, and nothing else", async () => {
    const t = setup();
    t.server.deliver(3);
    await t.untilQuiet();
    const before = t.server.fetched().length;
    t.server.deliver(2, NOW);
    const end = await t.session();
    expect(end.state).toEqual({ kind: "idle", lastChecked: NOW, kept: 2 });
    expect(t.server.fetched().slice(before)).toEqual([4, 5]);
    expect(t.settings.held!.cursor.INBOX!.newestUid).toBe(5);
  });

  it("leaves mail from before the window alone", async () => {
    const t = setup();
    t.server.deliver(2, NOW - 400 * DAY);
    t.server.deliver(2, NOW - 30 * DAY);
    await t.untilQuiet();
    expect(t.library.stored.map((stored) => stored.origin.kind === "imap" && stored.origin.uid)).toEqual([4, 3]);
    expect(t.settings.held!.cursor.INBOX!.done).toBe(true);
  });

  it("stores nothing partial when the connection drops inside a body, and stores the message once next time", async () => {
    const t = setup();
    t.server.deliver(1);
    t.server.deliver(1, NOW - DAY, MAIL_RANGE + 1000);
    t.server.fail = (step, uid, offset) =>
      step === "fetch" && uid === 2 && offset > 0 ? new NativeMailError("closed", "the connection ended") : undefined;
    const end = await t.session();
    expect(end.state).toEqual({ kind: "waiting", reason: "offline" });
    expect(end.more).toBe(true);
    expect(t.library.stored.some((stored) => stored.key === "<m2@example.com>")).toBe(false);
    // The cursor did not pass the message.
    expect(t.settings.held!.cursor.INBOX?.oldestUid ?? 3).toBe(3);
    t.server.fail = () => undefined;
    await t.untilQuiet();
    const twos = t.library.stored.filter((stored) => stored.key === "<m2@example.com>");
    expect(twos.length).toBe(1);
    expect(twos[0]!.bytes).toBe(MAIL_RANGE + 1000);
    // A message that came through in the end is not listed as failed.
    expect(t.settings.held!.skipped).toEqual([]);
  });

  it("lists the folder again when its UIDVALIDITY changed, and stores nothing twice", async () => {
    const t = setup();
    t.server.deliver(3);
    await t.untilQuiet();
    // The server numbered the same messages anew.
    const old = [...t.server.mail.values()];
    t.server.mail.clear();
    t.server.uidValidity = 8;
    old.forEach((held, index) => t.server.mail.set(11 + index, held));
    t.server.uidNext = 14;
    const fetches = t.server.fetched().length;
    await t.untilQuiet();
    expect(t.library.stored.length).toBe(3);
    expect(t.server.fetched().length).toBe(fetches);
    expect(t.settings.held!.cursor.INBOX).toEqual({ uidValidity: 8, newestUid: 13, oldestUid: 11, done: true });
  });

  it("brings the library in step with the server before it lists, so mail another device stored is not fetched again", async () => {
    const t = setup();
    t.server.deliver(3);
    // Another device fetched two of them and let go of the lease; this
    // device learns of them only when it asks the server.
    t.inStep.run = async () => {
      expect(t.lease.acquires).toBe(1);
      expect(t.server.calls).toEqual([]);
      t.library.keys.add("<m2@example.com>").add("<m3@example.com>");
    };
    await t.session();
    expect(t.server.fetched()).toEqual([1]);
    expect(t.library.stored.map((stored) => stored.key)).toEqual(["<m1@example.com>"]);
  });

  it("fetches nothing when the library cannot be brought in step", async () => {
    const t = setup();
    t.server.deliver(3);
    t.inStep.run = async () => {
      throw new Error("could not reach the server");
    };
    const end = await t.session();
    expect(end.state).toEqual({ kind: "waiting", reason: "offline" });
    expect(t.server.calls).toEqual([]);
    expect(t.lease.releases).toBe(1);
  });

  it("stops before it lists when the mailbox was disconnected while the library came in step", async () => {
    const t = setup();
    t.server.deliver(3);
    t.inStep.run = async () => {
      t.settings.held = undefined;
    };
    expect(await t.session()).toEqual({ state: { kind: "off" }, more: false });
    expect(t.server.calls).toEqual([]);
  });

  it("opens no connection while another device holds the lease", async () => {
    const t = setup();
    t.server.deliver(2);
    t.lease.answer = () => ({ held: false, until: NOW + 90_000 });
    const end = await t.session();
    expect(end).toEqual({ state: { kind: "waiting", reason: "another-device", until: NOW + 90_000 }, more: false });
    expect(t.server.calls).toEqual([]);
    expect(t.lease.releases).toBe(0);
  });

  it("fetches nothing against a server from before leases", async () => {
    const t = setup();
    t.server.deliver(2);
    t.lease.answer = () => {
      throw new OldServer();
    };
    expect((await t.session()).state).toEqual({ kind: "refused", reason: "old-server" });
    expect(t.server.calls).toEqual([]);
  });

  it("does not start while the app is locked, offline, or has no mailbox", async () => {
    const locked = setup();
    locked.activity.isLocked = true;
    expect((await locked.session()).state).toEqual({ kind: "waiting", reason: "locked" });
    const offline = setup();
    offline.activity.isOnline = false;
    expect((await offline.session()).state).toEqual({ kind: "waiting", reason: "offline" });
    const none = setup(undefined);
    none.settings.held = undefined;
    expect((await none.session()).state).toEqual({ kind: "off" });
    for (const t of [locked, offline, none]) {
      expect(t.lease.acquires).toBe(0);
      expect(t.inStep.calls).toBe(0);
      expect(t.server.calls).toEqual([]);
    }
  });

  it("ends at the message in hand on Stop, saves the cursor and lets go of the lease", async () => {
    const t = setup();
    t.server.deliver(30);
    t.activity.onUpdate = () => t.controller.abort();
    const end = await t.session();
    // The state says that it was stopped, and that more is left.
    expect(end.state).toMatchObject({ kind: "idle", more: true, stopped: true });
    // The messages in hand were finished; no further one was begun.
    expect(t.library.stored.length).toBeGreaterThanOrEqual(1);
    expect(t.library.stored.length).toBeLessThanOrEqual(2);
    expect(t.settings.held!.cursor.INBOX!.oldestUid).toBe(31 - t.library.stored.length);
    expect(t.lease.releases).toBe(1);
    expect(end.more).toBe(true);
  });

  it("stops and waits on a throttle answer, and does not try again by itself", async () => {
    const t = setup();
    t.server.deliver(10);
    t.server.fail = (step) => (step === "fetch" ? new NativeMailError("throttled", "come back later") : undefined);
    const end = await t.session();
    expect(end.state).toEqual({ kind: "waiting", reason: "throttled", until: NOW + THROTTLE_WAIT_MS });
    expect(t.server.fetched().length).toBeLessThanOrEqual(2);
    // "Slow down" says nothing against the message: it is not a failed try.
    expect(t.settings.held!.skipped).toEqual([]);
    expect(t.lease.releases).toBe(1);
    // The cursor passed none of them, and all are stored once the server allows it.
    expect(t.settings.held!.cursor.INBOX!.oldestUid).toBe(11);
    expect(end.more).toBe(true);
    t.server.fail = () => undefined;
    await t.untilQuiet();
    expect(t.library.stored.length).toBe(10);
  });

  it("gives a message up after three failed tries, names it with its reason, and never fetches it again by itself", async () => {
    const t = setup();
    t.server.deliver(3);
    t.server.fail = (step, uid) =>
      step === "fetch" && uid === 2 ? new NativeMailError("protocol", "the server did not send the range") : undefined;
    for (let round = 1; round <= TRIES_MAX; round++) {
      const end = await t.session();
      expect(t.settings.held!.skipped).toEqual([{ key: skipKey(7, 2), reason: "protocol", tries: round }]);
      // While it will be tried again, the cursor stays above it.
      expect(end.more).toBe(true);
      expect(t.settings.held!.cursor.INBOX!.oldestUid).toBe(round < TRIES_MAX ? 3 : 1);
    }
    const tries = t.server.fetched().filter((uid) => uid === 2).length;
    expect(tries).toBe(TRIES_MAX);
    await t.untilQuiet();
    expect(t.server.fetched().filter((uid) => uid === 2).length).toBe(tries);
    expect(t.library.stored.map((stored) => stored.key).sort()).toEqual(["<m1@example.com>", "<m3@example.com>"]);
    // It is said once, when it is given up on.
    expect(t.activity.said.filter((line) => line.startsWith("finish"))).toEqual([
      "finish Fetched 2 emails",
      "finish",
      "finish 1 email could not be fetched",
    ]);
  });

  it("stops when the app locks, and says so", async () => {
    const t = setup();
    t.server.deliver(30);
    t.activity.onUpdate = () => {
      t.activity.isLocked = true;
    };
    const end = await t.session();
    expect(end.state).toEqual({ kind: "waiting", reason: "locked" });
    expect(t.library.stored.length).toBeLessThanOrEqual(2);
    expect(t.lease.releases).toBe(1);
  });

  it("never takes more than one session's worth of messages", async () => {
    const t = setup();
    t.server.deliver(SESSION_MAX + 20, NOW - DAY, 80);
    const end = await t.session();
    expect(t.library.stored.length).toBe(SESSION_MAX);
    expect(end.more).toBe(true);
    await t.untilQuiet();
    expect(t.library.stored.length).toBe(SESSION_MAX + 20);
  });

  it("stops when another device took the lease in the middle", async () => {
    const t = setup();
    t.server.deliver(30);
    t.activity.onUpdate = () => {
      t.clock.now += 61_000;
      t.lease.answer = () => ({ held: false, until: t.clock.now + 60_000 });
    };
    const end = await t.session();
    expect(end.state.kind).toBe("waiting");
    expect(end.state).toMatchObject({ reason: "another-device" });
    expect(t.library.stored.length).toBeLessThanOrEqual(3);
  });

  it("stops when the mailbox was disconnected on another device", async () => {
    const t = setup();
    t.server.deliver(60);
    t.activity.onUpdate = (done) => {
      t.settings.gone ||= done >= 5;
    };
    const end = await t.session();
    expect(end).toEqual({ state: { kind: "off" }, more: false });
    // It learned so at its next save, and began nothing after it.
    expect(t.library.stored.length).toBeLessThanOrEqual(22);
  });

  it("gives up at once on a message that is too large, without fetching it", async () => {
    const t = setup();
    t.server.deliver(2);
    t.server.mail.get(2)!.size = MESSAGE_MAX + 1;
    await t.untilQuiet();
    expect(t.server.fetched()).toEqual([1]);
    expect(t.settings.held!.skipped).toEqual([{ key: skipKey(7, 2), reason: "too-large", tries: TRIES_MAX }]);
    expect(t.settings.held!.cursor.INBOX!.done).toBe(true);
  });

  it("fetches a message to its real end when the listing states another size", async () => {
    const t = setup();
    t.server.deliver(1);
    t.server.mail.get(1)!.size = 250;
    await t.untilQuiet();
    expect(t.library.stored[0]!.bytes).toBe(300);
    // The server was asked once more, and sent nothing past the end.
    expect(t.server.calls.filter((call) => call.startsWith("fetch 1"))).toEqual(["fetch 1 0", "fetch 1 300"]);
  });

  it("passes over a message that went since it was listed", async () => {
    const t = setup();
    t.server.deliver(3);
    t.server.fail = (step, uid) =>
      step === "fetch" && uid === 2 ? new NativeMailError("no-message", "the folder no longer holds the message") : undefined;
    await t.untilQuiet();
    expect(t.library.stored.length).toBe(2);
    expect(t.settings.held!.skipped).toEqual([]);
    expect(t.settings.held!.cursor.INBOX!.done).toBe(true);
  });

  it("finishes an email whose attachment failed by handing it in again, fetches it again in later sessions, and names it after three", async () => {
    const t = setup();
    t.server.deliver(2);
    // The first is whole at the second hand-in; the second never is.
    t.library.scripted.set("<m1@example.com>", [{ said: "partial" }]);
    t.library.scripted.set(
      "<m2@example.com>",
      Array.from({ length: 3 * TRIES_MAX }, () => ({ said: "partial" as const })),
    );
    const first = await t.session();
    // A file that the library did not take is storage trouble: the session waits.
    expect(first.state).toEqual({ kind: "waiting", reason: "offline" });
    expect(t.settings.held!.skipped).toEqual([{ key: skipKey(7, 2), reason: "partial", tries: 1 }]);
    await t.untilQuiet();
    // The bytes in hand were handed in again, so the first was fetched once.
    expect(t.server.fetched().filter((uid) => uid === 1).length).toBe(1);
    // The second is held, and still it was fetched again while a file of it was owed.
    expect(t.server.fetched().filter((uid) => uid === 2).length).toBe(TRIES_MAX);
    expect(t.settings.held!.skipped).toEqual([{ key: skipKey(7, 2), reason: "partial", tries: TRIES_MAX }]);
    expect(t.settings.held!.cursor.INBOX!.done).toBe(true);
  });

  it("counts nothing against a message when the library does not take it, and waits", async () => {
    const t = setup();
    t.server.deliver(3);
    t.library.scripted.set("<m2@example.com>", [{ said: "unstored", reason: "could not be stored: the server refused" }]);
    const end = await t.session();
    expect(end.state).toEqual({ kind: "waiting", reason: "offline" });
    expect(end.more).toBe(true);
    expect(t.settings.held!.skipped).toEqual([]);
    // The cursor did not pass it.
    expect(t.settings.held!.cursor.INBOX!.oldestUid).toBe(3);
    await t.untilQuiet();
    expect(t.library.stored.length).toBe(3);
    expect(t.settings.held!.skipped).toEqual([]);
  });

  it("gives up after three sessions on a message the library cannot read", async () => {
    const t = setup();
    t.server.deliver(2);
    t.library.scripted.set(
      "<m2@example.com>",
      [1, 2, 3].map(() => ({ said: "skipped" as const, reason: "not an email" })),
    );
    const end = await t.session();
    expect(end.more).toBe(true);
    expect(t.settings.held!.skipped).toEqual([{ key: skipKey(7, 2), reason: "unreadable", tries: 1 }]);
    await t.untilQuiet();
    expect(t.library.stored.map((stored) => stored.key)).toEqual(["<m1@example.com>"]);
    expect(t.settings.held!.skipped).toEqual([{ key: skipKey(7, 2), reason: "unreadable", tries: TRIES_MAX }]);
    expect(t.server.fetched().filter((uid) => uid === 2).length).toBe(TRIES_MAX);
  });

  it("counts a try when handing a message in fails outright, and does not go on for ever", async () => {
    const t = setup();
    t.server.deliver(2);
    t.library.throws.add("<m2@example.com>");
    await t.untilQuiet();
    expect(t.settings.held!.skipped).toEqual([{ key: skipKey(7, 2), reason: "unreadable", tries: TRIES_MAX }]);
    expect(t.server.fetched().filter((uid) => uid === 2).length).toBe(TRIES_MAX);
    expect(t.library.stored.map((stored) => stored.key)).toEqual(["<m1@example.com>"]);
  });

  it("stops giving up when fifty messages are given up on already, and says so", async () => {
    let mailbox = imapPreset("sam@example.com", "imap.example.com", 993, "sam", NOW);
    for (let uid = 1001; uid <= 1050; uid++) {
      mailbox = withSkipped(mailbox, skipKey(7, uid), "too-large", TRIES_MAX);
    }
    const t = setup(mailbox);
    t.server.deliver(2);
    t.server.mail.get(2)!.size = MESSAGE_MAX + 1;
    const end = await t.session();
    expect(end.state).toEqual({ kind: "refused", reason: "skipped-full" });
    // None of the fifty was forgotten to make room, and the cursor did not
    // pass the message: nothing is lost without a word.
    expect(t.settings.held!.skipped.length).toBe(50);
    expect(t.settings.held!.skipped.some((entry) => entry.key === skipKey(7, 2))).toBe(false);
    expect(t.settings.held!.cursor.INBOX!.oldestUid).toBe(3);
  });

  it("keeps the lease while a message is in hand: on the minute tick, and before the message is handed in", async () => {
    const t = setup();
    t.server.deliver(1);
    t.server.fail = (step) => {
      if (step === "fetch") {
        // A slow line: more than the lease's time for one message.
        t.clock.now += 130_000;
        t.ticker.fire();
      }
      return undefined;
    };
    const end = await t.session();
    expect(end.state.kind).toBe("idle");
    expect(t.lease.acquires).toBeGreaterThanOrEqual(2);
    expect(t.library.stored.length).toBe(1);
    // A tick after the session's end asks for nothing.
    const acquires = t.lease.acquires;
    t.ticker.fire();
    expect(t.lease.acquires).toBe(acquires);
    // Without a tick, the lease is asked for again before the message is handed in.
    const quiet = setup();
    quiet.server.deliver(1);
    quiet.server.fail = (step) => {
      quiet.clock.now += step === "fetch" ? 130_000 : 0;
      return undefined;
    };
    await quiet.session();
    expect(quiet.lease.acquires).toBe(2);
    expect(quiet.library.stored.length).toBe(1);
  });

  it("does not store a message when the lease went to another device while it was fetched", async () => {
    const t = setup();
    t.server.deliver(2);
    t.server.fail = (step, uid) => {
      if (step === "fetch" && uid === 2) {
        t.clock.now += 130_000;
        t.lease.answer = () => ({ held: false, until: t.clock.now + 60_000 });
      }
      return undefined;
    };
    const end = await t.session();
    expect(end.state).toMatchObject({ kind: "waiting", reason: "another-device" });
    expect(end.more).toBe(true);
    // The other device stores them: here the bytes are dropped, and nothing counts against them.
    expect(t.library.stored).toEqual([]);
    expect(t.settings.held!.skipped).toEqual([]);
  });

  it("asks for the lease again when the library took long to come in step, and lists nothing without it", async () => {
    const t = setup();
    t.server.deliver(2);
    t.inStep.run = async () => {
      t.clock.now += 130_000;
    };
    await t.session();
    expect(t.lease.acquires).toBe(2);
    expect(t.library.stored.length).toBe(2);
    const taken = setup();
    taken.server.deliver(2);
    taken.inStep.run = async () => {
      taken.clock.now += 130_000;
      taken.lease.answer = () => ({ held: false, until: taken.clock.now + 60_000 });
    };
    expect((await taken.session()).state).toMatchObject({ kind: "waiting", reason: "another-device" });
    expect(taken.server.calls).toEqual([]);
    // The server cannot be asked and the lease's time is over: nothing is listed.
    const unsure = setup();
    unsure.server.deliver(2);
    unsure.inStep.run = async () => {
      unsure.clock.now += 130_000;
      unsure.lease.answer = () => {
        throw new Error("could not reach the server");
      };
    };
    expect((await unsure.session()).state).toEqual({ kind: "waiting", reason: "offline" });
    expect(unsure.server.calls).toEqual([]);
  });

  it("counts nothing against the messages in hand when the app locks or signs out in the middle", async () => {
    const t = setup();
    t.server.deliver(3);
    // The keys go: the library takes nothing more, and the shell's connection is closed.
    // Two messages are in hand when it happens: the fetch of one fails,
    // and the library does not take the other.
    t.server.fail = (step, uid) => {
      if (step !== "fetch" || uid !== 2) {
        return undefined;
      }
      t.activity.isLocked = true;
      return new NativeMailError("closed", "the connection ended");
    };
    t.library.scripted.set("<m3@example.com>", [{ said: "unstored" }]);
    const end = await t.session();
    expect(end.state).toEqual({ kind: "waiting", reason: "locked" });
    expect(t.library.stored).toEqual([]);
    expect(t.settings.held!.skipped).toEqual([]);
  });

  it("does not write its cursor over one that was changed while it ran", async () => {
    const t = setup();
    t.server.deliver(30);
    // The person asks for the skipped messages again in the middle: the
    // list is emptied and the history is to be walked again from the top.
    const asked = { uidValidity: 7, newestUid: 30, oldestUid: 31, done: false };
    t.activity.onUpdate = (done) => {
      if (done === 3) {
        t.settings.held = { ...t.settings.held!, skipped: [], cursor: { INBOX: asked } };
      }
    };
    const end = await t.session();
    // The session's own cursor, which is older, did not come back.
    expect(t.settings.held!.cursor.INBOX).toEqual(asked);
    // It stopped at its next save, and a further session goes on from what was asked.
    expect(t.library.stored.length).toBeLessThanOrEqual(22);
    expect(end.more).toBe(true);
    await t.untilQuiet();
    expect(t.library.stored.length).toBe(30);
    expect(t.settings.held!.cursor.INBOX).toEqual({ uidValidity: 7, newestUid: 30, oldestUid: 1, done: true });
  });

  it("ends the activity and lets go of the lease when the cursor cannot be saved", async () => {
    const t = setup();
    t.server.deliver(1);
    t.settings.save = () => {
      throw new Error("the settings could not be written");
    };
    const end = await t.session();
    expect(end.state).toEqual({ kind: "waiting", reason: "offline" });
    expect(t.activity.said.at(-1)).toMatch(/^finish/);
    expect(t.lease.releases).toBe(1);
  });

  it("says why a mailbox cannot be read", async () => {
    const cases: [NativeMailError["code"], MailState][] = [
      ["login", { kind: "refused", reason: "login" }],
      ["app-password", { kind: "refused", reason: "app-password" }],
      ["no-secret", { kind: "refused", reason: "no-secret" }],
      ["tls", { kind: "refused", reason: "tls" }],
      ["unreachable", { kind: "refused", reason: "unreachable" }],
      ["no-folder", { kind: "refused", reason: "no-folder" }],
      ["unavailable", { kind: "refused", reason: "unavailable" }],
      ["throttled", { kind: "waiting", reason: "throttled", until: NOW + THROTTLE_WAIT_MS }],
      ["timeout", { kind: "waiting", reason: "offline" }],
      ["closed", { kind: "waiting", reason: "offline" }],
    ];
    for (const [code, state] of cases) {
      const t = setup();
      t.server.deliver(1);
      t.server.fail = (step) => (step === "open" ? new NativeMailError(code, "why") : undefined);
      expect((await t.session()).state, code).toEqual(state);
      expect(t.lease.releases).toBe(1);
      expect(t.library.stored).toEqual([]);
    }
  });
});

describe("mailScheduler", () => {
  function scheduled(ends: SessionEnd[] = []) {
    const idle: SessionEnd = { state: { kind: "idle", lastChecked: NOW, kept: 0 }, more: false };
    const clock = { now: NOW };
    const run = {
      count: 0,
      told: [] as MailState[],
      gate: undefined as Promise<void> | undefined,
      aborted: 0,
      /** Runs of sessions that ended. */
      ended: 0,
    };
    const scheduler = mailScheduler({
      async session(signal) {
        run.count++;
        signal.addEventListener("abort", () => run.aborted++);
        await run.gate;
        const end = ends.shift() ?? idle;
        return signal.aborted && end.state.kind === "idle" ? { ...end, state: { ...end.state, stopped: true } } : end;
      },
      tell: (state) => void run.told.push(state),
      ended: () => void run.ended++,
      now: () => clock.now,
    });
    const ticks = async (count: number) => {
      for (let i = 0; i < count; i++) {
        scheduler.tick();
        await scheduler.settled();
      }
    };
    return { scheduler, run, clock, ticks, idle };
  }

  it("runs a session when the app opens, unlocks, hears of new mail, comes back online or is asked", async () => {
    const t = scheduled();
    for (const cause of ["open", "unlock", "changed", "online", "manual"] as const) {
      t.scheduler.trigger(cause);
      await t.scheduler.settled();
    }
    expect(t.run.count).toBe(5);
    expect(t.run.told.at(-1)).toEqual(t.idle.state);
  });

  it("checks by the clock on every fifteenth tick, and on no other", async () => {
    const t = scheduled();
    await t.ticks(14);
    expect(t.run.count).toBe(0);
    await t.ticks(1);
    expect(t.run.count).toBe(1);
    await t.ticks(30);
    expect(t.run.count).toBe(3);
  });

  it("runs one session at a time, and one more for what was asked meanwhile", async () => {
    const t = scheduled();
    let open!: () => void;
    t.run.gate = new Promise<void>((resolve) => (open = resolve));
    t.scheduler.trigger("changed");
    t.scheduler.trigger("changed");
    t.scheduler.trigger("manual");
    await Promise.resolve();
    expect(t.run.count).toBe(1);
    t.run.gate = undefined;
    open();
    await t.scheduler.settled();
    expect(t.run.count).toBe(2);
  });

  it("does not start again by itself after a session with nothing left", async () => {
    const t = scheduled();
    t.scheduler.trigger("open");
    await t.scheduler.settled();
    await t.ticks(14);
    expect(t.run.count).toBe(1);
  });

  it("goes on with a backlog at the next tick", async () => {
    const more: SessionEnd = { state: { kind: "idle", lastChecked: NOW, kept: 500 }, more: true };
    const t = scheduled([more, more]);
    t.scheduler.trigger("open");
    await t.scheduler.settled();
    expect(t.run.count).toBe(1);
    await t.ticks(1);
    expect(t.run.count).toBe(2);
    await t.ticks(1);
    expect(t.run.count).toBe(3);
    await t.ticks(5);
    expect(t.run.count).toBe(3);
  });

  it("tries again later and later after a lost connection, and not in a loop", async () => {
    const lost: SessionEnd = { state: { kind: "waiting", reason: "offline" }, more: true };
    const t = scheduled([lost, lost, lost, lost]);
    t.scheduler.trigger("changed");
    await t.scheduler.settled();
    // After 1 tick, then 2, then 4, then 8.
    const counts: number[] = [];
    for (let i = 0; i < 15; i++) {
      await t.ticks(1);
      counts.push(t.run.count);
    }
    expect(counts).toEqual([2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5]);
  });

  it("waits out a throttle", async () => {
    const throttled: SessionEnd = {
      state: { kind: "waiting", reason: "throttled", until: NOW + THROTTLE_WAIT_MS },
      more: true,
    };
    const t = scheduled([throttled]);
    t.scheduler.trigger("changed");
    await t.scheduler.settled();
    t.scheduler.trigger("changed");
    await t.ticks(20);
    expect(t.run.count).toBe(1);
    t.clock.now = NOW + THROTTLE_WAIT_MS;
    await t.ticks(1);
    expect(t.run.count).toBe(2);
  });

  it("runs the session a person asked for, although the one in hand ended with a refusal", async () => {
    const refused: SessionEnd = { state: { kind: "refused", reason: "login" }, more: false };
    const t = scheduled([refused]);
    let open!: () => void;
    t.run.gate = new Promise<void>((resolve) => (open = resolve));
    t.scheduler.trigger("changed");
    // The person typed the password again while the old login was still being refused.
    t.scheduler.trigger("manual");
    await Promise.resolve();
    t.run.gate = undefined;
    open();
    await t.scheduler.settled();
    expect(t.run.count).toBe(2);
    expect(t.run.told.at(-1)).toEqual(t.idle.state);
  });

  it("leaves a refused login alone until the person acts", async () => {
    const refused: SessionEnd = { state: { kind: "refused", reason: "login" }, more: false };
    const t = scheduled([refused]);
    t.scheduler.trigger("open");
    await t.scheduler.settled();
    t.scheduler.trigger("changed");
    t.scheduler.trigger("online");
    await t.ticks(40);
    expect(t.run.count).toBe(1);
    t.scheduler.trigger("manual");
    await t.scheduler.settled();
    expect(t.run.count).toBe(2);
  });

  it("ends the session in hand on Stop and starts none for it", async () => {
    const t = scheduled();
    let open!: () => void;
    t.run.gate = new Promise<void>((resolve) => (open = resolve));
    t.scheduler.trigger("changed");
    t.scheduler.trigger("changed");
    await Promise.resolve();
    t.scheduler.stop();
    expect(t.run.aborted).toBe(1);
    t.run.gate = undefined;
    open();
    await t.scheduler.settled();
    expect(t.run.count).toBe(1);
  });

  const backlog: SessionEnd = { state: { kind: "idle", lastChecked: NOW, kept: 500, more: true }, more: true };

  it("a session that another follows at once says nothing in between, and the run ends once", async () => {
    const t = scheduled();
    let open: () => void = () => {};
    t.run.gate = new Promise<void>((resolve) => (open = resolve));
    t.scheduler.trigger("open");
    // New mail while the session runs: the next one follows at once.
    t.scheduler.trigger("changed");
    t.run.gate = undefined;
    open();
    await t.scheduler.settled();
    expect(t.run.count).toBe(2);
    expect(t.run.told).toEqual([t.idle.state]);
    expect(t.run.ended).toBe(1);
  });

  it("a backlog run stays open across the minute, and ends when nothing is left", async () => {
    const t = scheduled([backlog, backlog]);
    t.scheduler.trigger("open");
    await t.scheduler.settled();
    // The backlog is said as it is: the fetch goes on within a minute.
    expect(t.run.told).toEqual([backlog.state]);
    expect(t.run.ended).toBe(0);
    await t.ticks(1);
    expect(t.run.count).toBe(2);
    expect(t.run.ended).toBe(0);
    await t.ticks(1);
    expect(t.run.count).toBe(3);
    expect(t.run.told.at(-1)).toEqual(t.idle.state);
    expect(t.run.ended).toBe(1);
  });

  it("Stop between two parts of a run ends it: nothing starts by the minute, the state says stopped", async () => {
    const t = scheduled([backlog]);
    t.scheduler.trigger("open");
    await t.scheduler.settled();
    t.scheduler.stop();
    expect(t.run.told.at(-1)).toEqual({ ...backlog.state, stopped: true });
    expect(t.run.ended).toBe(1);
    await t.ticks(CHECK_EVERY_TICKS - 1);
    expect(t.run.count).toBe(1);
    // The clock's check goes on.
    await t.ticks(1);
    expect(t.run.count).toBe(2);
    // Stop with no run open says nothing and ends nothing.
    const quiet = scheduled();
    quiet.scheduler.stop();
    expect(quiet.run.told).toEqual([]);
    expect(quiet.run.ended).toBe(0);
  });

  it("Stop during a session of a run ends the run once, as stopped", async () => {
    const t = scheduled([backlog, backlog]);
    t.scheduler.trigger("open");
    await t.scheduler.settled();
    let open: () => void = () => {};
    t.run.gate = new Promise<void>((resolve) => (open = resolve));
    await t.ticks(0);
    t.scheduler.tick();
    t.scheduler.stop();
    t.run.gate = undefined;
    open();
    await t.scheduler.settled();
    expect(t.run.count).toBe(2);
    expect(t.run.told.at(-1)).toEqual({ ...backlog.state, stopped: true });
    expect(t.run.ended).toBe(1);
    await t.ticks(1);
    expect(t.run.count).toBe(2);
  });

  it("a run that meets trouble ends there and says so", async () => {
    const offline: SessionEnd = { state: { kind: "waiting", reason: "offline" }, more: false };
    const t = scheduled([backlog, offline]);
    t.scheduler.trigger("open");
    await t.scheduler.settled();
    await t.ticks(1);
    expect(t.run.told).toEqual([backlog.state, offline.state]);
    expect(t.run.ended).toBe(1);
    // Trouble after new mail came in: told at once too.
    const refused: SessionEnd = { state: { kind: "refused", reason: "login" }, more: false };
    const u = scheduled([t.idle, refused]);
    let open: () => void = () => {};
    u.run.gate = new Promise<void>((resolve) => (open = resolve));
    u.scheduler.trigger("open");
    u.scheduler.trigger("changed");
    u.run.gate = undefined;
    open();
    await u.scheduler.settled();
    expect(u.run.told).toEqual([refused.state]);
    expect(u.run.ended).toBe(1);
  });
});

describe("fetchRun", () => {
  function outer() {
    const said: string[] = [];
    const port: RunPort = {
      begin: (total) => void said.push(`begin ${total}`),
      update: (done, total, title) => void said.push(`update ${done}/${total}${title ? ` ${title}` : ""}`),
      finish: (counts) => void said.push(`finish ${counts.kept} ${counts.gaveUp}`),
      locked: () => false,
      online: () => true,
    };
    return { said, port };
  }

  it("counts the sessions of a run as one job", () => {
    const o = outer();
    const run = fetchRun(o.port);
    run.session.begin(3);
    run.session.update(1);
    run.session.update(3, "Hello");
    run.session.finish({ kept: 3, gaveUp: 0 });
    run.session.begin(2);
    run.session.update(1);
    run.session.update(2);
    run.session.finish({ kept: 1, gaveUp: 1 });
    expect(o.said.filter((line) => line.startsWith("finish"))).toEqual([]);
    run.ended();
    expect(o.said).toEqual(["begin 3", "update 1/3", "update 3/3 Hello", "update 3/5", "update 4/5", "update 5/5", "finish 4 1"]);
  });

  it("a session that ends early counts what it did", () => {
    const o = outer();
    const run = fetchRun(o.port);
    run.session.begin(3);
    run.session.update(1);
    run.session.finish({ kept: 1, gaveUp: 0 });
    run.session.begin(2);
    expect(o.said.at(-1)).toBe("update 1/3");
  });

  it("a run with no work leaves no job, and a run after a run starts again from nothing", () => {
    const o = outer();
    const run = fetchRun(o.port);
    run.ended();
    expect(o.said).toEqual([]);
    run.session.begin(2);
    run.session.update(2);
    run.session.finish({ kept: 2, gaveUp: 0 });
    run.ended();
    run.session.begin(4);
    expect(o.said).toEqual(["begin 2", "update 2/2", "finish 2 0", "begin 4"]);
    expect(run.session.locked()).toBe(false);
    expect(run.session.online()).toBe(true);
  });
});

/** The shell, as connecting and ending a mailbox see it. */
function fakeNative(refuse: (user: string) => NativeMailError | undefined = () => undefined) {
  const native = {
    calls: [] as string[],
    kept: new Map<string, { host: string; secret: string }>(),
    async secretStore(id: string, host: string, secret: string) {
      native.calls.push(`secretStore ${id} ${host}`);
      native.kept.set(id, { host, secret });
    },
    async secretDelete(id: string) {
      native.calls.push(`secretDelete ${id}`);
      native.kept.delete(id);
    },
    async open(mailbox: Mailbox): Promise<MailFolder> {
      native.calls.push(`open ${mailbox.id} ${mailbox.user}`);
      const refused = refuse(mailbox.user);
      if (refused) {
        throw refused;
      }
      return { name: "INBOX", uidValidity: 7, uidNext: 1, exists: 0 };
    },
    async watch(id: string) {
      native.calls.push(`watch ${id}`);
    },
    async close(id: string) {
      native.calls.push(`close ${id}`);
    },
  };
  return native satisfies MailNative & Record<string, unknown>;
}

describe("connectMailbox", () => {
  const draft = () => imapPreset("sam@example.com", "imap.example.com", 993, "sam", NOW);

  it("keeps the password on this device, checks the login, then keeps the mailbox and starts the watch", async () => {
    const native = fakeNative();
    const kept: Mailbox[] = [];
    const mailbox = draft();
    const said = await connectMailbox(
      { native, keep: (connected) => void kept.push(connected), share: async (box) => void native.calls.push(`share ${box.id}`) },
      mailbox,
      SECRET,
    );
    expect(said).toEqual({ ok: true, mailbox });
    // The account takes the password after the login is checked, and before the record.
    expect(native.calls).toEqual([
      `secretStore ${mailbox.id} imap.example.com`,
      `open ${mailbox.id} sam`,
      `share ${mailbox.id}`,
      `watch ${mailbox.id}`,
    ]);
    expect(kept).toEqual([mailbox]);
    // The password is in the shell's keeping and nowhere in what the settings hold.
    expect(JSON.stringify(kept)).not.toContain(SECRET);
    expect(native.calls.join("\n")).not.toContain(SECRET);
  });

  it("keeps nothing when the login is refused", async () => {
    const native = fakeNative(() => new NativeMailError("app-password", "the mail server asks for an app password"));
    const kept: Mailbox[] = [];
    const mailbox = draft();
    const said = await connectMailbox(
      { native, keep: (connected) => void kept.push(connected), share: async (box) => void native.calls.push(`share ${box.id}`) },
      mailbox,
      SECRET,
    );
    expect(said).toEqual({ ok: false, state: { kind: "refused", reason: "app-password" } });
    expect(kept).toEqual([]);
    expect(native.kept.size).toBe(0);
    expect(native.calls.at(-1)).toBe(`close ${mailbox.id}`);
    expect(JSON.stringify(said)).not.toContain(SECRET);
  });

  it("tries an iCloud login with the full address once when the name is refused", async () => {
    const native = fakeNative((user) =>
      user.includes("@") ? undefined : new NativeMailError("login", "the mail server refused the user or the password"),
    );
    const kept: Mailbox[] = [];
    const mailbox = icloudPreset("sam@example.com", NOW);
    expect(mailbox.user).toBe("sam");
    const said = await connectMailbox(
      { native, keep: (connected) => void kept.push(connected), share: async (box) => void native.calls.push(`share ${box.id}`) },
      mailbox,
      SECRET,
    );
    expect(said.ok).toBe(true);
    expect(kept[0]!.user).toBe("sam@example.com");
    expect(native.calls.filter((call) => call.startsWith("open"))).toEqual([
      `open ${mailbox.id} sam`,
      `open ${mailbox.id} sam@example.com`,
    ]);
    // A refusal of both is a refusal, after two tries and no third.
    const both = fakeNative(() => new NativeMailError("login", "the mail server refused the user or the password"));
    const refused = await connectMailbox(
      { native: both, keep: () => {}, share: async () => {} },
      icloudPreset("sam@example.com", NOW),
      SECRET,
    );
    expect(refused).toEqual({ ok: false, state: { kind: "refused", reason: "login" } });
    expect(both.calls.filter((call) => call.startsWith("open")).length).toBe(2);
  });
});

describe("shellTransport", () => {
  it("keeps the connection between sessions, and opens it again after it was lost, closed or stood for 20 minutes", async () => {
    const clock = { now: NOW };
    const calls: string[] = [];
    let lost = false;
    const mailbox = imapPreset("sam@example.com", "imap.example.com", 993, "sam", NOW);
    const transport = shellTransport({
      mailbox: () => mailbox,
      now: () => clock.now,
      shell: {
        async open(opened) {
          calls.push(`open ${opened.user}`);
          return { name: "INBOX", uidValidity: 7, uidNext: 1, exists: 0 };
        },
        watch: async () => void calls.push("watch"),
        async listNew() {
          if (lost) {
            throw new NativeMailError("closed", "the connection ended");
          }
          return [];
        },
        listOlder: async () => [],
        fetch: async () => new Uint8Array(),
        close: async () => void calls.push("close"),
      },
    });
    await transport.open();
    await transport.open();
    // The wait for new mail starts with the connection.
    expect(calls).toEqual(["open sam", "watch"]);
    lost = true;
    await expect(transport.listNew(0, 10)).rejects.toMatchObject({ code: "closed" });
    lost = false;
    await transport.open();
    expect(calls).toEqual(["open sam", "watch", "open sam", "watch"]);
    clock.now += 20 * 60_000;
    await transport.open();
    expect(calls.length).toBe(6);
    await transport.close();
    expect(calls.at(-1)).toBe("close");
    await transport.open();
    expect(calls.length).toBe(9);
  });

  it("has nothing to open without a mailbox", async () => {
    const transport = shellTransport({
      mailbox: () => undefined,
      now: () => NOW,
      shell: {
        open: async () => ({ name: "INBOX", uidValidity: 7, uidNext: 1, exists: 0 }),
        watch: async () => {},
        listNew: async () => [],
        listOlder: async () => [],
        fetch: async () => new Uint8Array(),
        close: async () => {},
      },
    });
    await expect(transport.open()).rejects.toMatchObject({ code: "closed" });
    await expect(transport.listNew(0, 10)).rejects.toMatchObject({ code: "closed" });
  });

  it("opens once more after a recovery, and only once", async () => {
    const mailbox = imapPreset("sam@example.com", "imap.example.com", 993, "sam", NOW);
    const asked: string[] = [];
    let opened = 0;
    let refusal: NativeMailError = new NativeMailError("no-secret", "this device keeps no password for the mailbox");
    const transport = shellTransport({
      mailbox: () => mailbox,
      now: () => NOW,
      async recover(held, code) {
        asked.push(`${held.id} ${code}`);
        return true;
      },
      shell: {
        async open() {
          opened++;
          throw refusal;
        },
        watch: async () => {},
        listNew: async () => [],
        listOlder: async () => [],
        fetch: async () => new Uint8Array(),
        close: async () => {},
      },
    });
    // A recovery that does not help ends with the shell's own answer.
    await expect(transport.open()).rejects.toMatchObject({ code: "no-secret" });
    expect(opened).toBe(2);
    expect(asked).toEqual([`${mailbox.id} no-secret`]);
    refusal = new NativeMailError("login", "the mail server refused the user or the password");
    await expect(transport.open()).rejects.toMatchObject({ code: "login" });
    expect(opened).toBe(4);
    // A server that cannot be reached is no matter of the password.
    refusal = new NativeMailError("unreachable", "the mail server could not be reached");
    await expect(transport.open()).rejects.toMatchObject({ code: "unreachable" });
    expect(opened).toBe(5);
    expect(asked).toEqual([`${mailbox.id} no-secret`, `${mailbox.id} login`]);
  });
});

describe("endMailbox", () => {
  it("closes the connection, deletes the kept password and lets go of the lease", async () => {
    const native = fakeNative();
    native.kept.set("00112233445566aa", { host: "imap.example.com", secret: SECRET });
    let stopped = 0;
    let released = 0;
    await endMailbox(
      {
        native,
        stop: () => void stopped++,
        release: async () => void released++,
      },
      "00112233445566aa",
    );
    expect(stopped).toBe(1);
    expect(native.calls).toEqual(["close 00112233445566aa", "secretDelete 00112233445566aa"]);
    expect(native.kept.size).toBe(0);
    expect(released).toBe(1);
  });

  it("goes through every step even when one fails", async () => {
    const native = fakeNative();
    native.close = async () => {
      throw new NativeMailError("unavailable", "this app cannot read mail");
    };
    native.kept.set("00112233445566aa", { host: "imap.example.com", secret: SECRET });
    let released = 0;
    await endMailbox(
      {
        native,
        stop: () => {},
        release: async () => {
          released++;
          throw new Error("offline");
        },
      },
      "00112233445566aa",
    );
    expect(native.kept.size).toBe(0);
    expect(released).toBe(1);
  });
});
