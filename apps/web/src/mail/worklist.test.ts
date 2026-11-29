import { describe, expect, it } from "vitest";
import type { MailFolder, MailListed } from "../native";
import type { Cursor, Skipped } from "./mailbox";
import { skipKey } from "./mailbox";
import { cursorFor, nextCursor, planSession, SESSION_MAX, TRIES_MAX } from "./worklist";

const VALIDITY = 7;

function listed(uid: number, messageId: string | null = `<m${uid}@example.com>`): MailListed {
  return { uid, size: 1000, internalDateMs: 1_784_256_265_000, messageId, gmMsgId: null };
}

function folder(uidNext: number, uidValidity = VALIDITY): MailFolder {
  return { name: "INBOX", uidValidity, uidNext, exists: 172 };
}

const holdsNone = () => false;

describe("planSession", () => {
  it("puts new mail before history, each in the order it was listed", () => {
    const work = planSession([listed(101), listed(102)], [listed(99), listed(98)], holdsNone, [], VALIDITY);
    expect(work.map((message) => message.uid)).toEqual([101, 102, 99, 98]);
  });

  it("leaves out a message the library holds", () => {
    const held = new Set(["<m102@example.com>", "<m98@example.com>"]);
    const work = planSession(
      [listed(101), listed(102)],
      [listed(99), listed(98)],
      (key) => held.has(key),
      [],
      VALIDITY,
    );
    expect(work.map((message) => message.uid)).toEqual([101, 99]);
  });

  it("knows a held message by its header as the server sent it, a fold included", () => {
    const folded = listed(101, "\r\n <m101@example.com>");
    expect(planSession([folded], [], (key) => key === "<m101@example.com>", [], VALIDITY)).toEqual([]);
  });

  it("fetches a message that has no Message-ID: only its content can say whether it is held", () => {
    const work = planSession([listed(101, null), listed(102, "  ")], [], () => true, [], VALIDITY);
    expect(work.map((message) => message.uid)).toEqual([101, 102]);
  });

  it("leaves out a message that failed three times, and tries one that failed twice", () => {
    const skipped: Skipped[] = [
      { key: skipKey(VALIDITY, 101), reason: "timeout", tries: TRIES_MAX },
      { key: skipKey(VALIDITY, 102), reason: "timeout", tries: TRIES_MAX - 1 },
      // The same place under other UIDs is another message.
      { key: skipKey(VALIDITY + 1, 103), reason: "timeout", tries: TRIES_MAX },
    ];
    const work = planSession([listed(101), listed(102), listed(103)], [], holdsNone, skipped, VALIDITY);
    expect(work.map((message) => message.uid)).toEqual([102, 103]);
  });

  it("fetches a held email again while a file of it is still owed", () => {
    // The email is stored and an attachment of it is not: the failed try
    // that is noted for it says so, and handing the message in again
    // finishes it. Without the note, a held message is left alone.
    const held = () => true;
    const owed: Skipped[] = [{ key: skipKey(VALIDITY, 101), reason: "partial", tries: 1 }];
    expect(planSession([listed(101), listed(102)], [], held, owed, VALIDITY).map((message) => message.uid)).toEqual([
      101,
    ]);
    // Given up on, it is left alone like any other.
    const gaveUp: Skipped[] = [{ key: skipKey(VALIDITY, 101), reason: "partial", tries: TRIES_MAX }];
    expect(planSession([listed(101)], [], held, gaveUp, VALIDITY)).toEqual([]);
  });

  it("never plans more than one session's worth", () => {
    const many = Array.from({ length: SESSION_MAX + 40 }, (_, index) => listed(1000 + index));
    const work = planSession(many, [listed(99)], holdsNone, [], VALIDITY);
    expect(SESSION_MAX).toBe(500);
    expect(work.length).toBe(SESSION_MAX);
    expect(work[0]!.uid).toBe(1000);
  });
});

