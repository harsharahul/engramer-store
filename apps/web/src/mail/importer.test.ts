import { beforeAll, describe, expect, it } from "vitest";
import { contentDigest, ready, type FileMetadata, type MailMeta } from "@engramer/crypto";
import type { ActivityJob } from "../activity";
import type { Fact } from "../intel/facts";
import type { UploadSource } from "../transfer";
import { dedupeKeyOfHeader, importMail, mailIngest, MESSAGE_MAX, type ImportTarget, type MessageOrigin } from "./importer";
import { EMAIL_MIME } from "./kind";

const utf8 = new TextEncoder();

interface Stored {
  id: string;
  name: string;
  type: string;
  folderId: string;
  bytes: Uint8Array;
  digest: string;
  mail?: MailMeta;
  mailParent?: string;
  trashed?: boolean;
  shared?: boolean;
  facts?: Fact[];
}

/** The store as the importer sees it: files, folders by path, uploads. */
function fakeTarget(
  opts: {
    onStore?: (file: Stored, job: ActivityJob | null) => void;
    /** Names whose next upload fails once, as a dropped connection would. */
    failOnce?: Set<string>;
    existing?: Stored[];
    /** What the analysis of an upload would find, by file name. */
    factsFor?: (name: string) => Fact[];
  } = {},
) {
  const files = new Map<string, Stored>((opts.existing ?? []).map((f) => [f.id, f]));
  let job: ActivityJob | null = null;
  let inFlight = 0;
  const seen = { peakInFlight: 0, setMailCalls: 0, finished: [] as string[][] };
  let next = 0;
  const target: ImportTarget = {
    files: () => files.values(),
    ensureFolderPath: async (path) => `folder:${path.join("/")}`,
    store: async (file, folderId) => {
      if (opts.failOnce?.delete(file.name)) {
        throw new Error("the connection dropped");
      }
      inFlight++;
      seen.peakInFlight = Math.max(seen.peakInFlight, inFlight);
      const bytes = new Uint8Array(await file.arrayBuffer());
      await new Promise((resolve) => setTimeout(resolve, 2));
      const meta = (file as UploadSource).meta as Partial<FileMetadata> | undefined;
      const entry: Stored = {
        id: `file-${++next}`,
        name: file.name,
        type: file.type,
        folderId,
        bytes,
        digest: contentDigest(bytes),
        ...(meta?.mail ? { mail: meta.mail } : {}),
        ...(meta?.mailParent ? { mailParent: meta.mailParent } : {}),
        ...(opts.factsFor ? { facts: opts.factsFor(file.name) } : {}),
      };
      files.set(entry.id, entry);
      inFlight--;
      opts.onStore?.(entry, job);
      return { id: entry.id, digest: entry.digest };
    },
    setMail: async (id, mail) => {
      seen.setMailCalls++;
      files.get(id)!.mail = mail;
    },
    begin: (started) => {
      job = { ...started, startedAt: 0 };
    },
    update: (patch) => {
      job = job ? { ...job, ...patch } : job;
    },
    finish: (title, detail) => {
      job = null;
      seen.finished.push([title, detail ?? ""]);
    },
  };
  const records = () => [...files.values()].filter((f) => f.type === EMAIL_MIME);
  // Two messages are in flight at once, so records land in either order.
  const record = (name: string) => records().find((f) => f.name === name)!;
  const attachments = () => [...files.values()].filter((f) => f.type !== EMAIL_MIME);
  return { target, files, records, record, attachments, seen };
}

interface Part {
  name: string;
  bytes: Uint8Array;
}

