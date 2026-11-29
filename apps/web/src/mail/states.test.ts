import { describe, expect, it } from "vitest";
import type { MailState } from "./live";
import type { Skipped } from "./mailbox";
import { asksForPassword, canStop, connectSentence, fetchedLine, skippedSentence, stateSentence } from "./states";

describe("fetchedLine", () => {
  it("says what a run kept and what it gave up on, and nothing for neither", () => {
    expect(fetchedLine(5, 0)).toBe("Fetched 5 emails");
    expect(fetchedLine(1, 0)).toBe("Fetched 1 email");
    expect(fetchedLine(2, 1)).toBe("Fetched 2 emails, 1 could not be fetched");
    expect(fetchedLine(0, 3)).toBe("3 emails could not be fetched");
    expect(fetchedLine(0, 0)).toBeUndefined();
  });
});

describe("canStop", () => {
  it("offers Stop while a run fetches or goes on within a minute, and not otherwise", () => {
    const at = 1_784_256_265_000;
    expect(canStop({ kind: "fetching", done: 1, total: 3 })).toBe(true);
    expect(canStop({ kind: "idle", lastChecked: at, kept: 500, more: true })).toBe(true);
    expect(canStop({ kind: "idle", lastChecked: at, kept: 500, more: true, stopped: true })).toBe(false);
    expect(canStop({ kind: "idle", lastChecked: at, kept: 0 })).toBe(false);
    expect(canStop({ kind: "waiting", reason: "offline" })).toBe(false);
    expect(canStop({ kind: "refused", reason: "login" })).toBe(false);
    expect(canStop({ kind: "off" })).toBe(false);
  });
});

const AT = 1_784_256_265_000;
/** A clock the tests can read: the minutes of the hour. */
const time = (ms: number) => `t${new Date(ms).getUTCMinutes()}`;

