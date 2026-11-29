/**
 * Stores mail in the vault: messages imported from .eml and .mbox files,
 * and messages fetched from a mailbox.
 *
 * One path stores a message, wherever it came from (`mailIngest`): the
 * message becomes an email record in its folder under Mail, and each
 * attachment a file in that folder's Attachments/<year> that names its
 * email. A message already in the vault (same Message-ID, or the same
 * fallback key) is counted and left alone, so importing a file twice,
 * importing what was fetched, or fetching what was imported stores nothing
 * twice. An attachment already in the vault (same digest) is linked, not
 * stored again.
 *
 * `importMail` is one finite pass over the messages in the files it is
 * given, into Mail/Imported.
 */

import type { MailMeta } from "@engramer/crypto";
import { itemsOf } from "../intel/agenda";
import type { Fact } from "../intel/facts";
import { describeImport, type ActivityJob } from "../activity";
import { parseMessage, type ParsedMessage } from "../intel/mime";
import type { UploadSource } from "../transfer";
import { EMAIL_MIME } from "./kind";
import { splitMbox } from "./mbox";
import { buildEmail, type MessageOrigin } from "./record";

export type { MessageOrigin } from "./record";

/** Messages larger than this are skipped and named in the report. */
export const MESSAGE_MAX = 50 * 1024 * 1024;
/** Messages being stored at once. */
export const MAIL_IN_FLIGHT = 2;

const RECORDS_FOLDER = ["Mail", "Imported"];

export interface ImportReport {
  imported: number;
  alreadyPresent: number;
  skipped: { name: string; reason: string }[];
  attachments: number;
  /** Dates that count, found in what this import stored: one line, never a notice per date. */
  dates: number;
}

/** What the importer needs from the store. */
export interface ImportTarget {
  /** Every file the library holds, trashed and shared-in ones included. */
  files(): Iterable<{
    id: string;
    digest?: string;
    mail?: MailMeta;
    trashed?: boolean;
    shared?: boolean;
    facts?: Fact[];
  }>;
  ensureFolderPath(path: string[]): Promise<string>;
  /** Uploads one source into a folder through the normal upload path. */
  store(file: UploadSource, folderId: string): Promise<{ id: string; digest?: string }>;
  /** Rewrites an email record's mail fields. */
  setMail(id: string, mail: MailMeta): Promise<void>;
  begin(job: Omit<ActivityJob, "startedAt">): void;
  update(patch: Partial<ActivityJob>): void;
  finish(title: string, detail?: string): void;
  /** The message parser; the worker-backed one unless a caller says otherwise. */
  parse?(raw: Uint8Array): Promise<ParsedMessage>;
}

/**
 * What happened to a message handed to the ingest path. `partial`: the
 * email is stored, and a file of it is not (an attachment that failed, or
 * the email's list of them); handing the message in again finishes it.
 * `unstored`: the library did not take the email (the upload failed), which
 * says nothing against the message. `skipped`: the message cannot be used
 * (too large, not an email, not readable). All three are named in the
 * report.
 */
export type Ingested = "stored" | "present" | "partial" | "unstored" | "skipped";

/** The one path that stores a message, for an import and for a fetch alike. */
export interface MailIngest {
  /** Stores one message; resolves with what happened to it, and does not reject. */
  ingest(raw: Uint8Array, from: MessageOrigin, fallbackName: string): Promise<Ingested>;
  /** Whether the library already holds this Message-ID (or fallback key), in the Trash included. */
  holds(key: string): boolean;
  /** What this ingest stored, found present and skipped so far. */
  report: ImportReport;
  /** The dates that count, found in what this ingest stored: one the email and its attachment both state is one. */
  dates(): number;
}

/** A file to upload, carrying the metadata the importer already knows. */
function sourceWith(
  parts: BlobPart[],
  name: string,
  type: string,
  lastModified: number,
  meta: UploadSource["meta"],
): UploadSource {
  return Object.assign(new File(parts, name, { type, lastModified }), { meta });
}

/** The Subject header read straight from the bytes, to name a message that cannot be parsed. */
function subjectOf(raw: Uint8Array): string {
  const head = new TextDecoder("latin1").decode(raw.subarray(0, 64 * 1024)).split(/\r?\n\r?\n/)[0] ?? "";
  const match = /^subject:[ \t]*(.*(?:\r?\n[ \t].*)*)/im.exec(head);
  return (match?.[1] ?? "").replace(/\r?\n[ \t]+/g, " ").trim().slice(0, 120);
}

/** Whether a parse found anything that makes it an email. */
function readable(parsed: ParsedMessage): boolean {
  return Boolean(
    parsed.from ||
      parsed.subject ||
      parsed.messageId ||
      parsed.date ||
      parsed.text ||
      parsed.html ||
      parsed.attachments.length > 0,
  );
}

function shortReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * The key the library holds a message under, from its Message-ID header
 * alone, so a fetch can skip a message before it asks for the body. A
 * message with no Message-ID is known only by its content: undefined.
 */
export function dedupeKeyOfHeader(messageIdHeader: string | undefined): string | undefined {
  // Unfolded as the parser unfolds it: the line break goes, the whitespace
  // of the fold stays.
  const id = (messageIdHeader ?? "").replace(/\r?\n(?=[ \t])/g, "").trim();
  return id || undefined;
}

/**
 * The path that stores messages into `folderPath` (the email records) and
 * its Attachments/<year> folders. It reads what the account holds once,
 * when it is made, and keeps that view current with what it stores.
 * `progress` is told after each message, with the stored message's name.
 */
export function mailIngest(target: ImportTarget, folderPath: string[], progress: (current?: string) => void = () => {}): MailIngest {
  const parse = target.parse ?? parseMessage;
  const attachmentsFolder = [...folderPath, "Attachments"];
  const report: ImportReport = { imported: 0, alreadyPresent: 0, skipped: [], attachments: 0, dates: 0 };
  // What this ingest stored, to count the dates found in it.
  const stored = new Set<string>();

  // What this account already holds. Files other accounts share in do not
  // count: a share can be revoked, so stored mail keeps its own copies.
  // Emails count even in the Trash: a deleted email is not brought back by
  // importing or fetching the same message again.
  const keys = new Set<string>();
  const present = new Map<string, { id: string; mail: MailMeta }>();
  const byDigest = new Map<string, Promise<string>>();
  for (const file of target.files()) {
    if (file.shared) {
      continue;
    }
    if (file.mail?.messageId) {
      keys.add(file.mail.messageId);
      present.set(file.mail.messageId, { id: file.id, mail: file.mail });
    }
    if (file.digest && !file.trashed) {
      byDigest.set(file.digest, Promise.resolve(file.id));
    }
  }

  // Folders are created on first need, so a run that finds nothing new
  // leaves no empty folders behind.
  const folders = new Map<string, Promise<string>>();
  const folder = (path: string[]) => {
    const key = path.join("\u0000");
    let pending = folders.get(key);
    if (!pending) {
      pending = target.ensureFolderPath(path);
      pending.catch(() => folders.delete(key));
      folders.set(key, pending);
    }
    return pending;
  };

  /** Stores an email's attachments, or links the ones already here; answers their ids in order. */
  const storeAttachments = async (
    recordId: string,
    built: ReturnType<typeof buildEmail>,
    label: string,
  ): Promise<string[]> => {
    const date = built.meta.date;
    const year = date ? String(new Date(date).getFullYear()) : "Undated";
    const ids: string[] = [];
    for (const attachment of built.attachments) {
      let pending = byDigest.get(attachment.digest);
      if (!pending) {
        pending = (async () => {
          const file = sourceWith([attachment.bytes as BlobPart], attachment.name, attachment.mime, date || Date.now(), {
            mailParent: recordId,
          });
          // The bytes going up are the decoded part, all of them.
          if (file.size !== attachment.bytes.length) {
            throw new Error("the attachment's size changed on the way to upload");
          }
          const saved = await target.store(file, await folder([...attachmentsFolder, year]));
          if (saved.digest && saved.digest !== attachment.digest) {
            throw new Error("the stored bytes differ from the attachment");
          }
          stored.add(saved.id);
          report.attachments++;
          return saved.id;
        })();
        const claimed = pending;
        claimed.catch(() => {
          if (byDigest.get(attachment.digest) === claimed) {
            byDigest.delete(attachment.digest);
          }
        });
        byDigest.set(attachment.digest, claimed);
      }
      try {
        ids.push(await pending);
      } catch (error) {
        report.skipped.push({
          name: `${attachment.name} (with ${label})`,
          reason: `could not be stored: ${shortReason(error)}`,
        });
      }
    }
    return ids;
  };

  /**
   * Stores an email's files and lists them on its record. Answers whether
   * the email is whole now. One that is not is remembered with the files it
   * has, so handing the message in again finishes it.
   */
  const finish = async (recordId: string, mail: MailMeta, built: ReturnType<typeof buildEmail>, label: string): Promise<boolean> => {
    const ids = await storeAttachments(recordId, built, label);
    let listed = mail.attachmentIds;
    if (ids.length !== listed.length || ids.some((id, i) => id !== listed[i])) {
      try {
        await target.setMail(recordId, { ...mail, attachmentIds: ids });
        listed = ids;
      } catch (error) {
        report.skipped.push({ name: label, reason: `its attachments could not be listed: ${shortReason(error)}` });
      }
    }
    const whole = listed.length >= built.attachments.length;
    if (!whole) {
      present.set(built.dedupeKey, { id: recordId, mail: { ...mail, attachmentIds: listed } });
    }
    return whole;
  };

  const ingest: MailIngest["ingest"] = async (raw, from, fallbackName) => {
    const label = subjectOf(raw) || fallbackName;
    if (raw.length > MESSAGE_MAX) {
      report.skipped.push({ name: label, reason: "larger than 50 MB" });
      return "skipped";
    }
    let parsed: ParsedMessage;
    try {
      parsed = await parse(raw);
    } catch (error) {
      report.skipped.push({ name: label, reason: `could not be read: ${shortReason(error)}` });
      return "skipped";
    }
    if (!readable(parsed)) {
      report.skipped.push({ name: label, reason: "not an email" });
      return "skipped";
    }
    const built = buildEmail(parsed, raw, from);
    if (keys.has(built.dedupeKey)) {
      report.alreadyPresent++;
      // An earlier run that stored the email but not all of its files
      // (a dropped connection, a closed tab) is finished now. A complete
      // email is left alone: its list never shrinks, so an attachment the
      // owner deleted since is not stored again.
      const existing = present.get(built.dedupeKey);
      let whole = true;
      if (existing && existing.mail.attachmentIds.length < built.attachments.length) {
        // Claimed before the wait, so the same message twice in flight is
        // finished once.
        present.delete(built.dedupeKey);
        whole = await finish(existing.id, existing.mail, built, label);
      }
      progress();
      return whole ? "present" : "partial";
    }
    // Claimed before any await, so the same message twice in flight is
    // stored once.
    keys.add(built.dedupeKey);
    const date = built.meta.date;
    let recordId: string;
    try {
      const record = sourceWith(
        [JSON.stringify(built.record)],
        built.name,
        EMAIL_MIME,
        date || Date.now(),
        { mail: built.meta },
      );
      recordId = (await target.store(record, await folder(folderPath))).id;
      stored.add(recordId);
    } catch (error) {
      keys.delete(built.dedupeKey);
      report.skipped.push({ name: label, reason: `could not be stored: ${shortReason(error)}` });
      return "unstored";
    }
    report.imported++;

    const whole = await finish(recordId, built.meta, built, label);
    progress(built.record.subject || built.name);
    return whole ? "stored" : "partial";
  };

  const dates = () => {
    // A date the email and its attachment both state is one new date.
    const storedFiles = [...target.files()]
      .filter((file) => stored.has(file.id))
      .map((file) => ({ id: file.id, tags: [], facts: file.facts ?? [], trashed: false }));
    return new Set(
      itemsOf(storedFiles, Date.now(), { name: "all" }).map(({ fact }) => `${fact.kind}|${fact.value}|${fact.time ?? ""}`),
    ).size;
  };

  return { ingest, holds: (key) => keys.has(key), report, dates };
}