function message(subject: string, opts: { id?: string | null; date?: string; parts?: Part[] } = {}) {
  const id = opts.id === undefined ? `<${subject.replace(/\W+/g, "-")}@example.com>` : opts.id;
  const head =
    "From: Example Sender <sender@example.com>\r\nTo: owner@example.com\r\n" +
    `Subject: ${subject}\r\nDate: ${opts.date ?? "Mon, 15 Jun 2026 12:00:00 +0000"}\r\n` +
    (id ? `Message-ID: ${id}\r\n` : "") +
    "MIME-Version: 1.0\r\n";
  if (!opts.parts?.length) {
    return `${head}Content-Type: text/plain; charset=utf-8\r\n\r\nBody of ${subject}.\r\n`;
  }
  const parts = opts.parts
    .map(
      (part) =>
        `--mix\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename="${part.name}"\r\n` +
        `Content-Transfer-Encoding: base64\r\n\r\n${Buffer.from(part.bytes).toString("base64")}\r\n`,
    )
    .join("");
  return (
    `${head}Content-Type: multipart/mixed; boundary="mix"\r\n\r\n` +
    `--mix\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nBody of ${subject}.\r\n${parts}--mix--\r\n`
  );
}

function source(text: string | Uint8Array, name = "export.mbox"): UploadSource {
  const bytes = typeof text === "string" ? utf8.encode(text) : text;
  const blob = new Blob([bytes as BlobPart]);
  return {
    name,
    type: "",
    size: bytes.length,
    lastModified: 0,
    slice: (start, end) => blob.slice(start, end),
    arrayBuffer: () => blob.arrayBuffer(),
    text: () => blob.text(),
  };
}

const mbox = (...messages: string[]) =>
  messages.map((m) => `From sender@example.com Mon Jun 15 12:00:00 2026\n${m}\n`).join("");

const pdf = (label: string) => utf8.encode(`%PDF-1.4\n% ${label}\n`);

/** A message nested past the parser's limit: it cannot be read at all. */
const unreadable = (subject: string) =>
  `Subject: ${subject}\r\n` +
  Array.from({ length: 300 }, (_, i) => `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n`).join(
    "",
  );

