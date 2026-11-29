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
 * typed once, goes to the shell's keeping and, sealed, to the account's;
 * no session ever holds it.
 */

import { NativeMailError, type MailFolder, type MailListed } from "../native";
import { MAIL_IN_FLIGHT, MESSAGE_MAX, type MailIngest, type MessageOrigin } from "./importer";
import { LEASE_MS, OldServer } from "./lease";
import {
  MAIL_SKIPPED_MAX,
  skipKey,
  withCursor,
  withoutSkipped,
  withSkipped,
  type Cursor,
  type Mailbox,
} from "./mailbox";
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
  | "unavailable"
  /** As many messages are given up on as the list of them holds: the person looks at them first. */
  | "skipped-full";

/** What the fetch of the account's mailbox is doing. */
export type MailState =
  | { kind: "off" }
  /**
   * No session runs. `more`: mail is left to fetch (a backlog, or a message
   * to try again), so this is not "up to date". `stopped`: the person
   * stopped the fetch.
   */
  | { kind: "idle"; lastChecked: number; kept: number; more?: boolean; stopped?: boolean }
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
  /** Forgets the connection it holds, so the next open makes a new one. Optional: a test's mailbox has none. */
  forget?(): void;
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

/** What a session, or a run of them, kept and gave up on. */
export interface SessionCounts {
  kept: number;
  gaveUp: number;
}

/** A session's part in the bell. */
export interface ActivityPort {
  begin(total: number): void;
  update(done: number, title?: string): void;
  /** Ends the session's part; the run says what it all came to. */
  finish(counts: SessionCounts): void;
  locked(): boolean;
  online(): boolean;
}

/** The bell's job for a run of sessions. */
export interface RunPort {
  begin(total: number): void;
  update(done: number, total: number, title?: string): void;
  /** Ends the job; the counts are the whole run's. */
  finish(counts: SessionCounts): void;
  locked(): boolean;
  online(): boolean;
}

/**
 * One bell job for the sessions of a run. The job opens with the first
 * session that has work and ends when the run ends; its total grows by
 * each session's work, and its count is the run's. A session that ends
 * early adds what it did, not what it planned.
 */
export function fetchRun(outer: RunPort): { session: ActivityPort; ended(): void } {
  let open = false;
  /** Done and counted in the run's earlier sessions. */
  let before = 0;
  let total = 0;
  let done = 0;
  let kept = 0;
  let gaveUp = 0;
  return {
    session: {
      begin(work) {
        total = before + work;
        done = 0;
        if (open) {
          outer.update(before, total);
        } else {
          open = true;
          outer.begin(total);
        }
      },
      update(count, title) {
        done = count;
        outer.update(before + count, total, title);
      },
      finish(counts) {
        before += done;
        total = before;
        done = 0;
        kept += counts.kept;
        gaveUp += counts.gaveUp;
      },
      locked: () => outer.locked(),
      online: () => outer.online(),
    },
    ended() {
      if (!open) {
        return;
      }
      const counts = { kept, gaveUp };
      open = false;
      before = total = done = kept = gaveUp = 0;
      outer.finish(counts);
    },
  };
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
  /**
   * Hears the minute tick for as long as the session runs; answers how to
   * stop hearing it. The session asks for its lease again on each tick, so
   * that a slow message does not let the lease run out.
   */
  onTick?: (run: () => void) => () => void;
}

/**
 * A session's hold on the mailbox's lease. The lease has a time, and the
 * session asks for it again before that is over: on the minute tick, and
 * at each of its own steps when the lease is old. A session acts (lists,
 * hands a message in) only while it is sure that it still holds the lease.
 */
interface Hold {
  /** Asks for the lease again. */
  renew(): Promise<void>;
  /** Whether this device still holds the lease; asks again first when it is old. */
  sure(): Promise<boolean>;
  /** Why the session cannot go on, where it is not sure. */
  state(): MailState;
}

