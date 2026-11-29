/**
 * What one fetch session will do, and how far the fetch has come after it.
 *
 * A session lists what is new (above the cursor) and a part of the
 * folder's history (below it), and fixes its work before it fetches
 * anything: new mail first, then history newest first, and never a message
 * the library already holds or one that was given up on. So a session is
 * finite, and a session with nothing to do does nothing.
 *
 * The cursor moves only past messages that are settled: stored, held
 * already, or given up on. A message that failed and will be tried again
 * stops the cursor on its side, so the next session lists it again. No
 * message that still has to be fetched ever lies between the cursor's ends.
 */

import type { MailFolder, MailListed } from "../native";
import { dedupeKeyOfHeader } from "./importer";
import { MAIL_TRIES_MAX, skipKey, type Cursor, type Skipped } from "./mailbox";

/** The most messages one session fetches. A longer backlog takes further sessions. */
export const SESSION_MAX = 500;
/** After this many failed tries a message is given up on, and shown as skipped. */
export const TRIES_MAX = MAIL_TRIES_MAX;

/**
 * The cursor a session goes on from. A folder nothing is known of starts
 * at its next message, with all its history still ahead. A folder whose
 * UIDVALIDITY changed is such a folder: its UIDs name other messages now.
 */
export function cursorFor(kept: Cursor | undefined, folder: MailFolder): Cursor {
  if (kept && kept.uidValidity === folder.uidValidity) {
    return kept;
  }
  return { uidValidity: folder.uidValidity, newestUid: folder.uidNext - 1, oldestUid: folder.uidNext, done: false };
}

/** Whether a failed message was given up on. */
export function givenUp(skipped: Skipped[], uidValidity: number, uid: number): boolean {
  const key = skipKey(uidValidity, uid);
  return skipped.some((entry) => entry.key === key && entry.tries >= TRIES_MAX);
}

/** Whether a failed try is noted for a message that will be tried again. */
export function owed(skipped: Skipped[], uidValidity: number, uid: number): boolean {
  const key = skipKey(uidValidity, uid);
  return skipped.some((entry) => entry.key === key && entry.tries < TRIES_MAX);
}

/** Whether the library holds a listed message, as far as its Message-ID can say. */
export function heldAlready(message: MailListed, holds: (key: string) => boolean): boolean {
  // A message without a Message-ID is known only by its content, which a
  // listing does not hold: it is fetched, and the ingest says "present".
  const key = dedupeKeyOfHeader(message.messageId ?? undefined);
  return key !== undefined && holds(key);
}

/**
 * What one session will fetch, fixed at its start: new mail first, then
 * history newest first, each in the order it was listed; never a message
 * the library holds, never one that was given up on, and at most
 * `SESSION_MAX`. A held message with a failed try noted is the exception:
 * its email is stored and a file of it is still owed, and handing the
 * message in again finishes it.
 */
export function planSession(
  listedNew: MailListed[],
  listedOlder: MailListed[],
  holds: (key: string) => boolean,
  skipped: Skipped[],
  uidValidity: number,
): MailListed[] {
  return [...listedNew, ...listedOlder]
    .filter(
      (message) =>
        !givenUp(skipped, uidValidity, message.uid) &&
        (!heldAlready(message, holds) || owed(skipped, uidValidity, message.uid)),
    )
    .slice(0, SESSION_MAX);
}

/**
 * Where the cursor stands after a session. `settled` says whether a listed
 * message is stored, held already or given up on; `olderExhausted` says
 * that the listing of history came back empty, so none is left in the
 * window.
 */
export function nextCursor(
  cursor: Cursor,
  listedNew: MailListed[],
  listedOlder: MailListed[],
  settled: (uid: number) => boolean,
  olderExhausted: boolean,
): Cursor {
  let newestUid = cursor.newestUid;
  for (const uid of listedNew.map((message) => message.uid).sort((a, b) => a - b)) {
    if (uid <= newestUid) {
      continue;
    }
    if (!settled(uid)) {
      break;
    }
    newestUid = uid;
  }
  let oldestUid = cursor.oldestUid;
  let allSettled = true;
  for (const uid of listedOlder.map((message) => message.uid).sort((a, b) => b - a)) {
    if (uid >= oldestUid) {
      continue;
    }
    if (!settled(uid)) {
      allSettled = false;
      break;
    }
    oldestUid = uid;
  }
  return {
    uidValidity: cursor.uidValidity,
    newestUid,
    oldestUid,
    done: cursor.done || (olderExhausted && allSettled),
  };
}