describe("cursorFor", () => {
  it("starts a folder nothing is known of at its next message, with all its history ahead", () => {
    expect(cursorFor(undefined, folder(4392))).toEqual({
      uidValidity: VALIDITY,
      newestUid: 4391,
      oldestUid: 4392,
      done: false,
    });
    // An empty folder's first message will be 1.
    expect(cursorFor(undefined, folder(1))).toEqual({ uidValidity: VALIDITY, newestUid: 0, oldestUid: 1, done: false });
  });

  it("goes on from the kept cursor while the folder's UIDs mean the same", () => {
    const kept: Cursor = { uidValidity: VALIDITY, newestUid: 4000, oldestUid: 3000, done: true };
    expect(cursorFor(kept, folder(4392))).toEqual(kept);
  });

  it("starts the folder again from nothing when its UIDVALIDITY changed", () => {
    const kept: Cursor = { uidValidity: VALIDITY, newestUid: 4000, oldestUid: 3000, done: true };
    expect(cursorFor(kept, folder(50, VALIDITY + 1))).toEqual({
      uidValidity: VALIDITY + 1,
      newestUid: 49,
      oldestUid: 50,
      done: false,
    });
  });
});

describe("nextCursor", () => {
  const start: Cursor = { uidValidity: VALIDITY, newestUid: 100, oldestUid: 90, done: false };
  const all = () => true;

  it("moves up past new mail and down past history that was fetched", () => {
    const next = nextCursor(start, [listed(101), listed(102)], [listed(89), listed(88)], all, false);
    expect(next).toEqual({ uidValidity: VALIDITY, newestUid: 102, oldestUid: 88, done: false });
  });

  it("stops before a message that still has to be fetched, on each side", () => {
    const failed = new Set([102, 88]);
    const next = nextCursor(
      start,
      [listed(101), listed(102), listed(103)],
      [listed(89), listed(88), listed(87)],
      (uid) => !failed.has(uid),
      false,
    );
    // 103 and 87 were stored, and the cursor still does not pass 102 and 88.
    expect(next).toEqual({ uidValidity: VALIDITY, newestUid: 101, oldestUid: 89, done: false });
  });

  it("stays where it is when nothing was listed", () => {
    expect(nextCursor(start, [], [], all, false)).toEqual(start);
  });

  it("is done with the history only when none is left and none failed", () => {
    expect(nextCursor(start, [], [], all, true).done).toBe(true);
    expect(nextCursor(start, [], [listed(89)], () => false, true).done).toBe(false);
    // Done stays done: only "fetch older mail" opens the history again.
    expect(nextCursor({ ...start, done: true }, [listed(101)], [], all, false).done).toBe(true);
  });

  it("takes the listings in any order", () => {
    const next = nextCursor(start, [listed(102), listed(101)], [listed(88), listed(89)], all, false);
    expect(next).toEqual({ uidValidity: VALIDITY, newestUid: 102, oldestUid: 88, done: false });
  });

  it("never leaves a message that still has to be fetched between its two ends", () => {
    // A small generator with a fixed seed: the same cases on every run.
    let seed = 20261128;
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % below;
    };
    for (let round = 0; round < 400; round++) {
      const cursor: Cursor = { uidValidity: VALIDITY, newestUid: 1000, oldestUid: 1000 - random(3), done: false };
      const newMail = Array.from({ length: random(8) }, (_, index) => listed(1001 + index * (1 + random(2))));
      const history = Array.from({ length: random(8) }, (_, index) =>
        listed(cursor.oldestUid - 1 - index * (1 + random(2))),
      );
      const everyUid = [...new Set([...newMail, ...history].map((message) => message.uid))];
      // Stored, held already, or failed: any mix.
      const settled = new Set(everyUid.filter(() => random(3) !== 0));
      const next = nextCursor(cursor, newMail, history, (uid) => settled.has(uid), random(2) === 0);
      expect(next.newestUid).toBeGreaterThanOrEqual(cursor.newestUid);
      expect(next.oldestUid).toBeLessThanOrEqual(cursor.oldestUid);
      for (const uid of everyUid) {
        if (uid >= next.oldestUid && uid <= next.newestUid) {
          expect(settled.has(uid), `round ${round}: ${uid} lies inside and was not fetched`).toBe(true);
        }
      }
      if (next.done) {
        expect(history.every((message) => settled.has(message.uid))).toBe(true);
      }
    }
  });
});
