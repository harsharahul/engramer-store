import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ACTIVITY_LOG_LIMIT,
  describeProcessing,
  progressLabel,
  loadActivityLog,
  saveActivityLog,
  unreadCount,
  withCounted,
  withEntry,
  type ActivityCounts,
  type ActivityEntry,
} from "./activity";

const entry = (id: string, unread = true): ActivityEntry => ({
  id,
  at: Number(id),
  kind: "processing",
  title: `t${id}`,
  unread,
});

// The log lives in localStorage; give the node test environment one.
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

describe("the activity log", () => {
  beforeEach(() => localStorage.clear());

  it("keeps the newest first and never more than the cap", () => {
    let log: ActivityEntry[] = [];
    for (let i = 0; i < ACTIVITY_LOG_LIMIT + 5; i++) {
      log = withEntry(log, entry(String(i)));
    }
    expect(log).toHaveLength(ACTIVITY_LOG_LIMIT);
    expect(log[0]!.id).toBe(String(ACTIVITY_LOG_LIMIT + 4));
  });

  it("survives a reload per account and counts what is unread", () => {
    const log = withEntry(withEntry([], entry("1")), entry("2", false));
    saveActivityLog("a@example.com", log);
    expect(loadActivityLog("a@example.com")).toEqual(log);
    expect(loadActivityLog("b@example.com")).toEqual([]);
    expect(unreadCount(log)).toBe(1);
  });
});

describe("a counted line", () => {
  // A morning, in the device's own day.
  const at = (hour: number, minute = 0, day = 20) => new Date(2027, 0, day, hour, minute).getTime();
  const fetched = (counts: ActivityCounts) => `Fetched ${counts.done}, lost ${counts.failed}`;
  const mail = (id: string, when: number, counts: ActivityCounts, unread = true): ActivityEntry & { counts: ActivityCounts } => ({
    id,
    at: when,
    kind: "fetching-mail",
    title: fetched(counts),
    counts,
    unread,
  });
  /** A mail line as a version from before counted lines wrote it. */
  const uncounted = (id: string, when: number): ActivityEntry => ({
    id,
    at: when,
    kind: "fetching-mail",
    title: "Fetched 2 emails",
    unread: true,
  });

  it("adds into the newest unread line of its kind from the same day, and moves it to the top", () => {
    const log = [entry("5"), mail("m1", at(9), { done: 3, failed: 0 }), mail("m0", at(8), { done: 1, failed: 0 })];
    const next = withCounted(log, mail("m2", at(11, 52), { done: 2, failed: 1 }), fetched);
    expect(next.map((line) => line.id)).toEqual(["m1", "5", "m0"]);
    expect(next[0]).toEqual({
      id: "m1",
      at: at(11, 52),
      kind: "fetching-mail",
      title: "Fetched 5, lost 1",
      counts: { done: 5, failed: 1 },
      unread: true,
    });
    expect(unreadCount(next)).toBe(3);
  });

  it("leaves a line that was read, or from another day, alone", () => {
    const read = [mail("m1", at(9), { done: 3, failed: 0 }, false)];
    const afterRead = withCounted(read, mail("m2", at(10), { done: 1, failed: 0 }), fetched);
    expect(afterRead.map((line) => [line.id, line.title])).toEqual([
      ["m2", "Fetched 1, lost 0"],
      ["m1", "Fetched 3, lost 0"],
    ]);
    const yesterday = [mail("m1", at(23, 50, 19), { done: 3, failed: 0 })];
    const nextDay = withCounted(yesterday, mail("m2", at(0, 10), { done: 1, failed: 0 }), fetched);
    expect(nextDay.map((line) => line.id)).toEqual(["m2", "m1"]);
  });

  it("never adds into a line without counts: one an older version wrote", () => {
    const older = [uncounted("m1", at(9))];
    const next = withCounted(older, mail("m2", at(10), { done: 1, failed: 0 }), fetched);
    expect(next.map((line) => [line.id, line.title])).toEqual([
      ["m2", "Fetched 1, lost 0"],
      ["m1", "Fetched 2 emails"],
    ]);
  });

  it("never adds into a line of another kind", () => {
    const other: ActivityEntry = { ...mail("p1", at(9), { done: 4, failed: 0 }), kind: "importing" };
    const next = withCounted([other], mail("m2", at(10), { done: 1, failed: 0 }), fetched);
    expect(next.map((line) => line.id)).toEqual(["m2", "p1"]);
    expect(next[1]).toEqual(other);
  });

  it("keeps its counts through a reload", () => {
    const log = withCounted([], mail("m1", at(9), { done: 3, failed: 0 }), fetched);
    saveActivityLog("a@example.com", log);
    expect(loadActivityLog("a@example.com")[0]?.counts).toEqual({ done: 3, failed: 0 });
  });
});