export async function importMail(sources: UploadSource[], target: ImportTarget): Promise<ImportReport> {
  const controller = new AbortController();
  const allEml = sources.every((s) => /\.eml$/i.test(s.name) || s.type === "message/rfc822");
  target.begin({
    kind: "importing",
    title: "Importing mail",
    done: 0,
    // An mbox does not say how many messages it holds until it is read.
    total: allEml ? sources.length : 0,
    failed: 0,
    stop: () => controller.abort(),
  });
  const progress = (current?: string) =>
    target.update({
      done: report.imported + report.alreadyPresent + report.skipped.length,
      failed: report.skipped.length,
      ...(current ? { current } : {}),
    });
  const mail = mailIngest(target, RECORDS_FOLDER, progress);
  const report = mail.report;

  const inFlight = new Set<Promise<void>>();
  for (const source of sources) {
    if (controller.signal.aborted) {
      break;
    }
    try {
      await splitMbox(
        source,
        async (raw, index) => {
          while (inFlight.size >= MAIL_IN_FLIGHT) {
            await Promise.race(inFlight);
          }
          // Stop may have come while waiting for a slot.
          if (controller.signal.aborted) {
            return;
          }
          const name = `Message ${index + 1} in ${source.name}`;
          const job: Promise<void> = mail
            .ingest(raw, { kind: "import", label: source.name }, name)
            .then(() => undefined)
            .catch((error: unknown) => {
              report.skipped.push({ name, reason: shortReason(error) });
            })
            .finally(() => {
              inFlight.delete(job);
              progress();
            });
          inFlight.add(job);
        },
        controller.signal,
        {
          // Never held whole: the splitter hands over its head to name it.
          maxMessageBytes: MESSAGE_MAX,
          onOversized: async (head, index) => {
            report.skipped.push({
              name: subjectOf(head) || `Message ${index + 1} in ${source.name}`,
              reason: "larger than 50 MB",
            });
            progress();
          },
        },
      );
    } catch (error) {
      report.skipped.push({ name: source.name, reason: shortReason(error) });
    }
  }
  await Promise.all(inFlight);

  report.dates = mail.dates();

  const said = describeImport(report, controller.signal.aborted);
  target.finish(said.title, said.detail);
  return report;
}
