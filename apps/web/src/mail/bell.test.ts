import { describe, expect, it } from "vitest";
import type { ActivityCounts, ActivityJob } from "../activity";
import { mailBell } from "./bell";
import type { MailState } from "./live";

/** The bell's one job slot, the wake lock, Profile's state and the storage figures, as the store holds them. */
function rig() {
  const t = {
    job: null as ActivityJob | null,
    lines: [] as ActivityCounts[],
    live: [] as MailState[],
    held: 0,
    usage: 0,
    stops: 0,
  };
  const bell = mailBell({
    slot: {
      job: () => t.job,
      begin: (job) => void (t.job = { ...job, startedAt: 0 }),
      update: (patch) => void (t.job = t.job ? { ...t.job, ...patch } : t.job),
      finishCounted(counts) {
        t.lines.push(counts);
        t.job = t.job?.kind === "fetching-mail" ? null : t.job;
      },
      clear: () => void (t.job = t.job?.kind === "fetching-mail" ? null : t.job),
    },
    live: (state) => void t.live.push(state),
    hold: () => void t.held++,
    release: () => void t.held--,
    refreshUsage: () => void t.usage++,
    stop: () => void t.stops++,
    locked: () => false,
    online: () => true,
  });
  return { t, bell };
}

const reading = (): ActivityJob => ({ kind: "processing", title: "Reading dates", done: 1, total: 9, failed: 0, startedAt: 0 });

describe("mailBell", () => {
  it("holds the wake lock once for a run and lets go once, and the storage figures follow its end", () => {
    const { t, bell } = rig();
    bell.begin(3);
    expect(t.held).toBe(1);
    expect(t.job).toMatchObject({ kind: "fetching-mail", title: "Fetching mail", done: 0, total: 3 });
    expect(t.live.at(-1)).toEqual({ kind: "fetching", done: 0, total: 3 });
    bell.update(2, 5, "Your receipt");
    expect(t.job).toMatchObject({ done: 2, total: 5, current: "Your receipt" });
    t.job!.stop!();
    expect(t.stops).toBe(1);
    bell.finish({ kept: 4, gaveUp: 1 });
    expect(t.held).toBe(0);
    expect(t.usage).toBe(1);
    expect(t.lines).toEqual([{ done: 4, failed: 1 }]);
    expect(t.job).toBeNull();
  });

  it("another job in the slot does not hide the run: Profile follows the run, and the bell shows it again once the slot is free", () => {
    const { t, bell } = rig();
    bell.begin(500);
    // Between two parts of the run the new mail is read: that job takes the slot.
    t.job = reading();
    bell.update(510, 1000);
    expect(t.live.at(-1)).toEqual({ kind: "fetching", done: 510, total: 1000 });
    expect(t.job).toEqual(reading());
    // The reading ends; the next count shows the run again, without a second wake lock.
    t.job = null;
    bell.update(520, 1000);
    expect(t.job).toMatchObject({ kind: "fetching-mail", done: 520, total: 1000 });
    expect(t.held).toBe(1);
  });

  it("the end of a run leaves another kind's job in the slot", () => {
    const { t, bell } = rig();
    bell.begin(2);
    t.job = reading();
    bell.finish({ kept: 2, gaveUp: 0 });
    expect(t.job).toEqual(reading());
    expect(t.lines).toEqual([{ done: 2, failed: 0 }]);
    // Nothing kept: no line, and still the other job stays.
    bell.begin(1);
    t.job = reading();
    bell.finish({ kept: 0, gaveUp: 0 });
    expect(t.lines).toHaveLength(1);
    expect(t.job).toEqual(reading());
    expect(t.usage).toBe(2);
    expect(t.held).toBe(0);
  });
});
