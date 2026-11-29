/**
 * The account's mailbox on this device, put together: the record in the
 * account's settings, the account's sealed password, the shell's
 * connection, the lease, the sessions and what starts them.
 *
 * The password is typed once and kept by the account; the shell's keychain
 * holds a copy. A device with no copy, or with one the mail server refuses
 * while the account holds a newer one, takes the account's. A mailbox that
 * has ended (it is named in the record's `ended`) takes its password off
 * the account, on whichever device hears of it first.
 *
 * The app hands in what only it has (the signed-in account, the library,
 * the activity panel) and tells this part what happens: the library is
 * ready, the mail server told of a message, a minute passed, the record
 * changed, the person asks. This part decides what follows.
 */

import {
  connectMailbox,
  endMailbox,
  fetchRun,
  mailScheduler,
  runMailSession,
  shellTransport,
  type MailNative,
  type MailShell,
  type MailState,
  type PasswordTrouble,
  type RunPort,
  type SessionEnd,
} from "./live";
import type { MailIngest } from "./importer";
import { OldServer } from "./lease";
import {
  cachedStamp,
  dropPendingRemoval,
  noteCached,
  notePendingRemoval,
  pendingRemovals,
  type AccountSecrets,
} from "./secret";
import {
  connectMail,
  disconnectMail,
  leaseName,
  loadMail,
  MAIL_WINDOW_DAYS,
  mailboxOf,
  saveProgress,
  type Cursor,
  type Mailbox,
} from "./mailbox";

/** How long a sign-out waits for the session in hand to end. */
const END_WAIT_MS = 5_000;
/** The shell ticks every minute while it watches; past this, the page's clock counts. */
const SHELL_TICK_GRACE_MS = 90_000;
/** "Fetch older mail" moves the window back no further than this. */
const WINDOW_MOST_DAYS = 50 * MAIL_WINDOW_DAYS;

export interface WirePorts {
  shell: MailShell & MailNative;
  /** The account's sealed passwords. */
  secrets: AccountSecrets;
  /** Whether this app can read a mailbox (the Mac app). */
  available(): boolean;
  /** The signed-in account, if there is one. */
  account(): string | undefined;
  /** Brings the library and the account's settings in step with the server; rejects when it cannot. */
  inStep(): Promise<void>;
  /** The path that stores a message into a folder of the library. */
  ingest(folderPath: string[]): MailIngest;
  /** Runs a piece of mail work after the one before it: an import and a session share the library's check for duplicates. */
  serial<T>(run: () => Promise<T>): Promise<T>;
  lease: {
    acquire(name: string): Promise<{ held: boolean; until: number }>;
    release(name: string): Promise<void>;
  };
  /** The bell's job for a run of fetches: one job, one line, however many fetches follow each other. */
  activity: RunPort;
  /** Tells the app what the fetch is doing. */
  tell(state: MailState): void;
  now(): number;
}

export interface MailWiring {
  /** The library is open and loaded: sessions may run. */
  ready(): void;
  /** The mail server told of a new message in this mailbox. */
  changed(mailboxId: string): void;
  /** A minute passed while this mailbox is watched. */
  tick(mailboxId: string): void;
  /**
   * A minute passed by the page's own clock. It counts only while the
   * shell sends no tick: before a connection is open, after one failed, or
   * after a sign-out. A hidden window's timers run slower, so the shell's
   * tick is preferred whenever there is one.
   */
  pageTick(): void;
  /** The network is back. */
  online(): void;
  /** The account's mailbox record changed, on this device or by the account's settings. */
  recordChanged(): Promise<void>;
  connect(draft: Mailbox, secret: string): ReturnType<typeof connectMailbox>;
  /** The password for the connected mailbox, typed on a device that does not keep it. */
  retype(secret: string): ReturnType<typeof connectMailbox>;
  /** Disconnects the mailbox. The mail already kept stays. */
  disconnect(): Promise<void>;
  /** "Fetch mail now". */
  fetchNow(): void;
  /** "Fetch older mail": a year more of the mailbox's history. */
  older(): void;
  /** Tries the messages that were given up on again. */
  retrySkipped(): void;
  /** Empties the list of messages that were given up on, and fetches none of them. */
  dismissSkipped(): void;
  /** Stop: the session in hand ends after its messages in hand. */
  stop(): void;
  /**
   * A sign-out, or a switch of account or of server: the mailbox ends on
   * this device. Called while the account can still reach the server.
   */
  end(): Promise<void>;
  /** Resolves when no session runs and no password is being taken off the account. */
  settled(): Promise<void>;
}

