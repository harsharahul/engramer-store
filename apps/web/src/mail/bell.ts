/**
 * A run of mail fetches as the bell and Profile show it.
 *
 * The bell has one job slot. The run opens the mail job when it begins;
 * another job (reading the mail just fetched, an import) may take the slot
 * between two parts of the run. Profile then still follows the run, and
 * the bell shows it again on its next count once the slot is free. The
 * run's end leaves a counted line and never removes another kind's job.
 * The wake lock is held once for the whole run, and the storage figures
 * are read again when the run ends.
 */

import type { ActivityCounts, ActivityJob } from "../activity";
import type { MailState, RunPort } from "./live";

const KIND = "fetching-mail" as const;

/** The bell's one job slot, as the store keeps it. */
export interface BellSlot {
  job(): ActivityJob | null;
  begin(job: Omit<ActivityJob, "startedAt">): void;
  update(patch: Partial<ActivityJob>): void;
  /** Ends the mail job with a counted line; a job of another kind keeps the slot. */
  finishCounted(counts: ActivityCounts): void;
  /** Ends the mail job with no line; a job of another kind keeps the slot. */
  clear(): void;
}

export interface MailBellDeps {
  slot: BellSlot;
  /** Tells Profile what the fetch is doing. */
  live(state: MailState): void;
  hold(): void;
  release(): void;
  refreshUsage(): void;
  /** Stop, as the bell's job offers it. */
  stop(): void;
  locked(): boolean;
  online(): boolean;
}

export function mailBell(deps: MailBellDeps): RunPort {
  const { slot } = deps;
  const open = (done: number, total: number) =>
    slot.begin({ kind: KIND, title: "Fetching mail", done, total, failed: 0, stop: () => deps.stop() });
  return {
    begin(total) {
      deps.hold();
      open(0, total);
      deps.live({ kind: "fetching", done: 0, total });
    },
    update(done, total, title) {
      deps.live({ kind: "fetching", done, total });
      if (slot.job() === null) {
        open(done, total);
      }
      if (slot.job()?.kind === KIND) {
        slot.update({ done, total, ...(title ? { current: title } : {}) });
      }
    },
    finish({ kept, gaveUp }) {
      deps.release();
      deps.refreshUsage();
      if (kept + gaveUp > 0) {
        slot.finishCounted({ done: kept, failed: gaveUp });
      } else {
        slot.clear();
      }
    },
    locked: () => deps.locked(),
    online: () => deps.online(),
  };
}
