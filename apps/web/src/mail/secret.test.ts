import { generateKey, ready, secretBoxSeal, utf8Encode } from "@engramer/crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OldServer } from "./lease";
import { clearMail, gmailPreset, imapPreset } from "./mailbox";
import {
  accountSecrets,
  cachedStamp,
  noteCached,
  notePendingRemoval,
  openMailSecret,
  pendingRemovals,
  sealMailSecret,
  secretName,
} from "./secret";

const NOW = Date.UTC(2027, 0, 20, 9);
const SECRET = "abcd efgh ijkl mnop";
const account = "owner@example.com";
let key: Uint8Array;

beforeAll(async () => {
  await ready();
  key = generateKey();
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

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The server, as fetch sees it: answers by method, and keeps what was sent. */
function serverAnswers(answer: (method: string, path: string) => { status: number; body?: unknown }) {
  const calls: { method: string; path: string; body: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      calls.push({ method, path, body: typeof init.body === "string" ? init.body : "" });
      const { status, body } = answer(method, path);
      return new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

describe("the sealed mail password", () => {
  const mailbox = gmailPreset("owner@gmail.com", NOW);

  it("seals so that only the same mailbox and host open it", () => {
    const blob = sealMailSecret(mailbox, SECRET, key);
    expect(openMailSecret(blob, mailbox, key)).toBe(SECRET);
    const another = gmailPreset("owner@gmail.com", NOW);
    expect(openMailSecret(blob, another, key)).toBeUndefined();
    expect(openMailSecret(blob, { ...mailbox, host: "imap.example.com" }, key)).toBeUndefined();
    expect(openMailSecret(blob, mailbox, generateKey())).toBeUndefined();
    expect(openMailSecret("not a box", mailbox, key)).toBeUndefined();
  });

  it("names the item by the mailbox's id", () => {
    expect(secretName(mailbox.id)).toBe(`mail-${mailbox.id}`);
  });

  it("the server never receives the password", async () => {
    const calls = serverAnswers(() => ({ status: 200, body: { updatedAt: 41 } }));
    const box = imapPreset("me@example.com", "mail.example.com", 993, "me", NOW);
    expect(await accountSecrets(() => key).write(box, SECRET)).toBe(41);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.path).toBe(`/api/secrets/mail-${box.id}`);
    expect(calls[0]!.body).not.toContain(SECRET);
    expect(calls[0]!.body).not.toContain("abcd");
    expect(calls[0]!.body).not.toContain("mail.example.com");
    // What went up is the sealed item, and it opens to the password.
    const sent = JSON.parse(calls[0]!.body) as { blob: string };
    expect(openMailSecret(sent.blob, box, key)).toBe(SECRET);
  });

  it("reads the account's password with its stamp", async () => {
    const blob = sealMailSecret(mailbox, SECRET, key);
    serverAnswers(() => ({ status: 200, body: { blob, updatedAt: 77 } }));
    expect(await accountSecrets(() => key).read(mailbox)).toEqual({ secret: SECRET, updatedAt: 77 });
  });

  it("a blob the server swapped in is not used", async () => {
    // The account's settings, sealed under the same key...
    const settings = JSON.stringify(secretBoxSeal(utf8Encode(JSON.stringify({ version: 1, ocr: true })), key));
    serverAnswers(() => ({ status: 200, body: { blob: settings, updatedAt: 5 } }));
    expect(await accountSecrets(() => key).read(mailbox)).toBeUndefined();
    // ...and another mailbox's password.
    const other = sealMailSecret(gmailPreset("other@gmail.com", NOW), "their password", key);
    serverAnswers(() => ({ status: 200, body: { blob: other, updatedAt: 6 } }));
    expect(await accountSecrets(() => key).read(mailbox)).toBeUndefined();
  });

  it("read is undefined when the account holds none", async () => {
    serverAnswers(() => ({ status: 200, body: { blob: null, updatedAt: 0 } }));
    expect(await accountSecrets(() => key).read(mailbox)).toBeUndefined();
  });

  it("a server from before secrets is OldServer", async () => {
    serverAnswers(() => ({ status: 404, body: { error: "Route not found" } }));
    const secrets = accountSecrets(() => key);
    await expect(secrets.read(mailbox)).rejects.toBeInstanceOf(OldServer);
    await expect(secrets.write(mailbox, SECRET)).rejects.toBeInstanceOf(OldServer);
  });

  it("a server that cannot be reached rejects; it never answers 'none'", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Load failed");
      }),
    );
    await expect(accountSecrets(() => key).read(mailbox)).rejects.toThrow();
  });

  it("ids lists only mail items", async () => {
    serverAnswers(() => ({
      status: 200,
      body: {
        items: [
          { name: "mail-0123456789abcdef", updatedAt: 1 },
          { name: "other-item-01", updatedAt: 2 },
          { name: "mail-not-an-id-at-all", updatedAt: 3 },
        ],
      },
    }));
    expect(await accountSecrets(() => key).ids()).toEqual(["0123456789abcdef"]);
  });

  it("remove deletes the mailbox's item", async () => {
    const calls = serverAnswers(() => ({ status: 200, body: { deleted: true } }));
    await accountSecrets(() => key).remove(mailbox.id);
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([`DELETE /api/secrets/mail-${mailbox.id}`]);
  });

  it("the note is per mailbox and goes with clearMail", () => {
    expect(cachedStamp(account, mailbox.id)).toBe(0);
    noteCached(account, mailbox.id, 1234);
    expect(cachedStamp(account, mailbox.id)).toBe(1234);
    expect(cachedStamp(account, "0123456789abcdef")).toBe(0);
    expect(cachedStamp("someone@example.com", mailbox.id)).toBe(0);
    notePendingRemoval(account, mailbox.id);
    notePendingRemoval(account, mailbox.id);
    expect(pendingRemovals(account)).toEqual([mailbox.id]);
    clearMail(account);
    expect(cachedStamp(account, mailbox.id)).toBe(0);
    expect(pendingRemovals(account)).toEqual([]);
  });
});