function holdOn(lease: LeasePort, now: () => number): Hold {
  let at = now();
  let takenUntil: number | undefined;
  let asking: Promise<void> | undefined;
  const renew = (): Promise<void> => {
    asking ??= (async () => {
      try {
        const lent = await lease.acquire();
        if (lent.held) {
          at = now();
        } else {
          takenUntil = lent.until;
        }
      } catch {
        // The server could not be asked. The lease runs on to its time.
      } finally {
        asking = undefined;
      }
    })();
    return asking;
  };
  return {
    renew,
    async sure() {
      if (takenUntil === undefined && now() - at >= LEASE_RENEW_MS) {
        await renew();
      }
      return takenUntil === undefined && now() - at < LEASE_MS;
    },
    state: () =>
      takenUntil === undefined
        ? { kind: "waiting", reason: "offline" }
        : { kind: "waiting", reason: "another-device", until: takenUntil },
  };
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

async function underLease(deps: SessionDeps, hold: Hold): Promise<SessionEnd> {
  const { transport, settings, activity, now, signal } = deps;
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
  // Coming in step can take long: nothing is listed without the lease.
  if (!(await hold.sure())) {
    return { state: hold.state(), more: false };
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
  /** The folder's cursor was changed from outside while the session ran. */
  let superseded = false;
  const save = () => {
    const cursor = nextCursor(start, listedNew, listedOlder, (uid) => settled.has(uid), olderExhausted);
    if (notes.length === 0 && saved && sameCursor(saved, cursor)) {
      return;
    }
    const pending = notes.splice(0);
    let theirs = false;
    const kept = settings.save((held) => {
      const noted = pending.reduce((changed, note) => note(changed), held);
      // The cursor is this session's to move only while it is the one the
      // session last saw. A cursor that was changed meanwhile (the person
      // asked for older mail, or for the skipped messages again) is a
      // newer word: it stays, and the session ends.
      const now = held.cursor[folder.name];
      if (saved ? !now || !sameCursor(now, saved) : now !== undefined) {
        theirs = true;
        return noted;
      }
      return withCursor(noted, folder.name, cursor);
    });
    if (!kept) {
      // Another device disconnected the mailbox, or connected another one.
      gone = true;
    } else if (theirs) {
      superseded = true;
    } else {
      saved = cursor;
    }
  };

  let early: MailState | undefined;
  /**
   * Whether the session was ended from outside: the app locked or signed
   * out (its keys are gone and the shell's connection is closed), or the
   * person said stop. What fails after that says nothing against a message.
   */
  const ended = (): boolean => {
    if (activity.locked()) {
      early ??= { kind: "waiting", reason: "locked" };
      return true;
    }
    return signal.aborted;
  };

  /**
   * Notes a failed try, and answers what became of the message: given up
   * on, or to be tried again. A list that is full of given-up messages
   * takes no further one: the message stays to be fetched, and the session
   * says that the person has to look at the list first. No message is
   * dropped from the list to make room, and none is passed over unnamed.
   */
  const failed = (message: MailListed, reason: string, atLeast = 0): "given-up" | "again" => {
    const key = skipKey(folder.uidValidity, message.uid);
    const count = Math.max((tries.get(key) ?? 0) + 1, atLeast);
    if (count < TRIES_MAX) {
      tries.set(key, count);
      notes.push((held) => withSkipped(held, key, reason, atLeast));
      return "again";
    }
    const givenUpOn = [...tries].filter(([other, counted]) => other !== key && counted >= TRIES_MAX).length;
    if (givenUpOn >= MAIL_SKIPPED_MAX) {
      early = { kind: "refused", reason: "skipped-full" };
      return "again";
    }
    tries.set(key, count);
    notes.push((held) => withSkipped(held, key, reason, atLeast));
    return "given-up";
  };

  const fetchAndStore = async (message: MailListed): Promise<"settled" | "given-up" | "again"> => {
    if (message.size > MESSAGE_MAX) {
      return failed(message, "too-large", TRIES_MAX);
    }
    let raw: Uint8Array;
    try {
      raw = await fetchWhole(transport, message);
    } catch (caught) {
      if (ended()) {
        return "again";
      }
      if (caught instanceof TooLarge) {
        return failed(message, "too-large", TRIES_MAX);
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
      return failed(message, code);
    }
    // The bytes are in hand. They are handed in only while this device
    // has the keys and still holds the lease: another device that took
    // the lease fetches the message itself.
    if (ended()) {
      return "again";
    }
    if (!(await hold.sure())) {
      early ??= hold.state();
      return "again";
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
    let said: Awaited<ReturnType<MailIngest["ingest"]>>;
    try {
      said = await ingest.ingest(raw, origin, name);
      // The email is stored and a file of it is not: the bytes in hand
      // are handed in again, which finishes it.
      for (let again = 1; said === "partial" && again < TRIES_MAX; again++) {
        said = await ingest.ingest(raw, origin, name);
      }
    } catch {
      // The message could not even be taken apart. Counted, so that the
      // same message is not fetched in every session for ever.
      return ended() ? "again" : failed(message, "unreadable");
    }
    if (said === "unstored" || said === "partial") {
      if (ended()) {
        return "again";
      }
      // The library did not take the email, or a file of it: trouble with
      // the storage, which the session waits out.
      early ??= { kind: "waiting", reason: "offline" };
      // A file that is still owed is tried in three sessions: the email is
      // held, and the note is what has the message fetched again. An email
      // that was not taken at all has nothing counted against it.
      return said === "partial" ? failed(message, "partial") : "again";
    }
    if (said === "skipped") {
      return failed(message, "unreadable");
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
  /** One message, to whatever end. It never rejects. */
  const one = async (message: MailListed): Promise<void> => {
    try {
      const outcome = await fetchAndStore(message);
      if (outcome === "again") {
        return;
      }
      settled.add(message.uid);
      gaveUp += outcome === "given-up" ? 1 : 0;
      done++;
      unsaved++;
      activity.update(done);
      if (unsaved >= SAVE_EVERY && !gone && !superseded) {
        unsaved = 0;
        save();
      }
    } catch {
      // The cursor could not be saved, or the activity not told: the
      // session ends, and what is not saved is listed again.
      early ??= { kind: "waiting", reason: "offline" };
    }
  };

  const begun = work.length > 0;
  if (begun) {
    activity.begin(work.length);
  }
  try {
    const inFlight = new Set<Promise<void>>();
    for (const message of work) {
      while (inFlight.size >= MAIL_IN_FLIGHT) {
        await Promise.race(inFlight);
      }
      if (early || gone || superseded || ended()) {
        break;
      }
      if (!(await hold.sure())) {
        early = hold.state();
        break;
      }
      const task: Promise<void> = one(message).finally(() => inFlight.delete(task));
      inFlight.add(task);
    }
    await Promise.all(inFlight);
    if (!gone) {
      save();
    }
  } finally {
    // Also when the last save fails: the activity ends with the session.
    if (begun) {
      activity.finish({ kept: ingest.report.imported - keptBefore, gaveUp });
    }
  }
  const kept = ingest.report.imported - keptBefore;
  if (gone) {
    return { state: { kind: "off" }, more: false };
  }
  const cursor = saved ?? start;
  const more =
    superseded ||
    !cursor.done ||
    listedNew.length >= SESSION_MAX ||
    listed.some((message) => !settled.has(message.uid));
  const idle: MailState = {
    kind: "idle",
    lastChecked: now(),
    kept,
    ...(more ? { more: true } : {}),
    ...(signal.aborted ? { stopped: true } : {}),
  };
  return { state: early ?? idle, more };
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
  const hold = holdOn(lease, now);
  const unheard = deps.onTick?.(() => void hold.renew());
  try {
    return await underLease(deps, hold);
  } catch (caught) {
    return { state: stateOf(caught, now()), more: false };
  } finally {
    unheard?.();
    await lease.release();
  }
}

/** Why the scheduler is asked for a session. */
export type MailCause = "open" | "unlock" | "changed" | "online" | "manual";

export interface SchedulerPorts {
  /** Runs one session to its end. */
  session(signal: AbortSignal): Promise<SessionEnd>;
  /**
   * Tells the app how the session ended. An idle end that another session
   * follows at once is not told: the fetch goes on.
   */
  tell(state: MailState): void;
  /**
   * A run ended: no session follows at once or by the next tick, the run
   * met trouble, or it was stopped. A run is the sessions that follow each
   * other: at once, because mail came during one, or by the next tick,
   * because one ended with mail left to fetch.
   */
  ended?(): void;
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
const NEEDS_PERSON: readonly MailRefusal[] = [
  "login",
  "app-password",
  "no-secret",
  "old-server",
  "unavailable",
  "skipped-full",
];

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
  /** It was the person who asked: a refusal of the session in hand does not hold that one back. */
  let againByPerson = false;
  /** Ticks since the last session began. */
  let ticks = 0;
  /** Ticks until a session is tried again, after a loss or with a backlog. */
  let retryIn: number | undefined;
  /** Lost connections in a row. */
  let losses = 0;
  /** The end of a throttle's wait. */
  let notBefore = 0;
  let needsPerson = false;
  /** The run goes on by the next tick: the last session ended with mail left to fetch. */
  let chained = false;
  /** The last state told, which a Stop between two parts of a run says again as stopped. */
  let lastTold: MailState | undefined;

  const allowed = (byThePerson: boolean): boolean => byThePerson || (!needsPerson && ports.now() >= notBefore);
  const tell = (state: MailState) => {
    lastTold = state;
    ports.tell(state);
  };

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
    chained = !stopped && state.kind === "idle" && end.more;
  };

  const start = () => {
    ticks = 0;
    retryIn = undefined;
    again = false;
    againByPerson = false;
    const mine = new AbortController();
    controller = mine;
    const run = async () => {
      let end: SessionEnd;
      try {
        end = await ports.session(mine.signal);
      } catch {
        end = { state: { kind: "waiting", reason: "offline" }, more: false };
      }
      after(end, mine.signal.aborted);
      return end;
    };
    running = run().then((end) => {
      running = undefined;
      controller = undefined;
      const next = again && !mine.signal.aborted && allowed(againByPerson);
      // Trouble is told at once and ends the run, also where a session follows.
      const troubled = end.state.kind !== "idle";
      if (troubled || !next) {
        tell(end.state);
      }
      if (troubled || (!next && !chained)) {
        ports.ended?.();
      }
      if (next) {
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
        againByPerson ||= byThePerson;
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
      againByPerson = false;
      // The clock's check goes on, nothing sooner: also not the part of a run planned for the next tick.
      retryIn = undefined;
      if (controller) {
        controller.abort();
        return;
      }
      if (chained) {
        // Between two parts of a run: the run ends here.
        chained = false;
        if (lastTold?.kind === "idle") {
          tell({ ...lastTold, stopped: true });
        }
        ports.ended?.();
      }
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
 * How connecting a mailbox ended. Where it failed, `state` says what the
 * mail server or the shell said; `record` says that the account's settings
 * did not take the mailbox (a record a newer version of the app wrote);
 * `account` says that the account did not take the password (`state` says
 * why: the server could not be reached, or is too old).
 */
export type ConnectSaid =
  | { ok: true; mailbox: Mailbox }
  | { ok: false; state: MailState; record?: boolean; account?: true };

/** The account did not take the password. */
class NotShared extends Error {
  constructor(readonly old: boolean) {
    super("the account did not take the password");
    this.name = "NotShared";
  }
}

/**
 * Connects a mailbox: the password goes to the shell's keeping, the login
 * is checked, the password goes to the account, and only then the mailbox
 * is kept in the account's settings and watched. So no device sees a
 * mailbox whose password the account does not hold. A refused login, or
 * an account that did not take the password, keeps nothing.
 */
export async function connectMailbox(
  deps: {
    native: MailNative;
    keep(mailbox: Mailbox): void;
    /** Puts the password, sealed, on the account. */
    share(mailbox: Mailbox, secret: string): Promise<void>;
    now?: () => number;
    /**
     * The mailbox is connected already and its password is typed again:
     * the password stays in the shell's keeping unless the server itself
     * refused it, so trouble with the network does not cost the password.
     */
    again?: boolean;
  },
  draft: Mailbox,
  secret: string,
): Promise<ConnectSaid> {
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
    try {
      await deps.share(mailbox, secret);
    } catch (caught) {
      throw new NotShared(caught instanceof OldServer);
    }
    // A record the settings do not take is not connected either.
    deps.keep(mailbox);
  } catch (caught) {
    const refused =
      caught instanceof NativeMailError && (caught.code === "login" || caught.code === "app-password");
    if (!deps.again || refused) {
      await native.secretDelete(draft.id).catch(() => {});
      await native.close(draft.id).catch(() => {});
    }
    if (caught instanceof NativeMailError) {
      return { ok: false, state: stateOf(caught, (deps.now ?? Date.now)()) };
    }
    if (caught instanceof NotShared) {
      const state: MailState = caught.old ? { kind: "refused", reason: "old-server" } : { kind: "waiting", reason: "offline" };
      return { ok: false, state, account: true };
    }
    // The account's settings did not take the record.
    return { ok: false, state: { kind: "off" }, record: true };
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

/** What the shell answers when the password it keeps is missing or refused. */
export type PasswordTrouble = "no-secret" | "login" | "app-password";
const PASSWORD_TROUBLE: readonly string[] = ["no-secret", "login", "app-password"] satisfies PasswordTrouble[];

/**
 * The shell's connection to the account's mailbox as a session's
 * transport. The connection is kept between sessions and opened again when
 * it was lost, closed, or stood too long to be trusted; the wait for new
 * mail starts with it.
 *
 * Where the shell has no usable password, `recover` may put the account's
 * in its keeping; the connection is then opened once more, and only once.
 */
export function shellTransport(deps: {
  shell: MailShell;
  mailbox(): Mailbox | undefined;
  now(): number;
  /** True when it put a password in the shell's keeping. */
  recover?(mailbox: Mailbox, code: PasswordTrouble): Promise<boolean>;
}): MailTransport {
  const { shell, mailbox, now, recover } = deps;
  const openOnce = async (held: Mailbox): Promise<MailFolder> => {
    try {
      return await shell.open(held);
    } catch (caught) {
      if (
        recover &&
        caught instanceof NativeMailError &&
        PASSWORD_TROUBLE.includes(caught.code) &&
        (await recover(held, caught.code as PasswordTrouble))
      ) {
        return shell.open(held);
      }
      throw caught;
    }
  };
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
      const folder = await openOnce(held);
      opened = { id: held.id, where: where(held), folder, at: now() };
      // Opening replaced the connection, and with it the wait that was on it.
      await shell.watch(held.id).catch(() => {});
      return folder;
    },
    listNew: (after, limit) => step((id) => shell.listNew(id, after, limit)),
    listOlder: (before, sinceMs, limit) => step((id) => shell.listOlder(id, before, sinceMs, limit)),
    fetch: (uid, offset, len) => step((id) => shell.fetch(id, uid, offset, len)),
    forget() {
      opened = undefined;
    },
    async close() {
      const id = opened?.id ?? mailbox()?.id;
      opened = undefined;
      if (id) {
        await shell.close(id);
      }
    },
  };
}