describe("importMail", () => {
  beforeAll(async () => {
    await ready();
  });

  it("imports an mbox into Mail/Imported with attachments in a year folder", async () => {
    const rig = fakeTarget();
    const report = await importMail(
      [
        source(
          mbox(
            message("Your ticket", { parts: [{ name: "ticket.pdf", bytes: pdf("ticket") }] }),
            message("Last year", { date: "Sun, 15 Jun 2025 12:00:00 +0000" }),
          ),
        ),
      ],
      rig.target,
    );
    expect(report).toEqual({ imported: 2, alreadyPresent: 0, skipped: [], attachments: 1, dates: 0 });
    const ticketMail = rig.record("Your ticket.email");
    const lastYear = rig.record("Last year.email");
    expect(ticketMail).toMatchObject({ name: "Your ticket.email", folderId: "folder:Mail/Imported" });
    expect(ticketMail!.mail).toMatchObject({ messageId: "<Your-ticket@example.com>", subject: "Your ticket" });
    expect(lastYear!.folderId).toBe("folder:Mail/Imported");
    const [ticket] = rig.attachments();
    expect(ticket).toMatchObject({
      name: "ticket.pdf",
      folderId: "folder:Mail/Imported/Attachments/2026",
      mailParent: ticketMail!.id,
    });
    expect(ticket!.bytes).toEqual(pdf("ticket"));
    expect(rig.seen.finished).toEqual([["Imported 2 emails and 1 attachment", ""]]);
  });

  it("a second import of the same source creates nothing and reports every message as already present", async () => {
    const rig = fakeTarget();
    const text = mbox(
      message("One", { parts: [{ name: "a.pdf", bytes: pdf("a") }] }),
      message("Two"),
      message("Three"),
    );
    await importMail([source(text)], rig.target);
    const before = rig.files.size;
    const again = await importMail([source(text)], rig.target);
    expect(again).toEqual({ imported: 0, alreadyPresent: 3, skipped: [], attachments: 0, dates: 0 });
    expect(rig.files.size).toBe(before);
    expect(rig.seen.finished.at(-1)![0]).toBe("No new emails; 3 already present");
  });

  it("messages without a Message-ID dedupe by the fallback key", async () => {
    const rig = fakeTarget();
    const old = message("Old note", { id: null });
    const first = await importMail([source(mbox(old, old))], rig.target);
    expect(first.imported).toBe(1);
    expect(first.alreadyPresent).toBe(1);
    const second = await importMail([source(mbox(old))], rig.target);
    expect(second).toMatchObject({ imported: 0, alreadyPresent: 1 });
    expect(rig.records()).toHaveLength(1);
  });

  it("the same attachment in three replies is stored once", async () => {
    const rig = fakeTarget();
    const lease = { name: "lease.pdf", bytes: pdf("lease") };
    const report = await importMail(
      [source(mbox(message("Lease", { parts: [lease] }), message("Re: Lease", { parts: [lease] }), message("Re: Re: Lease", { parts: [lease] })))],
      rig.target,
    );
    expect(report.imported).toBe(3);
    expect(report.attachments).toBe(1);
    expect(rig.attachments()).toHaveLength(1);
    const id = rig.attachments()[0]!.id;
    expect(rig.records().map((r) => r.mail!.attachmentIds)).toEqual([[id], [id], [id]]);
  });

  it("one malformed message is skipped by name and the rest import", async () => {
    const rig = fakeTarget();
    const report = await importMail(
      [source(mbox(message("Before"), unreadable("Broken one"), message("After")))],
      rig.target,
    );
    expect(report.imported).toBe(2);
    expect(report.skipped).toEqual([{ name: "Broken one", reason: expect.stringMatching(/could not be read/) }]);
    expect(rig.records().map((r) => r.name).sort()).toEqual(["After.email", "Before.email"]);
    expect(rig.seen.finished[0]![1]).toContain("Broken one");
  });

  it("a message over 50 MiB is skipped by name", async () => {
    const rig = fakeTarget();
    const big = `Subject: Huge scan\r\n\r\n${"x".repeat(50 * 1024 * 1024 + 1)}`;
    const report = await importMail([source(big, "Huge scan.eml")], rig.target);
    expect(report.imported).toBe(0);
    expect(report.skipped).toEqual([{ name: "Huge scan", reason: "larger than 50 MB" }]);
    expect(rig.files.size).toBe(0);
  });

  it("Stop ends the run between messages and the report counts what landed", async () => {
    const rig = fakeTarget({
      onStore: (_file, job) => job?.stop?.(),
    });
    const report = await importMail(
      [source(mbox(message("M1"), message("M2"), message("M3"), message("M4"), message("M5")))],
      rig.target,
    );
    expect(report.imported).toBeGreaterThan(0);
    expect(report.imported).toBeLessThan(5);
    expect(rig.records()).toHaveLength(report.imported);
    expect(rig.seen.finished[0]![0]).toMatch(/^Stopped\. Imported/);
  });

  it("the record lists its attachments' file ids after the import", async () => {
    const rig = fakeTarget();
    await importMail(
      [
        source(
          mbox(
            message("Two files", {
              parts: [
                { name: "first.pdf", bytes: pdf("first") },
                { name: "second.pdf", bytes: pdf("second") },
              ],
            }),
            message("No files"),
          ),
        ),
      ],
      rig.target,
    );
    const byName = new Map(rig.attachments().map((a) => [a.name, a.id]));
    const withFiles = rig.record("Two files.email");
    const without = rig.record("No files.email");
    expect(withFiles!.mail!.attachmentIds).toEqual([byName.get("first.pdf"), byName.get("second.pdf")]);
    expect(without!.mail!.attachmentIds).toEqual([]);
    // One write for the email that has attachments, none for the other.
    expect(rig.seen.setMailCalls).toBe(1);
  });

  it("keeps at most two messages in flight", async () => {
    const rig = fakeTarget();
    const many = Array.from({ length: 8 }, (_, i) => message(`Note ${i}`));
    await importMail([source(mbox(...many))], rig.target);
    expect(rig.records()).toHaveLength(8);
    expect(rig.seen.peakInFlight).toBeLessThanOrEqual(2);
    expect(rig.seen.peakInFlight).toBeGreaterThan(1);
  });

  it("files shared by other accounts are never counted as present or linked", async () => {
    const lease = pdf("lease");
    const rig = fakeTarget({
      existing: [
        {
          id: "theirs-email",
          name: "Lease.email",
          type: EMAIL_MIME,
          folderId: "elsewhere",
          bytes: new Uint8Array(0),
          digest: "x",
          shared: true,
          mail: {
            messageId: "<Lease@example.com>",
            from: "",
            fromAddress: "",
            to: [],
            date: 0,
            subject: "Lease",
            attachmentIds: [],
          },
        },
        { id: "theirs-pdf", name: "lease.pdf", type: "application/pdf", folderId: "elsewhere", bytes: lease, digest: contentDigest(lease), shared: true },
      ],
    });
    const report = await importMail([source(mbox(message("Lease", { parts: [{ name: "lease.pdf", bytes: lease }] })))], rig.target);
    // A share can be revoked: this account keeps its own copy of both.
    expect(report).toEqual({ imported: 1, alreadyPresent: 0, skipped: [], attachments: 1, dates: 0 });
    const mine = rig.records().find((r) => !r.shared)!;
    expect(mine.mail!.attachmentIds).not.toContain("theirs-pdf");
  });

  it("a later import stores the attachments an earlier one could not", async () => {
    const rig = fakeTarget({ failOnce: new Set(["a.pdf"]) });
    const text = mbox(message("One", { parts: [{ name: "a.pdf", bytes: pdf("a") }] }));
    const first = await importMail([source(text)], rig.target);
    expect(first.imported).toBe(1);
    expect(first.skipped).toEqual([{ name: "a.pdf (with One)", reason: expect.stringMatching(/could not be stored/) }]);
    expect(rig.record("One.email").mail!.attachmentIds).toEqual([]);

    const second = await importMail([source(text)], rig.target);
    expect(second).toEqual({ imported: 0, alreadyPresent: 1, skipped: [], attachments: 1, dates: 0 });
    const attachment = rig.attachments()[0]!;
    expect(attachment.mailParent).toBe(rig.record("One.email").id);
    expect(rig.record("One.email").mail!.attachmentIds).toEqual([attachment.id]);
    expect(rig.seen.finished.at(-1)![0]).toBe("Stored 1 missing attachment; 1 already present");

    // Complete now: a third import reads and writes nothing.
    const writes = rig.seen.setMailCalls;
    const size = rig.files.size;
    const third = await importMail([source(text)], rig.target);
    expect(third).toEqual({ imported: 0, alreadyPresent: 1, skipped: [], attachments: 0, dates: 0 });
    expect(rig.seen.setMailCalls).toBe(writes);
    expect(rig.files.size).toBe(size);
  });

  it("an import cut off before linking its attachments links them next time", async () => {
    const bytes = pdf("cut");
    const rig = fakeTarget({
      existing: [
        {
          id: "rec",
          name: "Cut.email",
          type: EMAIL_MIME,
          folderId: "folder:Mail/Imported",
          bytes: new Uint8Array(0),
          digest: "r",
          mail: {
            messageId: "<Cut@example.com>",
            from: "Example Sender",
            fromAddress: "sender@example.com",
            to: ["owner@example.com"],
            date: 0,
            subject: "Cut",
            attachmentIds: [],
          },
        },
        { id: "att", name: "cut.pdf", type: "application/pdf", folderId: "x", bytes, digest: contentDigest(bytes), mailParent: "rec" },
      ],
    });
    const report = await importMail([source(mbox(message("Cut", { parts: [{ name: "cut.pdf", bytes }] })))], rig.target);
    expect(report).toEqual({ imported: 0, alreadyPresent: 1, skipped: [], attachments: 0, dates: 0 });
    expect(rig.files.size).toBe(2);
    expect(rig.files.get("rec")!.mail!.attachmentIds).toEqual(["att"]);
    expect(rig.seen.setMailCalls).toBe(1);
  });

  it("the import summary counts each new date once", async () => {
    const event = (id: string, time: string, accepted: boolean): Fact => ({
      id,
      kind: "event",
      document: "itinerary",
      value: "2027-03-04",
      time,
      label: id,
      source: accepted ? "jsonld" : "label",
      confidence: accepted ? 1 : 0.7,
      ...(accepted ? { accepted: "exact" as const } : {}),
    });
    const rig = fakeTarget({
      // The booking's own data gives the departure and the arrival. The
      // ticket states the same departure again, which is not a new date, and
      // one reading that still waits for a yes, which is not counted.
      factsFor: (name) =>
        name === "Your ticket.email"
          ? [event("departs", "09:40", true), event("arrives", "13:05", true)]
          : name === "ticket.pdf"
            ? [event("boarding", "09:40", true), event("maybe", "18:00", false)]
            : [],
    });
    const report = await importMail(
      [source(mbox(message("Your ticket", { parts: [{ name: "ticket.pdf", bytes: pdf("ticket") }] })))],
      rig.target,
    );
    expect(report.dates).toBe(2);
    expect(rig.seen.finished).toEqual([["Imported 1 email and 1 attachment; 2 new dates", ""]]);
  });
});

