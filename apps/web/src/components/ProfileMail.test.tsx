// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://127.0.0.1:1/" }
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailState } from "../mail/live";
import { clearMail, connectMail, gmailPreset, imapPreset, saveProgress, type Mailbox } from "../mail/mailbox";

/**
 * The Mail section of Profile: where a mailbox is connected, where the
 * fetch says what it is doing, and where it is stopped, asked for more,
 * and disconnected. The password is typed here once and is never shown
 * back; on a device that cannot read a mailbox the section says who does.
 */

const ACCOUNT = "owner@example.com";
const NOW = 1_784_256_265_000;
const SECRET = "abcd efgh ijkl mnop";

const shell = { canFetch: true };
vi.mock("../native", () => ({ nativeMailAvailable: async () => shell.canFetch }));

const app = {
  session: { email: ACCOUNT } as { email: string } | null,
  mailLive: { kind: "off" } as MailState,
  said: { ok: true } as { ok: true } | { ok: false; state: MailState },
  connectMailbox: vi.fn(async (_draft: Mailbox, _secret: string) => app.said),
  retypeMailPassword: vi.fn(async (_secret: string) => app.said),
  disconnectMailbox: vi.fn(async () => {}),
  fetchMailNow: vi.fn(),
  stopMailFetch: vi.fn(),
  fetchOlderMail: vi.fn(),
  retrySkippedMail: vi.fn(),
  dismissSkippedMail: vi.fn(),
};
vi.mock("../store", () => ({ useStore: () => app }));

const { ProfileMail } = await import("./ProfileMail");

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  shell.canFetch = true;
  app.mailLive = { kind: "off" };
  app.said = { ok: true };
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  clearMail(ACCOUNT);
});

async function show(): Promise<void> {
  await act(async () => {
    root.render(<ProfileMail />);
  });
  // The shell is asked whether it can read mail.
  await act(async () => {});
}

