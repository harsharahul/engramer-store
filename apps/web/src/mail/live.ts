/**
 * Fetching a mailbox by itself.
 *
 * A session is one finite piece of work. It takes the mailbox's lease, so
 * that one device fetches at a time, lists what is new and a part of the
 * history, fixes its work, and then fetches each message whole and hands
 * it to the same path that stores imported mail. The cursor is saved as it
 * goes and at the end, and only past messages that are settled. A session
 * that finds nothing to do fetches nothing and writes nothing.
 *
 * A scheduler decides when a session runs: when the app opens or unlocks,
 * when the mail server tells of a new message, when the network is back,
 * when the person asks, and by the clock. A session never starts another
 * one by ending with nothing new.
 *
 * Everything here works through ports, so a test hands in a mailbox, a
 * library and a clock of its own. The password is not among them: it is
 * typed once, goes to the shell's keeping, and no session ever holds it.
 */

import { NativeMailError, type MailFolder, type MailListed } from "../native";
import { MAIL_IN_FLIGHT, MESSAGE_MAX, type MailIngest, type MessageOrigin } from "./importer";
import { OldServer } from "./lease";
import { skipKey, withCursor, withoutSkipped, withSkipped, type Cursor, type Mailbox } from "./mailbox";
import { cursorFor, givenUp, heldAlready, nextCursor, planSession, SESSION_MAX, TRIES_MAX } from "./worklist";

/** The bytes one fetch asks for; the shell hands over no more at once. */
export const MAIL_RANGE = 8 * 1024 * 1024;
/** How long a session stays away after the server said "slow down". */
export const THROTTLE_WAIT_MS = 15 * 60_000;
/** The session asks for its lease again when it is this old. */
export const LEASE_RENEW_MS = 60_000;
/** The cursor is saved after this many messages, and at the end. */
export const SAVE_EVERY = 20;
/** The scheduler checks by the clock on every this-many-th tick (a tick is a minute). */
export const CHECK_EVERY_TICKS = 15;
/** A connection that stood this long is opened again before it is used. */
export const REOPEN_MS = 20 * 60_000;
const DAY_MS = 86_400_000;

/** Why a mailbox cannot be read until something changes. */
export type MailRefusal =
  | "login"
  | "app-password"
  | "no-secret"
  | "tls"
  | "unreachable"
  | "no-folder"
  | "old-server"
  | "unavailable";

/** What the fetch of the account's mailbox is doing. */
export type MailState =
  | { kind: "off" }
  | { kind: "idle"; lastChecked: number; kept: number }
  | { kind: "fetching"; done: number; total: number }
  | { kind: "waiting"; reason: "another-device" | "locked" | "offline" | "throttled"; until?: number }
  | { kind: "refused"; reason: MailRefusal };

/** How a session ended. */
export interface SessionEnd {
  state: MailState;
  /** A further session has work: a backlog, or a message to try again. */
  more: boolean;
}