describe("stateSentence", () => {
  const says = (state: MailState) => stateSentence(state, time);

  it("says that no mailbox is connected", () => {
    expect(says({ kind: "off" })).toBe("No mailbox is connected.");
  });

  it("says when mail was last checked", () => {
    expect(says({ kind: "idle", lastChecked: AT, kept: 0 })).toBe("Mail is up to date. Last checked at t44.");
  });

  it("does not say up to date while more mail is left", () => {
    expect(says({ kind: "idle", lastChecked: AT, kept: 500, more: true })).toBe(
      "More mail is left to fetch. The fetch goes on within a minute.",
    );
    expect(says({ kind: "idle", lastChecked: AT, kept: 2, more: true, stopped: true })).toBe(
      "The fetch was stopped. It goes on with Fetch mail now, or by itself within 15 minutes.",
    );
  });

  it("says what to do when a mailbox could not be connected, and promises no retry", () => {
    const failed = (state: MailState, record = false) => connectSentence({ state, record });
    expect(failed({ kind: "refused", reason: "login" })).toBe("The mail server refused this user or password.");
    expect(failed({ kind: "refused", reason: "app-password" })).toBe(
      "Gmail refused this password. Use an app password, not the password of the Google account.",
    );
    for (const lost of [
      { kind: "refused", reason: "unreachable" },
      { kind: "waiting", reason: "offline" },
    ] satisfies MailState[]) {
      expect(failed(lost)).toBe("The mail server could not be reached. Check the server and the port, then try again.");
    }
    expect(failed({ kind: "waiting", reason: "throttled", until: AT })).toBe(
      "The mail server asked to slow down. Try again in a few minutes.",
    );
    expect(failed({ kind: "refused", reason: "tls" })).toBe(
      "This server's certificate could not be checked. No mail is fetched over a connection that is not safe.",
    );
    expect(failed({ kind: "off" }, true)).toBe(
      "The mailbox could not be kept in the account's settings. Update the app on this Mac, then try again.",
    );
    // The account could not take the password.
    expect(connectSentence({ state: { kind: "waiting", reason: "offline" }, account: true })).toBe(
      "The vault's server could not be reached. Try again.",
    );
    expect(connectSentence({ state: { kind: "refused", reason: "old-server" }, account: true })).toBe(
      "The vault's server is too old to fetch mail safely. Update the server, then fetch again.",
    );
    for (const sentence of [failed({ kind: "refused", reason: "unreachable" }), failed({ kind: "waiting", reason: "offline" })]) {
      expect(sentence).not.toMatch(/by itself|tries again/);
    }
  });

  it("counts a fetch that runs", () => {
    expect(says({ kind: "fetching", done: 3, total: 12 })).toBe("Fetching mail: 3 of 12.");
  });

  it("says who fetches while another device does", () => {
    expect(says({ kind: "waiting", reason: "another-device", until: AT })).toBe(
      "Another of your devices is fetching mail. This Mac takes over when it stops.",
    );
  });

  it("says that a locked vault fetches nothing", () => {
    expect(says({ kind: "waiting", reason: "locked" })).toBe("Mail is fetched while the vault is unlocked.");
  });

  it("says that it tries again by itself after a lost connection", () => {
    expect(says({ kind: "waiting", reason: "offline" })).toBe(
      "The mail server or the vault's server could not be reached. The Mac tries again by itself.",
    );
  });

  it("says until when a throttle lasts", () => {
    expect(says({ kind: "waiting", reason: "throttled", until: AT })).toBe(
      "The mail server asked to slow down. The Mac tries again at t44.",
    );
    expect(says({ kind: "waiting", reason: "throttled" })).toBe(
      "The mail server asked to slow down. The Mac tries again later.",
    );
  });

  it("names the step for each refusal", () => {
    const refusal = (reason: Extract<MailState, { kind: "refused" }>["reason"]) => says({ kind: "refused", reason });
    expect(refusal("login")).toBe("The mail server refused this password. Type the password again.");
    expect(refusal("app-password")).toBe(
      "Gmail refused this password. Use an app password, not the password of the Google account.",
    );
    expect(refusal("no-secret")).toBe(
      "The account holds no password for this mailbox. Type it once, and your Macs fetch with it.",
    );
    expect(refusal("tls")).toBe(
      "This server's certificate could not be checked. No mail is fetched over a connection that is not safe.",
    );
    expect(refusal("unreachable")).toBe("The mail server could not be reached. The Mac tries again by itself.");
    expect(refusal("no-folder")).toBe("The mailbox has no folder to read.");
    expect(refusal("old-server")).toBe(
      "The vault's server is too old to fetch mail safely. Update the server, then fetch again.",
    );
    expect(refusal("unavailable")).toBe(
      "Mail is fetched by the Mac app. Mail it has fetched is here on every device.",
    );
    expect(refusal("skipped-full")).toBe(
      "50 messages could not be fetched. Try them again or dismiss them below, then more mail is fetched.",
    );
  });

  it("asks for the password only where typing it helps", () => {
    const asking = (["login", "app-password", "no-secret"] as const).map((reason) =>
      asksForPassword({ kind: "refused", reason }),
    );
    expect(asking).toEqual([true, true, true]);
    for (const state of [
      { kind: "off" },
      { kind: "idle", lastChecked: AT, kept: 1 },
      { kind: "waiting", reason: "offline" },
      { kind: "refused", reason: "tls" },
      { kind: "refused", reason: "unavailable" },
    ] satisfies MailState[]) {
      expect(asksForPassword(state)).toBe(false);
    }
  });
});

describe("skippedSentence", () => {
  const entry = (uid: number, reason: string, tries = 3): Skipped => ({ key: `7:${uid}`, reason, tries });

  it("says nothing while no message is given up on", () => {
    expect(skippedSentence([])).toBeUndefined();
    // One that will be tried again is not skipped yet.
    expect(skippedSentence([entry(1, "timeout", 2)])).toBeUndefined();
  });

  it("counts the messages that were given up on, by what went wrong", () => {
    expect(skippedSentence([entry(1, "too-large")])).toBe(
      "1 message could not be fetched whole: it is larger than 50 MB.",
    );
    expect(
      skippedSentence([
        entry(1, "too-large"),
        entry(2, "too-large"),
        entry(3, "unreadable"),
        entry(4, "partial"),
        entry(5, "protocol"),
        entry(6, "closed"),
        entry(7, "timeout", 1),
      ]),
    ).toBe(
      "6 messages could not be fetched whole: 2 are larger than 50 MB, 1 could not be read, 1 is stored without all of its files, 2 did not come from the mail server.",
    );
    expect(skippedSentence([entry(4, "partial")])).toBe(
      "1 message could not be fetched whole: it is stored without all of its files.",
    );
  });
});