function type(name: string, value: string): void {
  const input = container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function button(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((found) => found.textContent?.trim() === text);
}

async function press(text: string): Promise<void> {
  await act(async () => {
    button(text)!.click();
  });
}

const connected = () => {
  const mailbox = imapPreset("sam@example.com", "imap.example.com", 993, "sam", NOW);
  connectMail(ACCOUNT, mailbox, NOW);
  return mailbox;
};

describe("ProfileMail", () => {
  it("says who fetches on a device that cannot read a mailbox, and shows no form", async () => {
    shell.canFetch = false;
    await show();
    expect(container.textContent).toContain("Mail is fetched by the Mac app. Mail it has fetched is here on every device.");
    expect(container.querySelector("input")).toBeNull();
    expect(button("Connect")).toBeUndefined();
  });

  it("connects a Gmail mailbox with the address and the app password, and never shows the password back", async () => {
    await show();
    expect(container.textContent).toContain("app password");
    type("mail-address", "sam@example.com");
    type("mail-password", SECRET);
    await press("Connect");
    expect(app.connectMailbox).toHaveBeenCalledTimes(1);
    const [draft, secret] = app.connectMailbox.mock.calls[0]!;
    expect(draft).toMatchObject({ kind: "gmail", address: "sam@example.com", host: "imap.gmail.com", port: 993 });
    // Google writes an app password in groups; the spaces are not part of it.
    expect(secret).toBe("abcdefghijklmnop");
    // The field is empty again, and nothing on the page holds the password.
    expect(container.querySelector<HTMLInputElement>('input[name="mail-password"]')?.value ?? "").toBe("");
    expect(container.innerHTML).not.toContain("abcd");
    expect(JSON.stringify(draft)).not.toContain("abcd");
  });

  it("takes a server, a port and a user for another provider, and keeps its password as it was typed", async () => {
    await show();
    // The provider is a list the stylesheet draws like every other field;
    // a native radio button is stretched to the full width by the input rule.
    expect(container.querySelector('input[type="radio"]')).toBeNull();
    const provider = container.querySelector<HTMLSelectElement>('select[name="mail-kind"]')!;
    expect([...provider.options].map((option) => option.textContent)).toEqual(["Gmail", "iCloud", "Other"]);
    const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(provider, "imap");
      provider.dispatchEvent(new Event("change", { bubbles: true }));
    });
    type("mail-address", "sam@example.com");
    type("mail-host", "mail.example.com");
    type("mail-user", "sam");
    type("mail-password", "two words");
    await press("Connect");
    const [draft, secret] = app.connectMailbox.mock.calls[0]!;
    expect(draft).toMatchObject({ kind: "imap", host: "mail.example.com", port: 993, user: "sam" });
    expect(secret).toBe("two words");
  });

  it("does not offer Connect before there is an address and a password", async () => {
    await show();
    expect(button("Connect")!.disabled).toBe(true);
    type("mail-address", "sam@example.com");
    expect(button("Connect")!.disabled).toBe(true);
    type("mail-password", SECRET);
    expect(button("Connect")!.disabled).toBe(false);
    // Where the password is kept, said before it is typed.
    expect(container.textContent).toContain(
      "The password is sealed with your account's key and kept with the account, so your other Macs fetch mail without asking for it. The vault's server cannot read it, and never sees your mail.",
    );
    expect(container.textContent).not.toContain("Keychain");
  });

  it("says why a mailbox could not be connected", async () => {
    app.said = { ok: false, state: { kind: "refused", reason: "app-password" } };
    await show();
    type("mail-address", "sam@example.com");
    type("mail-password", SECRET);
    await press("Connect");
    expect(container.textContent).toContain(
      "Gmail refused this password. Use an app password, not the password of the Google account.",
    );
    expect(container.innerHTML).not.toContain("abcd");
  });

  it("shows the connected mailbox and what the fetch is doing, with Fetch mail now", async () => {
    connected();
    app.mailLive = { kind: "idle", lastChecked: NOW, kept: 2 };
    await show();
    expect(container.textContent).toContain("sam@example.com");
    expect(container.textContent).toContain("Mail is up to date. Last checked at");
    expect(container.querySelector('input[name="mail-address"]')).toBeNull();
    await press("Fetch mail now");
    expect(app.fetchMailNow).toHaveBeenCalledTimes(1);
    expect(button("Stop")).toBeUndefined();
  });

  it("offers Stop while a fetch runs", async () => {
    connected();
    app.mailLive = { kind: "fetching", done: 3, total: 12 };
    await show();
    expect(container.textContent).toContain("Fetching mail: 3 of 12.");
    expect(button("Fetch mail now")).toBeUndefined();
    await press("Stop");
    expect(app.stopMailFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps Stop while more mail is left to fetch, and offers Fetch mail now once stopped", async () => {
    connected();
    app.mailLive = { kind: "idle", lastChecked: NOW, kept: 500, more: true };
    await show();
    expect(container.textContent).toContain("More mail is left to fetch. The fetch goes on within a minute.");
    expect(button("Fetch mail now")).toBeUndefined();
    await press("Stop");
    expect(app.stopMailFetch).toHaveBeenCalledTimes(1);
    app.mailLive = { kind: "idle", lastChecked: NOW, kept: 500, more: true, stopped: true };
    await show();
    expect(button("Stop")).toBeUndefined();
    expect(button("Fetch mail now")).toBeDefined();
  });

  it("does not say that no mailbox is connected when one is and it was not checked yet", async () => {
    connected();
    await show();
    expect(container.textContent).not.toContain("No mailbox is connected.");
    expect(container.textContent).toContain("Mail has not been checked since the app opened.");
  });

  it("asks once before it disconnects, and says that the mail stays", async () => {
    connected();
    app.mailLive = { kind: "idle", lastChecked: NOW, kept: 0 };
    await show();
    expect(container.textContent).toContain(
      "Disconnecting keeps the mail already stored, and removes the password from the account and from every device.",
    );
    await press("Disconnect");
    expect(app.disconnectMailbox).not.toHaveBeenCalled();
    expect(button("Cancel")).toBeDefined();
    await press("Cancel");
    expect(button("Cancel")).toBeUndefined();
    await press("Disconnect");
    await press("Disconnect");
    expect(app.disconnectMailbox).toHaveBeenCalledTimes(1);
  });

  it("asks for the password again where the fetch needs it, and hands it over without showing it back", async () => {
    connected();
    app.mailLive = { kind: "refused", reason: "no-secret" };
    await show();
    expect(container.textContent).toContain("The account holds no password for this mailbox.");
    // The form keeps the rows' rhythm, as the Connect form does: the button sits clear of the next divider.
    const form = container.querySelector('input[name="mail-password"]')!.closest("form")!;
    expect(form.classList.contains("tw:pb-3")).toBe(true);
    expect(button("Save password")!.parentElement!.classList.contains("tw:mt-3")).toBe(true);
    type("mail-password", "an app password");
    await press("Save password");
    expect(app.retypeMailPassword).toHaveBeenCalledWith("an app password");
    expect(container.innerHTML).not.toContain("an app password");
    // No field while the fetch runs well.
    act(() => root.unmount());
    root = createRoot(container);
    app.mailLive = { kind: "idle", lastChecked: NOW, kept: 0 };
    await show();
    expect(container.querySelector('input[name="mail-password"]')).toBeNull();
  });

  it("takes a Gmail app password without its spaces also when it is typed again", async () => {
    connectMail(ACCOUNT, gmailPreset("sam@example.com", NOW), NOW);
    app.mailLive = { kind: "refused", reason: "no-secret" };
    await show();
    type("mail-password", SECRET);
    await press("Save password");
    expect(app.retypeMailPassword).toHaveBeenCalledWith("abcdefghijklmnop");
  });

  it("promises no retry for a mailbox that could not be connected", async () => {
    app.said = { ok: false, state: { kind: "waiting", reason: "offline" } };
    await show();
    type("mail-address", "sam@example.com");
    type("mail-password", SECRET);
    await press("Connect");
    expect(container.textContent).toContain("Check the server and the port, then try again.");
    expect(container.textContent).not.toContain("tries again by itself");
  });

  it("does not say up to date while more mail is left to fetch", async () => {
    connected();
    app.mailLive = { kind: "idle", lastChecked: NOW, kept: 500, more: true };
    await show();
    expect(container.textContent).toContain("More mail is left to fetch.");
    expect(container.textContent).not.toContain("up to date");
  });

  it("fetches a year more of older mail, and says how far back mail is fetched", async () => {
    const mailbox = connected();
    app.mailLive = { kind: "idle", lastChecked: NOW, kept: 0 };
    await show();
    expect(container.textContent).toContain("Mail of the last year is fetched.");
    await press("Fetch a year more");
    expect(app.fetchOlderMail).toHaveBeenCalledTimes(1);
    await act(async () => {
      saveProgress(ACCOUNT, mailbox.id, (held) => ({ ...held, windowDays: 730 }), NOW + 1);
    });
    expect(container.textContent).toContain("Mail of the last 2 years is fetched.");
  });

  it("names the messages that could not be fetched, with Try again and Dismiss", async () => {
    const mailbox = connected();
    saveProgress(
      ACCOUNT,
      mailbox.id,
      (held) => ({ ...held, skipped: [{ key: "7:12", reason: "too-large", tries: 3 }] }),
      NOW + 1,
    );
    app.mailLive = { kind: "idle", lastChecked: NOW, kept: 0 };
    await show();
    expect(container.textContent).toContain("1 message could not be fetched whole: it is larger than 50 MB.");
    await press("Try again");
    expect(app.retrySkippedMail).toHaveBeenCalledTimes(1);
    await press("Dismiss");
    expect(app.dismissSkippedMail).toHaveBeenCalledTimes(1);
  });

  it("shows a mailbox that the Mac fetches on a device that cannot, and lets it be disconnected there", async () => {
    shell.canFetch = false;
    connected();
    app.mailLive = { kind: "refused", reason: "unavailable" };
    await show();
    expect(container.textContent).toContain("sam@example.com");
    expect(container.textContent).toContain("Mail is fetched by the Mac app.");
    expect(button("Fetch mail now")).toBeUndefined();
    expect(button("Fetch a year more")).toBeUndefined();
    expect(button("Disconnect")).toBeDefined();
  });
});