/** A mailbox, as a session reads it. */
export interface MailTransport {
  /** Connects where that is needed, and answers the folder the mailbox is read from. */
  open(): Promise<MailFolder>;
  listNew(after: number, limit: number): Promise<MailListed[]>;
  listOlder(before: number, sinceMs: number, limit: number): Promise<MailListed[]>;
  fetch(uid: number, offset: number, len: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface SettingsPort {
  /** The mailbox the account's settings hold, if one is connected. */
  mailbox(): Mailbox | undefined;
  /** Saves a change to that mailbox; false when it is no longer the account's mailbox. */
  save(change: (mailbox: Mailbox) => Mailbox): boolean;
}

export interface LeasePort {
  acquire(): Promise<{ held: boolean; until: number }>;
  release(): Promise<void>;
}

export interface ActivityPort {
  begin(total: number): void;
  update(done: number, title?: string): void;
  /** Ends the activity; `line` is said where something is worth saying. */
  finish(line?: string): void;
  locked(): boolean;
  online(): boolean;
}

export interface SessionDeps {
  transport: MailTransport;
  /**
   * Brings the library in step with the server, and answers the path that
   * stores a message into it. It is asked for once the lease is held, and
   * before anything is listed: what another device stored before it let go
   * of the lease is then known, and is not fetched again.
   */
  library: (mailbox: Mailbox) => Promise<MailIngest>;
  settings: SettingsPort;
  lease: LeasePort;
  activity: ActivityPort;
  now: () => number;
  /** Stop: the session ends after the messages in hand. */
  signal: AbortSignal;
}

/** What an error of the shell says about the mailbox. */
function stateOf(caught: unknown, at: number): MailState {
  if (!(caught instanceof NativeMailError)) {
    return { kind: "waiting", reason: "offline" };
  }
  switch (caught.code) {
    case "login":
    case "app-password":
    case "no-secret":
    case "tls":
    case "unreachable":
    case "no-folder":
    case "unavailable":
      return { kind: "refused", reason: caught.code };
    case "throttled":
      return { kind: "waiting", reason: "throttled", until: at + THROTTLE_WAIT_MS };
    default:
      return { kind: "waiting", reason: "offline" };
  }
}

/** The message's bytes pass what the library takes. */
class TooLarge extends Error {}

/**
 * All of a message's bytes. A range shorter than was asked for is the
 * message's end. Where that end is not where the listing put it (a
 * server's stated size can be off), the server is asked once more and
 * must send nothing there: the bytes are the whole message, or an error.
 */
async function fetchWhole(transport: MailTransport, message: MailListed): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const part = await transport.fetch(message.uid, total, MAIL_RANGE);
    if (part.length > MAIL_RANGE) {
      throw new NativeMailError("protocol", "more bytes came than were asked for");
    }
    if (part.length > 0) {
      parts.push(part);
      total += part.length;
    }
    if (total > MESSAGE_MAX) {
      throw new TooLarge();
    }
    if (part.length === MAIL_RANGE) {
      continue;
    }
    if (part.length === 0 || total === message.size) {
      break;
    }
    if ((await transport.fetch(message.uid, total, MAIL_RANGE)).length > 0) {
      throw new NativeMailError("protocol", "a range ended before the message did");
    }
    break;
  }
  if (total === 0) {
    throw new NativeMailError("protocol", "the message came with no bytes");
  }
  const whole = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

function sameCursor(a: Cursor, b: Cursor): boolean {
  return (
    a.uidValidity === b.uidValidity && a.newestUid === b.newestUid && a.oldestUid === b.oldestUid && a.done === b.done
  );
}

const emails = (count: number) => (count === 1 ? "1 email" : `${count} emails`);

/** The one line a session leaves behind, where it has something to say. */
function lineOf(kept: number, gaveUp: number): string | undefined {
  if (kept > 0) {
    return gaveUp > 0 ? `Fetched ${emails(kept)}, ${gaveUp} could not be fetched` : `Fetched ${emails(kept)}`;
  }
  return gaveUp > 0 ? `${emails(gaveUp)} could not be fetched` : undefined;
}

async function underLease(deps: SessionDeps): Promise<SessionEnd> {
  const { transport, settings, lease, activity, now, signal } = deps;
  const asked = settings.mailbox();
  if (!asked) {
    return { state: { kind: "off" }, more: false };
  }
  const ingest = await deps.library(asked);
  // The account's settings may have come in step too.
  const mailbox = settings.mailbox();
  if (!mailbox || mailbox.id !== asked.id) {
    return { state: { kind: "off" }, more: false };
  }
  const folder = await transport.open();
  const start = cursorFor(mailbox.cursor[folder.name], folder);
  const listedNew = await transport.listNew(start.newestUid, SESSION_MAX);
  const listedOlder = start.done
    ? []
    : await transport.listOlder(start.oldestUid, now() - mailbox.windowDays * DAY_MS, SESSION_MAX);
  const olderExhausted = !start.done && listedOlder.length === 0;
  const listed = [...listedNew, ...listedOlder];
  const holds = (key: string) => ingest.holds(key);
  const work = planSession(listedNew, listedOlder, holds, mailbox.skipped, folder.uidValidity);

  // Settled before any fetch: held by the library, or given up on. A
  // message beyond this session's worth is neither.
  const planned = new Set(work.map((message) => message.uid));
  const settled = new Set<number>();
  for (const message of listed) {
    if (
      !planned.has(message.uid) &&
      (heldAlready(message, holds) || givenUp(mailbox.skipped, folder.uidValidity, message.uid))
    ) {
      settled.add(message.uid);
    }
  }

  const tries = new Map(mailbox.skipped.map((entry) => [entry.key, entry.tries]));
  // Changes to the list of failed messages that are not saved yet.
  const notes: ((mailbox: Mailbox) => Mailbox)[] = [];
  let saved: Cursor | undefined = mailbox.cursor[folder.name];
  let gone = false;
  const save = () => {
    const cursor = nextCursor(start, listedNew, listedOlder, (uid) => settled.has(uid), olderExhausted);
    if (notes.length === 0 && saved && sameCursor(saved, cursor)) {
      return;
    }
    const pending = notes.splice(0);
    const kept = settings.save((held) =>
      withCursor(
        pending.reduce((changed, note) => note(changed), held),
        folder.name,
        cursor,
      ),
    );
    if (kept) {
      saved = cursor;
    } else {
      // Another device disconnected the mailbox, or connected another one.
      gone = true;
    }
  };

  /** Notes a failed try; answers whether the message is given up on now. */
  const failed = (message: MailListed, reason: string, atLeast = 0): boolean => {
    const key = skipKey(folder.uidValidity, message.uid);
    const count = Math.max((tries.get(key) ?? 0) + 1, atLeast);
    tries.set(key, count);
    notes.push((held) => withSkipped(held, key, reason, atLeast));
    return count >= TRIES_MAX;
  };

  let early: MailState | undefined;
  const fetchAndStore = async (message: MailListed): Promise<"settled" | "given-up" | "again"> => {
    if (message.size > MESSAGE_MAX) {
      failed(message, "too-large", TRIES_MAX);
      return "given-up";
    }
    let raw: Uint8Array;
    try {
      raw = await fetchWhole(transport, message);
    } catch (caught) {
      if (caught instanceof TooLarge) {
        failed(message, "too-large", TRIES_MAX);
        return "given-up";
      }
      const code = caught instanceof NativeMailError ? caught.code : "protocol";
      if (code === "no-message") {
        // It went since it was listed: there is nothing to fetch.
        return "settled";
      }
      if (code === "throttled") {
        // "Slow down" says nothing against the message.
        early ??= { kind: "waiting", reason: "throttled", until: now() + THROTTLE_WAIT_MS };
        return "again";
      }
      if (code === "closed" || code === "timeout") {
        // The connection is over: nothing more is fetched in this session.
        early ??= { kind: "waiting", reason: "offline" };
      }
      if (!activity.online()) {
        return "again";
      }
      // Counted also where the connection ended: a message that ends it
      // every time must not hold up the mail behind it for ever.
      return failed(message, code) ? "given-up" : "again";
    }
    const origin: MessageOrigin = {
      kind: "imap",
      account: mailbox.address,
      folder: folder.name,
      uidValidity: folder.uidValidity,
      uid: message.uid,
      ...(message.gmMsgId ? { gmMsgId: message.gmMsgId } : {}),
    };
    const name = `message-${message.uid}.eml`;
    let said = await ingest.ingest(raw, origin, name);
    // The email is stored and a file of it is not: the bytes in hand are
    // handed in again, which finishes it.
    for (let again = 1; said === "partial" && again < TRIES_MAX; again++) {
      said = await ingest.ingest(raw, origin, name);
    }
    if (said === "partial") {
      failed(message, "partial", TRIES_MAX);
      return "given-up";
    }
    if (said === "skipped") {
      return failed(message, "not-stored") ? "given-up" : "again";
    }
    const key = skipKey(folder.uidValidity, message.uid);
    if (tries.delete(key)) {
      notes.push((held) => withoutSkipped(held, key));
    }
    return "settled";
  };

  const keptBefore = ingest.report.imported;
  let done = 0;
  let unsaved = 0;
  let gaveUp = 0;
  const one = async (message: MailListed): Promise<void> => {
    let outcome: "settled" | "given-up" | "again";
    try {
      outcome = await fetchAndStore(message);
    } catch {
      outcome = "again";
    }
    if (outcome === "again") {
      return;
    }
    settled.add(message.uid);
    gaveUp += outcome === "given-up" ? 1 : 0;
    done++;
    unsaved++;
    activity.update(done);
    if (unsaved >= SAVE_EVERY && !gone) {
      unsaved = 0;
      save();
    }
  };

  if (work.length > 0) {
    activity.begin(work.length);
  }
  let leasedAt = now();
  const inFlight = new Set<Promise<void>>();
  for (const message of work) {
    while (inFlight.size >= MAIL_IN_FLIGHT) {
      await Promise.race(inFlight);
    }
    if (early || gone || signal.aborted) {
      break;
    }
    if (activity.locked()) {
      early = { kind: "waiting", reason: "locked" };
      break;
    }
    if (now() - leasedAt >= LEASE_RENEW_MS) {
      try {
        const lent = await lease.acquire();
        if (!lent.held) {
          early = { kind: "waiting", reason: "another-device", until: lent.until };
          break;
        }
        leasedAt = now();
      } catch {
        early = { kind: "waiting", reason: "offline" };
        break;
      }
    }
    const task: Promise<void> = one(message).finally(() => inFlight.delete(task));
    inFlight.add(task);
  }
  await Promise.all(inFlight);

  if (!gone) {
    save();
  }
  const kept = ingest.report.imported - keptBefore;
  if (work.length > 0) {
    activity.finish(lineOf(kept, gaveUp));
  }
  if (gone) {
    return { state: { kind: "off" }, more: false };
  }
  const cursor = saved ?? start;
  const more = !cursor.done || listedNew.length >= SESSION_MAX || listed.some((message) => !settled.has(message.uid));
  return { state: early ?? { kind: "idle", lastChecked: now(), kept }, more };
}

/**
 * One session: the lease, the listing, the work, the cursor. It ends by
 * itself, and says how.
 */
export async function runMailSession(deps: SessionDeps): Promise<SessionEnd> {
  const { settings, lease, activity, now } = deps;
  if (!settings.mailbox()) {
    return { state: { kind: "off" }, more: false };
  }
  if (activity.locked()) {
    return { state: { kind: "waiting", reason: "locked" }, more: false };
  }
  if (!activity.online()) {
    return { state: { kind: "waiting", reason: "offline" }, more: false };
  }
  let lent: { held: boolean; until: number };
  try {
    lent = await lease.acquire();
  } catch (caught) {
    // Without a lease two devices could fetch one mailbox at once.
    const state: MailState =
      caught instanceof OldServer ? { kind: "refused", reason: "old-server" } : { kind: "waiting", reason: "offline" };
    return { state, more: false };
  }
  if (!lent.held) {
    return { state: { kind: "waiting", reason: "another-device", until: lent.until }, more: false };
  }
  try {
    return await underLease(deps);
  } catch (caught) {
    return { state: stateOf(caught, now()), more: false };
  } finally {
    await lease.release();
  }
}

/** Why the scheduler is asked for a session. */
export type MailCause = "open" | "unlock" | "changed" | "online" | "manual";

export interface SchedulerPorts {
  /** Runs one session to its end. */
  session(signal: AbortSignal): Promise<SessionEnd>;
  /** Tells the app how the session ended. */
  tell(state: MailState): void;
  now(): number;
}

export interface MailScheduler {
  /** Asks for a session. One runs at a time; what is asked meanwhile is one more. */
  trigger(cause: MailCause): void;
  /** A minute passed. */
  tick(): void;
  /** Ends the session in hand after its messages in hand. */
  stop(): void;
  /** Resolves when no session runs. */
  settled(): Promise<void>;
}

/** Refusals that only the person can lift: no session is tried by itself while one holds. */
const NEEDS_PERSON: readonly MailRefusal[] = ["login", "app-password", "no-secret", "old-server", "unavailable"];

/**
 * Decides when a session runs. By itself it runs one only for a cause: a
 * tick that is due, a backlog, or a connection that was lost (later and
 * later). A session that ends with nothing left starts no other.
 */
export function mailScheduler(ports: SchedulerPorts): MailScheduler {
  let running: Promise<void> | undefined;
  let controller: AbortController | undefined;
  /** A session was asked for while one ran. */
  let again = false;
  /** Ticks since the last session began. */
  let ticks = 0;
  /** Ticks until a session is tried again, after a loss or with a backlog. */
  let retryIn: number | undefined;
  /** Lost connections in a row. */
  let losses = 0;
  /** The end of a throttle's wait. */
  let notBefore = 0;
  let needsPerson = false;

  const allowed = (byThePerson: boolean): boolean => byThePerson || (!needsPerson && ports.now() >= notBefore);

  const after = (end: SessionEnd, stopped: boolean) => {
    const { state } = end;
    needsPerson = state.kind === "refused" && NEEDS_PERSON.includes(state.reason);
    notBefore = state.kind === "waiting" && state.reason === "throttled" ? (state.until ?? 0) : 0;
    const lost =
      (state.kind === "waiting" && state.reason === "offline") || (state.kind === "refused" && !needsPerson);
    losses = lost ? losses + 1 : 0;
    if (stopped) {
      // The person said stop: the clock's check goes on, nothing sooner.
      retryIn = undefined;
    } else if (lost) {
      retryIn = Math.min(2 ** (losses - 1), CHECK_EVERY_TICKS);
    } else {
      retryIn = state.kind === "idle" && end.more ? 1 : undefined;
    }
  };

  const start = () => {
    ticks = 0;
    retryIn = undefined;
    again = false;
    const mine = new AbortController();
    controller = mine;
    const run = async () => {
      let end: SessionEnd;
      try {
        end = await ports.session(mine.signal);
      } catch {
        end = { state: { kind: "waiting", reason: "offline" }, more: false };
      }
      ports.tell(end.state);
      after(end, mine.signal.aborted);
    };
    running = run().finally(() => {
      running = undefined;
      controller = undefined;
      if (again && !mine.signal.aborted && allowed(false)) {
        start();
      }
    });
  };

  return {
    trigger(cause) {
      const byThePerson = cause === "manual" || cause === "open" || cause === "unlock";
      if (!allowed(byThePerson)) {
        return;
      }
      if (running) {
        again = true;
        return;
      }
      start();
    },
    tick() {
      ticks++;
      if (running || !allowed(false)) {
        return;
      }
      if (retryIn !== undefined) {
        retryIn--;
        if (retryIn <= 0) {
          start();
        }
        return;
      }
      if (ticks >= CHECK_EVERY_TICKS) {
        start();
      }
    },
    stop() {
      again = false;
      controller?.abort();
    },
    async settled() {
      while (running) {
        await running;
      }
    },
  };
}

/** The shell's part in connecting and ending a mailbox. */
export interface MailNative {
  /** Keeps the password on this device, with the server it is for. */
  secretStore(id: string, host: string, secret: string): Promise<void>;
  secretDelete(id: string): Promise<void>;
  /** Connects and logs in with the kept password. */
  open(mailbox: Mailbox): Promise<MailFolder>;
  /** Starts the wait for new mail and the tick. */
  watch(id: string): Promise<void>;
  close(id: string): Promise<void>;
}

/** The shell's part in reading an open mailbox. */
export interface MailShell extends Omit<MailNative, "secretStore" | "secretDelete"> {
  listNew(id: string, after: number, limit: number): Promise<MailListed[]>;
  listOlder(id: string, before: number, sinceMs: number, limit: number): Promise<MailListed[]>;
  fetch(id: string, uid: number, offset: number, len: number): Promise<Uint8Array>;
}

/**
 * Connects a mailbox: the password goes to the shell's keeping, the login
 * is checked, and only then the mailbox is kept in the account's settings
 * and watched. A refused login keeps nothing.
 */
export async function connectMailbox(
  deps: { native: MailNative; keep(mailbox: Mailbox): void; now?: () => number },
  draft: Mailbox,
  secret: string,
): Promise<{ ok: true; mailbox: Mailbox } | { ok: false; state: MailState }> {
  const { native } = deps;
  let mailbox = draft;
  try {
    await native.secretStore(mailbox.id, mailbox.host, secret);
    try {
      await native.open(mailbox);
    } catch (caught) {
      // iCloud takes the name before the @ for most accounts, and the
      // whole address for the others.
      const other =
        mailbox.kind === "icloud" &&
        caught instanceof NativeMailError &&
        caught.code === "login" &&
        mailbox.user !== mailbox.address;
      if (!other) {
        throw caught;
      }
      mailbox = { ...mailbox, user: mailbox.address };
      await native.open(mailbox);
    }
    // A record the settings do not take is not connected either.
    deps.keep(mailbox);
  } catch (caught) {
    await native.secretDelete(draft.id).catch(() => {});
    await native.close(draft.id).catch(() => {});
    const state: MailState =
      caught instanceof NativeMailError
        ? stateOf(caught, (deps.now ?? Date.now)())
        : { kind: "refused", reason: "unavailable" };
    return { ok: false, state };
  }
  await native.watch(mailbox.id).catch(() => {});
  return { ok: true, mailbox };
}

/**
 * Ends a mailbox on this device: the session in hand stops, the lease is
 * let go, the connection closes and the kept password is deleted. Every
 * step is taken, also when another fails. Stored mail stays.
 */
export async function endMailbox(
  deps: { native: Pick<MailNative, "close" | "secretDelete">; stop(): void; release(): Promise<void> },
  id: string,
): Promise<void> {
  deps.stop();
  // Asked for at once: at a sign-out the account's access ends right after.
  const released = deps.release().catch(() => {});
  await deps.native.close(id).catch(() => {});
  await deps.native.secretDelete(id).catch(() => {});
  await released;
}

/**
 * The shell's connection to the account's mailbox as a session's
 * transport. The connection is kept between sessions and opened again when
 * it was lost, closed, or stood too long to be trusted; the wait for new
 * mail starts with it.
 */
export function shellTransport(deps: {
  shell: MailShell;
  mailbox(): Mailbox | undefined;
  now(): number;
}): MailTransport {
  const { shell, mailbox, now } = deps;
  let opened: { id: string; where: string; folder: MailFolder; at: number } | undefined;
  const where = (held: Mailbox) => `${held.host}:${held.port}:${held.user}`;
  const closed = () => new NativeMailError("closed", "no mailbox is open");
  /** Runs a step on the open mailbox; a lost connection is opened again by the next session. */
  const step = async <T>(run: (id: string) => Promise<T>): Promise<T> => {
    if (!opened) {
      throw closed();
    }
    try {
      return await run(opened.id);
    } catch (caught) {
      if (caught instanceof NativeMailError && (caught.code === "closed" || caught.code === "timeout")) {
        opened = undefined;
      }
      throw caught;
    }
  };
  return {
    async open() {
      const held = mailbox();
      if (!held) {
        opened = undefined;
        throw closed();
      }
      if (opened && opened.id === held.id && opened.where === where(held) && now() - opened.at < REOPEN_MS) {
        return opened.folder;
      }
      opened = undefined;
      const folder = await shell.open(held);
      opened = { id: held.id, where: where(held), folder, at: now() };
      // Opening replaced the connection, and with it the wait that was on it.
      await shell.watch(held.id).catch(() => {});
      return folder;
    },
    listNew: (after, limit) => step((id) => shell.listNew(id, after, limit)),
    listOlder: (before, sinceMs, limit) => step((id) => shell.listOlder(id, before, sinceMs, limit)),
    fetch: (uid, offset, len) => step((id) => shell.fetch(id, uid, offset, len)),
    async close() {
      const id = opened?.id ?? mailbox()?.id;
      opened = undefined;
      if (id) {
        await shell.close(id);
      }
    },
  };
}