export function wireMail(ports: WirePorts): MailWiring {
  const { shell } = ports;
  const held = (): Mailbox | undefined => {
    const account = ports.account();
    return account ? mailboxOf(loadMail(account)) : undefined;
  };
  /**
   * The mailbox this device acts for: what a sign-out, or a disconnect on
   * another device, ends here. Learned when the library is ready, when a
   * session starts and when the record changes.
   */
  let known: string | undefined;

  /**
   * Puts the account's password in the shell's keeping, where it may help:
   * any one when the shell has none, and only a newer one than the copy it
   * tried when the mail server refused that copy. Where the server cannot
   * say, a missing password waits ("waiting", tried again by itself), and a
   * refused one stays refused: the copy the mail server refused is never
   * tried again by itself. A password that arrives after the mailbox ended
   * here, or after a sign-out, is not kept.
   */
  const recover = async (mailbox: Mailbox, code: PasswordTrouble): Promise<boolean> => {
    const account = ports.account();
    if (!account) {
      return false;
    }
    let item: Awaited<ReturnType<AccountSecrets["read"]>>;
    try {
      item = await ports.secrets.read(mailbox);
    } catch (caught) {
      if (caught instanceof OldServer || code !== "no-secret") {
        return false;
      }
      throw new Error("the account's password could not be read");
    }
    if (ports.account() !== account || held()?.id !== mailbox.id) {
      return false;
    }
    if (!item || (code !== "no-secret" && item.updatedAt <= cachedStamp(account, mailbox.id))) {
      return false;
    }
    await shell.secretStore(mailbox.id, mailbox.host, item.secret);
    noteCached(account, mailbox.id, item.updatedAt);
    return true;
  };

  const transport = shellTransport({ shell, mailbox: held, now: ports.now, recover });

  /** Mailboxes this device disconnected itself: their end is certain, whatever the record's list keeps. */
  const endedHere = new Set<string>();

  /** Takes a mailbox's password off the account; one that cannot go now waits for the next sweep. */
  const takeOff = async (account: string, id: string): Promise<void> => {
    try {
      await ports.secrets.remove(id);
      dropPendingRemoval(account, id);
    } catch {
      notePendingRemoval(account, id);
    }
  };

  /**
   * Takes the passwords of mailboxes that have ended off the account: the
   * ones this device could not take off before, and the ones the record
   * names as ended.
   */
  let sweeping: Promise<void> | undefined;
  const sweep = (): void => {
    const account = ports.account();
    if (!account || sweeping) {
      return;
    }
    const ended = loadMail(account)?.ended ?? [];
    const pending = pendingRemovals(account);
    if (ended.length === 0 && pending.length === 0) {
      return;
    }
    sweeping = (async () => {
      for (const id of pending) {
        await ports.secrets.remove(id);
        dropPendingRemoval(account, id);
      }
      if (ended.length > 0) {
        const ids = await ports.secrets.ids();
        await Promise.all(ids.filter((id) => ended.includes(id)).map((id) => ports.secrets.remove(id)));
      }
    })()
      .catch(() => {
        // The next sweep tries again.
      })
      .finally(() => {
        sweeping = undefined;
      });
  };
  /** What hears the minute tick: the session that runs, to keep its lease. */
  const ticking = new Set<() => void>();
  /** When the shell last sent a tick; the page's clock stands in when it has not for a while. */
  let lastShellTick = Number.NEGATIVE_INFINITY;

  /** One bell job for the fetches that follow each other; the scheduler says when a run ends. */
  const run = fetchRun(ports.activity);

  const session = async (signal: AbortSignal): Promise<SessionEnd> => {
    const account = ports.account();
    const mine = held();
    if (!account || !mine) {
      return { state: { kind: "off" }, more: false };
    }
    known ??= mine.id;
    if (!ports.available()) {
      return { state: { kind: "refused", reason: "unavailable" }, more: false };
    }
    const name = leaseName(mine);
    return runMailSession({
      transport,
      library: async (mailbox) => {
        await ports.inStep();
        return ports.ingest(["Mail", mailbox.address]);
      },
      settings: {
        mailbox: held,
        save: (change) => saveProgress(account, mine.id, change, ports.now()),
      },
      lease: { acquire: () => ports.lease.acquire(name), release: () => ports.lease.release(name) },
      activity: run.session,
      now: ports.now,
      signal,
      onTick(run) {
        ticking.add(run);
        return () => void ticking.delete(run);
      },
    });
  };

  const scheduler = mailScheduler({
    session: (signal) => ports.serial(() => session(signal)),
    tell: (state) => ports.tell(state),
    ended: () => run.ended(),
    now: ports.now,
  });

  /** Ends a mailbox on this device. The shell closes its connection, so the page forgets it too. */
  const endHere = (id: string): Promise<void> => {
    transport.forget?.();
    return endMailbox(
      { native: shell, stop: () => scheduler.stop(), release: () => ports.lease.release(leaseName({ id })) },
      id,
    );
  };

  const recordChanged = async (): Promise<void> => {
    const now = held()?.id;
    if (now === known) {
      // The fetch's own progress, or a word that changes nothing here.
      return;
    }
    const before = known;
    known = now;
    if (before) {
      // Disconnected, here or on another device, or another mailbox took
      // its place. Only a certain end takes the password off the account:
      // this device disconnected it, the record names it as ended, or the
      // record holds another mailbox now. A record this build cannot read
      // is no end.
      const account = ports.account();
      const over =
        endedHere.delete(before) ||
        (account !== undefined && (loadMail(account)?.ended ?? []).includes(before)) ||
        (now !== undefined && now !== before);
      const removed = account !== undefined && over ? takeOff(account, before) : Promise.resolve();
      if (ports.available()) {
        await endHere(before);
      } else {
        scheduler.stop();
      }
      await removed;
    }
    if (now) {
      scheduler.trigger("open");
    } else {
      ports.tell({ kind: "off" });
    }
  };

  /** Changes the connected mailbox's record; false when there is none to change. */
  const change = (apply: (mailbox: Mailbox) => Mailbox): boolean => {
    const account = ports.account();
    const mine = held();
    return account !== undefined && mine !== undefined && saveProgress(account, mine.id, apply, ports.now());
  };
  const eachCursor = (mailbox: Mailbox, apply: (cursor: Cursor) => Cursor): Mailbox => ({
    ...mailbox,
    cursor: Object.fromEntries(Object.entries(mailbox.cursor).map(([folder, cursor]) => [folder, apply(cursor)])),
  });

  const keepSecret = async (
    mailbox: Mailbox,
    secret: string,
    keep: (mailbox: Mailbox) => void,
    again = false,
  ) => {
    const account = ports.account();
    const share = async (box: Mailbox, typed: string) => {
      const stamp = await ports.secrets.write(box, typed);
      if (account) {
        noteCached(account, box.id, stamp);
      }
    };
    const said = await connectMailbox({ native: shell, keep, share, now: ports.now, again }, mailbox, secret);
    if (!said.ok && said.record && !again) {
      // The account took the password, and the settings refused the record.
      await ports.secrets.remove(mailbox.id).catch(() => {});
    }
    if (said.ok) {
      await recordChanged();
      scheduler.trigger("manual");
    }
    return said;
  };

  return {
    ready() {
      known ??= held()?.id;
      sweep();
      scheduler.trigger("unlock");
    },
    changed(mailboxId) {
      if (mailboxId === held()?.id) {
        scheduler.trigger("changed");
      }
    },
    tick(mailboxId) {
      if (mailboxId === held()?.id) {
        lastShellTick = ports.now();
        ticking.forEach((run) => run());
        scheduler.tick();
      }
    },
    pageTick() {
      if (!held() || ports.now() - lastShellTick < SHELL_TICK_GRACE_MS) {
        return;
      }
      ticking.forEach((run) => run());
      scheduler.tick();
    },
    online() {
      sweep();
      scheduler.trigger("online");
    },
    recordChanged,
    async connect(draft, secret) {
      const account = ports.account();
      if (!account || !ports.available()) {
        return { ok: false, state: { kind: "refused", reason: "unavailable" } };
      }
      return keepSecret(draft, secret, (mailbox) => connectMail(account, mailbox, ports.now()));
    },
    async retype(secret) {
      const mine = held();
      if (!mine || !ports.available()) {
        return { ok: false, state: { kind: "refused", reason: "unavailable" } };
      }
      // The record stays as it is; a login under another name is kept with it.
      const account = ports.account();
      return keepSecret(
        mine,
        secret,
        (mailbox) => {
          if (account && mailbox.user !== mine.user) {
            saveProgress(account, mine.id, (kept) => ({ ...kept, user: mailbox.user }), ports.now());
          }
        },
        true,
      );
    },
    async disconnect() {
      const account = ports.account();
      const mine = held();
      if (!account || !mine) {
        return;
      }
      endedHere.add(mine.id);
      disconnectMail(account, ports.now());
      await recordChanged();
    },
    fetchNow: () => scheduler.trigger("manual"),
    older() {
      // The window moves back a year, and the history is walked again
      // from the newest message down. Only below the old end would not do:
      // a message with an old day and a high UID (mail that was moved into
      // the folder) lies inside the part already walked, where the first
      // window passed it by. What the library holds is only listed.
      const moved = change((mailbox) =>
        eachCursor({ ...mailbox, windowDays: Math.min(mailbox.windowDays + MAIL_WINDOW_DAYS, WINDOW_MOST_DAYS) }, (cursor) => ({
          ...cursor,
          oldestUid: cursor.newestUid + 1,
          done: false,
        })),
      );
      if (moved) {
        scheduler.trigger("manual");
      }
    },
    retrySkipped() {
      // The list is emptied and the history is walked again from the
      // newest message down. What the library holds is only listed; what
      // it does not hold, the skipped messages among it, is fetched.
      const emptied = change((mailbox) =>
        eachCursor({ ...mailbox, skipped: [] }, (cursor) => ({ ...cursor, oldestUid: cursor.newestUid + 1, done: false })),
      );
      if (emptied) {
        scheduler.trigger("manual");
      }
    },
    dismissSkipped() {
      change((mailbox) => ({ ...mailbox, skipped: [] }));
    },
    stop: () => scheduler.stop(),
    async end() {
      const id = known ?? held()?.id;
      known = undefined;
      if (!id) {
        scheduler.stop();
        return;
      }
      // Stopped first, so that a run that ends here says "off" last, not "stopped".
      scheduler.stop();
      ports.tell({ kind: "off" });
      if (ports.available()) {
        await endHere(id);
      }
      // The session in hand ends by itself now: it hands nothing more in.
      // It is waited for, but not for long: a sign-out does not hang on it.
      await Promise.race([scheduler.settled(), new Promise<void>((resolve) => setTimeout(resolve, END_WAIT_MS))]);
    },
    async settled() {
      await Promise.all([scheduler.settled(), sweeping]);
    },
  };
}
