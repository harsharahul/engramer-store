/**
 * What the app says about the fetch of the account's mailbox. The words
 * live here and nowhere else, one sentence per state, so every place that
 * shows the state says the same thing.
 */

import type { MailState } from "./live";
import { MAIL_SKIPPED_MAX, MAIL_TRIES_MAX, type Skipped } from "./mailbox";

const clockTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** What a device that cannot read a mailbox says about mail. */
export const WHO_FETCHES = "Mail is fetched by the Mac app. Mail it has fetched is here on every device.";
/** A mailbox is connected, and no session ran yet since the app opened. */
export const NOT_CHECKED = "Mail has not been checked since the app opened.";

/** The sentence for a state. `time` writes an instant as the person reads a clock. */
export function stateSentence(state: MailState, time: (ms: number) => string = clockTime): string {
  switch (state.kind) {
    case "off":
      return "No mailbox is connected.";
    case "idle":
      if (state.stopped) {
        return "The fetch was stopped. It goes on with Fetch mail now, or by itself within 15 minutes.";
      }
      return state.more
        ? "More mail is left to fetch. The fetch goes on within a minute."
        : `Mail is up to date. Last checked at ${time(state.lastChecked)}.`;
    case "fetching":
      return state.total > 0 ? `Fetching mail: ${state.done} of ${state.total}.` : "Fetching mail.";
    case "waiting":
      switch (state.reason) {
        case "another-device":
          return "Another of your devices is fetching mail. This Mac takes over when it stops.";
        case "locked":
          return "Mail is fetched while the vault is unlocked.";
        case "offline":
          return "The mail server or the vault's server could not be reached. The Mac tries again by itself.";
        case "throttled":
          return state.until === undefined
            ? "The mail server asked to slow down. The Mac tries again later."
            : `The mail server asked to slow down. The Mac tries again at ${time(state.until)}.`;
      }
      break;
    case "refused":
      switch (state.reason) {
        case "login":
          return "The mail server refused this password. Type the password again.";
        case "app-password":
          return "Gmail refused this password. Use an app password, not the password of the Google account.";
        case "no-secret":
          return "The account holds no password for this mailbox. Type it once, and your Macs fetch with it.";
        case "tls":
          return "This server's certificate could not be checked. No mail is fetched over a connection that is not safe.";
        case "unreachable":
          return "The mail server could not be reached. The Mac tries again by itself.";
        case "no-folder":
          return "The mailbox has no folder to read.";
        case "old-server":
          return "The vault's server is too old to fetch mail safely. Update the server, then fetch again.";
        case "unavailable":
          return WHO_FETCHES;
        case "skipped-full":
          return `${MAIL_SKIPPED_MAX} messages could not be fetched. Try them again or dismiss them below, then more mail is fetched.`;
      }
  }
  return "";
}

const emails = (count: number) => (count === 1 ? "1 email" : `${count} emails`);

/** The bell's line for a run of fetches, where it has something to say. */
export function fetchedLine(kept: number, gaveUp: number): string | undefined {
  if (kept > 0) {
    return gaveUp > 0 ? `Fetched ${emails(kept)}, ${gaveUp} could not be fetched` : `Fetched ${emails(kept)}`;
  }
  return gaveUp > 0 ? `${emails(gaveUp)} could not be fetched` : undefined;
}

/**
 * Whether Stop has a run to end: one is fetching, or goes on by itself
 * within a minute. The scheduler plans that minute for exactly this state
 * (idle, more mail left, not stopped).
 */
export function canStop(state: MailState): boolean {
  return state.kind === "fetching" || (state.kind === "idle" && state.more === true && !state.stopped);
}

/** Whether typing the mailbox's password is the step the state asks for. */
export function asksForPassword(state: MailState): boolean {
  return (
    state.kind === "refused" &&
    (state.reason === "login" || state.reason === "app-password" || state.reason === "no-secret")
  );
}

/** What went wrong with a message, by the reason it was given up on with. */
function kindOf(reason: string): "large" | "unreadable" | "partial" | "server" {
  if (reason === "too-large") {
    return "large";
  }
  if (reason === "unreadable") {
    return "unreadable";
  }
  return reason === "partial" ? "partial" : "server";
}

const WORDS: Record<ReturnType<typeof kindOf>, [one: string, many: string]> = {
  large: ["is larger than 50 MB", "are larger than 50 MB"],
  unreadable: ["could not be read", "could not be read"],
  partial: ["is stored without all of its files", "are stored without all of their files"],
  server: ["did not come from the mail server", "did not come from the mail server"],
};

/**
 * The sentence for the messages that were given up on, or none when there
 * are none. A message that will still be tried again is not one of them.
 */
export function skippedSentence(skipped: Skipped[]): string | undefined {
  const givenUp = skipped.filter((entry) => entry.tries >= MAIL_TRIES_MAX);
  if (givenUp.length === 0) {
    return undefined;
  }
  const counts = new Map<ReturnType<typeof kindOf>, number>();
  for (const entry of givenUp) {
    counts.set(kindOf(entry.reason), (counts.get(kindOf(entry.reason)) ?? 0) + 1);
  }
  if (givenUp.length === 1) {
    const [only] = counts.keys();
    return `1 message could not be fetched whole: it ${WORDS[only!][0]}.`;
  }
  const parts = (["large", "unreadable", "partial", "server"] as const)
    .filter((kind) => counts.has(kind))
    .map((kind) => `${counts.get(kind)} ${WORDS[kind][counts.get(kind) === 1 ? 0 : 1]}`);
  return `${givenUp.length} messages could not be fetched whole: ${parts.join(", ")}.`;
}

/**
 * The sentence for a mailbox that could not be connected, or a password
 * that could not be saved. Nothing is tried again by itself then, so the
 * sentence says what the person can do, and promises no retry.
 */
export function connectSentence(said: { state: MailState; record?: boolean; account?: boolean }): string {
  const { state } = said;
  if (said.record) {
    return "The mailbox could not be kept in the account's settings. Update the app on this Mac, then try again.";
  }
  if (said.account && state.kind === "waiting") {
    return "The vault's server could not be reached. Try again.";
  }
  if (state.kind === "refused") {
    switch (state.reason) {
      case "login":
        return "The mail server refused this user or password.";
      case "unreachable":
        return "The mail server could not be reached. Check the server and the port, then try again.";
      default:
        return stateSentence(state);
    }
  }
  if (state.kind === "waiting" && state.reason === "throttled") {
    return "The mail server asked to slow down. Try again in a few minutes.";
  }
  return "The mail server could not be reached. Check the server and the port, then try again.";
}