describe("one path stores a message, imported or fetched", () => {
  beforeAll(async () => {
    await ready();
  });

  const FOLDER = ["Mail", "owner@example.com"];
  const fetched = (uid: number): Extract<MessageOrigin, { kind: "imap" }> => ({ kind: "imap", account: "owner@example.com", folder: "INBOX", uidValidity: 7, uid });
  const sourceOf = (file: { bytes: Uint8Array }) => (JSON.parse(new TextDecoder().decode(file.bytes)) as { source: unknown }).source;

  it("a fetched message is stored under Mail/<address> with its origin on the record", async () => {
    const rig = fakeTarget();
    const ingest = mailIngest(rig.target, FOLDER);
    const raw = utf8.encode(message("Water bill", { parts: [{ name: "bill.pdf", bytes: pdf("bill") }] }));
    expect(await ingest.ingest(raw, { ...fetched(41), gmMsgId: "1789000000000000001" }, "Message 41")).toBe("stored");
    const record = rig.record("Water bill.email");
    expect(record.folderId).toBe("folder:Mail/owner@example.com");
    expect(sourceOf(record)).toEqual({ kind: "imap", account: "owner@example.com", folder: "INBOX", uidValidity: 7, uid: 41, gmMsgId: "1789000000000000001" });
    expect(rig.attachments().map((file) => [file.name, file.folderId, file.mailParent])).toEqual([
      ["bill.pdf", "folder:Mail/owner@example.com/Attachments/2026", record.id],
    ]);
    expect(record.mail!.attachmentIds).toEqual(rig.attachments().map((file) => file.id));
    expect(ingest.report).toMatchObject({ imported: 1, alreadyPresent: 0, attachments: 1, skipped: [] });
  });

  it("an imported message keeps the source it always had", async () => {
    const rig = fakeTarget();
    await importMail([source(mbox(message("Rent")))], rig.target);
    expect(rig.record("Rent.email").folderId).toBe("folder:Mail/Imported");
    expect(sourceOf(rig.record("Rent.email"))).toEqual({ kind: "import", label: "export.mbox" });
  });

  it("the same message imported from a file and then fetched is stored once, and the other way round", async () => {
    const rig = fakeTarget();
    await importMail([source(mbox(message("Rent")))], rig.target);
    const ingest = mailIngest(rig.target, FOLDER);
    expect(await ingest.ingest(utf8.encode(message("Rent")), fetched(5), "Message 5")).toBe("present");
    expect(await ingest.ingest(utf8.encode(message("Gas")), fetched(6), "Message 6")).toBe("stored");
    expect(ingest.report).toMatchObject({ imported: 1, alreadyPresent: 1 });
    const again = await importMail([source(mbox(message("Gas"), message("Rent")))], rig.target);
    expect(again).toMatchObject({ imported: 0, alreadyPresent: 2 });
    expect(rig.records().map((file) => file.name).sort()).toEqual(["Gas.email", "Rent.email"]);
  });

  it("holds() answers from a Message-ID header alone, before a body is fetched", async () => {
    const rig = fakeTarget();
    const ingest = mailIngest(rig.target, FOLDER);
    const key = dedupeKeyOfHeader("<Rent@example.com>")!;
    expect(ingest.holds(key)).toBe(false);
    await ingest.ingest(utf8.encode(message("Rent")), fetched(5), "Message 5");
    expect(ingest.holds(key)).toBe(true);
    // The key is the one the stored email carries.
    expect(rig.record("Rent.email").mail!.messageId).toBe(key);
    // A header as a server sends it: folded, with its line end.
    expect(dedupeKeyOfHeader("\r\n <Rent@example.com>\r\n")).toBe(key);
    expect(dedupeKeyOfHeader(undefined)).toBeUndefined();
    expect(dedupeKeyOfHeader("  \r\n")).toBeUndefined();
  });

  it("a message already in the Trash is held too: fetching does not bring a deleted email back", async () => {
    const rig = fakeTarget({
      existing: [
        { id: "old", name: "Rent.email", type: EMAIL_MIME, folderId: "f", bytes: new Uint8Array(), digest: "d", trashed: true, mail: { messageId: "<Rent@example.com>", from: "", fromAddress: "", to: [], date: 0, subject: "Rent", attachmentIds: [] } },
      ],
    });
    const ingest = mailIngest(rig.target, FOLDER);
    expect(ingest.holds("<Rent@example.com>")).toBe(true);
    expect(await ingest.ingest(utf8.encode(message("Rent")), fetched(5), "Message 5")).toBe("present");
    expect(rig.records()).toHaveLength(1);
  });

  it("a message that cannot be read, or cannot be stored, is skipped by name and can be tried again", async () => {
    const rig = fakeTarget({ failOnce: new Set(["Gas.email"]) });
    const ingest = mailIngest(rig.target, FOLDER);
    expect(await ingest.ingest(utf8.encode(unreadable("Broken")), fetched(1), "Message 1")).toBe("skipped");
    // The library did not take it: that says nothing against the message,
    // and a caller that counts failed tries must not count this one.
    expect(await ingest.ingest(utf8.encode(message("Gas")), fetched(2), "Message 2")).toBe("unstored");
    expect(ingest.report.skipped.map((entry) => entry.name)).toEqual(["Broken", "Gas"]);
    expect(ingest.holds("<Gas@example.com>")).toBe(false);
    // The next try stores it.
    expect(await ingest.ingest(utf8.encode(message("Gas")), fetched(2), "Message 2")).toBe("stored");
  });

  it("a message whose attachment could not be stored is partial, and the next try finishes it", async () => {
    const rig = fakeTarget({ failOnce: new Set(["bill.pdf"]) });
    const ingest = mailIngest(rig.target, FOLDER);
    const raw = utf8.encode(message("Water bill", { parts: [{ name: "bill.pdf", bytes: pdf("bill") }] }));
    expect(await ingest.ingest(raw, fetched(41), "Message 41")).toBe("partial");
    expect(rig.attachments()).toHaveLength(0);
    expect(ingest.report.skipped.map((entry) => entry.name)).toEqual(["bill.pdf (with Water bill)"]);
    // The email is held, so a fetch that only asks holds() would never come back for the file:
    // the caller counts "partial" as a failed try and hands the message in again.
    expect(ingest.holds("<Water-bill@example.com>")).toBe(true);
    expect(await ingest.ingest(raw, fetched(41), "Message 41")).toBe("present");
    expect(rig.attachments().map((file) => file.name)).toEqual(["bill.pdf"]);
    expect(rig.record("Water bill.email").mail!.attachmentIds).toEqual(rig.attachments().map((file) => file.id));
  });

  it("a later session finishes a partial message too, and says partial again while a file still fails", async () => {
    const failing = new Set(["bill.pdf"]);
    const rig = fakeTarget({ failOnce: failing });
    const raw = utf8.encode(message("Water bill", { parts: [{ name: "bill.pdf", bytes: pdf("bill") }] }));
    expect(await mailIngest(rig.target, FOLDER).ingest(raw, fetched(41), "Message 41")).toBe("partial");
    failing.add("bill.pdf");
    expect(await mailIngest(rig.target, FOLDER).ingest(raw, fetched(41), "Message 41")).toBe("partial");
    expect(await mailIngest(rig.target, FOLDER).ingest(raw, fetched(41), "Message 41")).toBe("present");
    expect(rig.attachments().map((file) => file.name)).toEqual(["bill.pdf"]);
    expect(rig.records()).toHaveLength(1);
  });

  it("a message whose attachments could not be listed on its record is partial, not an error", async () => {
    const rig = fakeTarget();
    const setMail = rig.target.setMail;
    let failed = false;
    rig.target.setMail = async (id, mail) => {
      if (!failed) {
        failed = true;
        throw new Error("the connection dropped");
      }
      return setMail(id, mail);
    };
    const ingest = mailIngest(rig.target, FOLDER);
    const raw = utf8.encode(message("Water bill", { parts: [{ name: "bill.pdf", bytes: pdf("bill") }] }));
    expect(await ingest.ingest(raw, fetched(41), "Message 41")).toBe("partial");
    expect(await ingest.ingest(raw, fetched(41), "Message 41")).toBe("present");
    expect(rig.record("Water bill.email").mail!.attachmentIds).toEqual(rig.attachments().map((file) => file.id));
    expect(rig.attachments()).toHaveLength(1);
  });

  it("a message over 50 MiB is refused by the path itself, whoever hands it in", async () => {
    const rig = fakeTarget();
    const ingest = mailIngest(rig.target, FOLDER);
    expect(await ingest.ingest(new Uint8Array(MESSAGE_MAX + 1), fetched(9), "Message 9")).toBe("skipped");
    expect(ingest.report.skipped).toEqual([{ name: "Message 9", reason: "larger than 50 MB" }]);
    expect(rig.records()).toHaveLength(0);
  });

  it("the key from a folded Message-ID header is the key the stored email carries", async () => {
    const rig = fakeTarget();
    const ingest = mailIngest(rig.target, FOLDER);
    for (const [subject, header] of [
      ["Folded", "\r\n <folded@example.com>"],
      ["Tabbed", "\r\n\t<tabbed@example.com>"],
      ["Spaced", "   <spaced@example.com>  "],
      // Two ids over a folded line: the whitespace of the fold stays as it was sent.
      ["Double", " <one@example.com>\r\n\t<two@example.com>"],
    ] as const) {
      const raw = utf8.encode(message(subject, { id: null }).replace("MIME-Version:", `Message-ID:${header}\r\nMIME-Version:`));
      expect({ subject, outcome: await ingest.ingest(raw, fetched(1), subject) }).toEqual({ subject, outcome: "stored" });
      expect({ subject, key: dedupeKeyOfHeader(`${header}\r\n`) }).toEqual({ subject, key: rig.record(`${subject}.email`).mail!.messageId });
    }
  });

  it("the same message handed in twice at once is stored once", async () => {
    const rig = fakeTarget();
    const ingest = mailIngest(rig.target, FOLDER);
    const raw = utf8.encode(message("Rent"));
    const outcomes = await Promise.all([ingest.ingest(raw, fetched(5), "Message 5"), ingest.ingest(raw, fetched(5), "Message 5")]);
    expect(outcomes.sort()).toEqual(["present", "stored"]);
    expect(rig.records()).toHaveLength(1);
  });

  it("counts the new dates in what it stored", async () => {
    const due: Fact = { id: "due:1", kind: "due", document: "invoice", value: "2099-10-01", source: "jsonld", confidence: 1, accepted: "exact" };
    const rig = fakeTarget({ factsFor: (name) => (name === "Rent.email" ? [due] : []) });
    const ingest = mailIngest(rig.target, FOLDER);
    await ingest.ingest(utf8.encode(message("Rent")), fetched(5), "Message 5");
    expect(ingest.dates()).toBe(1);
  });
});