describe("describeProcessing", () => {
  it("counts only what landed, names failures, and says when it stopped", () => {
    expect(
      describeProcessing({
        files: 500,
        previews: 500,
        text: 118,
        meaning: 500,
        tagged: 500,
        facts: 0,
        summaries: 0,
        summaryPaused: 0,
        failed: ["a.jpg", "b.jpg"],
        stopped: false,
        remaining: 0,
      }),
    ).toEqual({
      title: "Processed 500 files",
      detail: "500 previews · 118 with text · 500 by meaning · 500 tagged · 2 could not be processed: a.jpg, b.jpg",
    });
    expect(
      describeProcessing({
        files: 213,
        previews: 213,
        text: 0,
        meaning: 213,
        tagged: 213,
        facts: 0,
        summaries: 0,
        summaryPaused: 0,
        failed: [],
        stopped: true,
        remaining: 287,
      }),
    ).toEqual({
      title: "Stopped after 213 of 500",
      detail: "213 previews · 213 by meaning · 213 tagged · continues next time the app is open",
    });
    expect(
      describeProcessing({
        files: 0,
        previews: 0,
        text: 0,
        meaning: 0,
        tagged: 0,
        facts: 0,
        summaries: 0,
        summaryPaused: 0,
        failed: [],
        stopped: false,
        remaining: 0,
      }),
    ).toEqual({ title: "Nothing to fill in" });
  });
});

describe("describeProcessing with the assistant", () => {
  it("counts summaries and says when the model would not read in the background", () => {
    const described = describeProcessing({
      files: 12,
      previews: 0,
      text: 0,
      meaning: 0,
      tagged: 0,
      facts: 0,
      summaries: 9,
      summaryPaused: 3,
      failed: [],
      stopped: false,
      remaining: 0,
    });
    expect(described.title).toBe("Processed 12 files");
    expect(described.detail).toBe("9 summarized · 3 summaries wait for the app to be in front");
  });

  it("a pass that left every reading for the next open does not say there was nothing to do", () => {
    const described = describeProcessing({
      files: 0,
      previews: 0,
      text: 0,
      meaning: 0,
      tagged: 0,
      facts: 0,
      summaries: 0,
      summaryPaused: 0,
      failed: [],
      stopped: false,
      remaining: 0,
      readingsDeferred: 5,
    });
    expect(described).toEqual({
      title: "Reading continues next time the app is open",
      detail: "5 documents wait for the next open to be read",
    });
  });
});

describe("progressLabel", () => {
  it("counts against a known total", () => {
    expect(progressLabel(3, 10)).toBe("3 of 10");
  });

  it("says so far when the total is not known yet", () => {
    // A mailbox file does not say how many messages it holds until it is read.
    expect(progressLabel(41, 0)).toBe("41 so far");
  });
});

describe("readings left for the next open", () => {
  it("says how many documents wait to be read", () => {
    const described = describeProcessing({
      files: 40,
      previews: 0,
      text: 0,
      meaning: 0,
      tagged: 0,
      facts: 0,
      summaries: 40,
      summaryPaused: 0,
      failed: [],
      stopped: false,
      remaining: 0,
      readingsDeferred: 12,
    });
    expect(described.detail).toContain("12 documents wait for the next open to be read");
  });
});
