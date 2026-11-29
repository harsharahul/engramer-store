import { beforeAll, describe, expect, it, vi } from "vitest";
import { encryptBytes, encryptFileMetadata, generateKey, ready, secretBoxSeal } from "@engramer/crypto";
import type { PreparedFile } from "./transfer";
import type { FileDto, FolderDto } from "./api";

const gauge = vi.hoisted(() => ({
  running: 0,
  peak: 0,
  analyzeOpts: [] as (undefined | { defer?: boolean })[],
}));

const rig = vi.hoisted(() => ({
  blobPuts: [] as string[],
  thumbAttempts: 0,
  stampedSourceIds: [] as (string | undefined)[],
  /** The batch route's stand-in; null plays an older server (404), so
   * bulk actions fall back to the single routes the tests stub. */
  batch: null as null | ((body: unknown) => Promise<unknown>),
  /** The content generation the stand-in backend names in its upload
   * reply; unset, the reply names none, as the older tests expect. */
  generation: undefined as number | undefined,
}));

vi.mock("./api", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api")>();
  return {
    ...original,
    uploadBlob: async (
      id: string,
      kind: string,
      bytes: Uint8Array,
      _onProgress?: unknown,
      _signal?: unknown,
      opts?: { onBody?: (body: unknown) => void },
    ) => {
      rig.blobPuts.push(`${kind}:${id}`);
      if (rig.generation !== undefined) {
        opts?.onBody?.({ size: bytes.length, generation: rig.generation });
      }
      return bytes.length;
    },
    api: {
      ...original.api,
      createFile: async (
        folderId: string | null,
        encryptedKey: FileDto["encryptedKey"],
        encryptedMeta: FileDto["encryptedMeta"],
      ): Promise<FileDto> => ({
        id: `new-${rig.blobPuts.length}`,
        folderId,
        encryptedKey,
        encryptedMeta,
        size: 0,
        thumbSize: 0,
        indexSize: 0,
        uploaded: false,
        trashed: false,
        deleted: false,
        updateSeq: 1,
        createdAt: 1,
        updatedAt: 1,
        // Both backends name the row's generation in the create answer:
        // 0, no content yet.
        generation: 0,
      }),
      batchFiles: async (body: unknown) => {
        if (!rig.batch) {
          throw new original.ApiError(404, "not found");
        }
        return rig.batch(body);
      },
    },
  };
});

vi.mock("./transfer", async (importOriginal) => {
  const original = await importOriginal<typeof import("./transfer")>();
  return {
    ...original,
    analyzeFile: async (
      file: File,
      _signal?: AbortSignal,
      _onPhase?: (phase: string) => void,
      opts?: { defer?: boolean; skip?: { text?: boolean; meaning?: boolean } },
    ): Promise<PreparedFile> => {
      gauge.analyzeOpts.push(opts);
      gauge.running++;
      gauge.peak = Math.max(gauge.peak, gauge.running);
      rig.thumbAttempts++;
      await new Promise((resolve) => setTimeout(resolve, 25));
      gauge.running--;
      // Images thumbnail; the mock cannot decode a video, standing in for
      // a codec the web layer cannot decode. A text reading finds nothing
      // (the OCR mock answers undefined) and a meaning reading yields one
      // vector, each only when not told to skip it.
      const image = file.type.startsWith("image/");
      const media = image || file.type.startsWith("video/");
      const category = image ? "Photos" : file.type.startsWith("video/") ? "Videos" : "Other";
      const readText = !opts?.defer && opts?.skip?.text !== true && image;
      const embedded = !opts?.defer && opts?.skip?.meaning !== true && media;
      return {
        meta: {
          name: file.name,
          mime: file.type || "image/jpeg",
          size: file.size,
          mtime: 1,
          category,
          tags: [category.toLowerCase()],
          ...(readText ? { noText: true } : {}),
          ...(embedded ? { hasClip: true, clipVersion: 1 } : {}),
        },
        analysis: { category: category as "Photos", tags: [category.toLowerCase()] },
        thumbnail: image
          ? { bytes: new Uint8Array(9), width: 100, height: 80, blur: "bl" }
          : null,
        ...(embedded ? { clip: new Float32Array([0.5, 0.5, 0.5, 0.5]) } : {}),
      };
    },
    makeThumbnail: async (_file: File, mime: string) => {
      rig.thumbAttempts++;
      return mime.startsWith("image/")
        ? { bytes: new Uint8Array(9), width: 100, height: 80, blur: "bl" }
        : null;
    },
    downloadAndDecrypt: async () => new Uint8Array(16),
    encryptAndUpload: async (
      file: File,
      folderId: string | null,
      masterKey: Uint8Array,
      prepared: PreparedFile,
    ) => {
      rig.stampedSourceIds.push(prepared.meta.sourceId);
      const fileKey = generateKey();
      const dto: FileDto = {
        id: `up-${file.name}`,
        folderId,
        encryptedKey: secretBoxSeal(fileKey, masterKey),
        encryptedMeta: encryptFileMetadata(prepared.meta, fileKey),
        size: file.size,
        thumbSize: 0,
        indexSize: 0,
        uploaded: true,
        trashed: false,
        deleted: false,
        updateSeq: 1,
        createdAt: 1,
        updatedAt: 1,
      };
      return { dto, fileKey, meta: prepared.meta };
    },
  };
});

vi.mock("./intel/semantic", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./intel/semantic")>()),
  embedImage: async () => new Float32Array([0.5, 0.5, 0.5, 0.5]),
}));

vi.mock("./intel/ocr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./intel/ocr")>()),
  recognizeImage: async () => undefined,
}));

import { api, ApiError } from "./api";
import { encodeIndexPayload } from "./indexblob";
import {
  clipComparable,
  metadataOf,
  needsClip,
  needsProcessing,
  needsText,
  needsThumb,
  pendingDerivatives,
  staleText,
  useStore,
  wantsOriginal,
  type FileEntry,
} from "./store";

/**
 * Metadata is rebuilt from the in-memory entry on every patch, so anything
 * metadataOf forgets is destroyed the next time a file is renamed, tagged or
 * favorited. These tests exist because that is silent: nothing fails, the file
 * still opens, and the loss is only visible much later when a check that
 * needed the missing field cannot run.
 */

const entry = (over: Partial<FileEntry> = {}): FileEntry => ({
  id: "f1",
  folderId: null,
  name: "passport.pdf",
  mime: "application/pdf",
  size: 1024,
  mtime: 1_700_000_000_000,
  hasText: false,
  hasClip: false,
  inlineText: false,
  tags: ["documents"],
  facts: [],
  favorite: false,
  key: new Uint8Array(32),
  hasThumb: false,
  trashed: false,
  createdAt: 1,
  updatedAt: 2,
  ...over,
});

describe("metadataOf", () => {
  it("keeps the content digest, which a patch would otherwise erase", () => {
    const digest = "b1946ac92492d2347c6235b4d2611184";
    expect(metadataOf(entry({ digest })).digest).toBe(digest);
  });

  it("keeps the facts read out of the file", () => {
    const facts = [
      {
        id: "f1:expiry:2029-03-12",
        kind: "expiry" as const,
        document: "passport" as const,
        value: "2029-03-12",
        source: "mrz" as const,
        confidence: 1,
        confirmed: true,
      },
    ];
    expect(metadataOf(entry({ facts })).facts).toEqual(facts);
  });

  it("keeps a fact's acceptance and reader, which a patch would otherwise erase", () => {
    const facts = [
      {
        id: "event:2027-03-04 check-in",
        kind: "event" as const,
        document: "hotel-booking" as const,
        value: "2027-03-04",
        label: "Check-in",
        source: "jsonld" as const,
        confidence: 1,
        accepted: "exact" as const,
        reader: "booking data",
      },
    ];
    expect(metadataOf(entry({ facts })).facts).toEqual(facts);
  });

  it("writes no facts field at all for a file that carries none", () => {
    expect(metadataOf(entry())).not.toHaveProperty("facts");
  });

  it("keeps the embedding model version, which a patch would otherwise erase", () => {
    expect(metadataOf(entry({ hasClip: true, clipVersion: 3 })).clipVersion).toBe(3);
    expect(metadataOf(entry({}))).not.toHaveProperty("clipVersion");
  });

  it("keeps the reading stamp, which a patch would otherwise erase", () => {
    const reading = {
      reader: "apple",
      rank: 2,
      version: 1,
      digest: "d1",
      tasks: ["summary", "facts"] as ("summary" | "facts")[],
      outcome: "found" as const,
      tries: 1,
      at: 5,
    };
    expect(metadataOf(entry({ reading, assistVersion: 1 }))).toMatchObject({ reading, assistVersion: 1 });
    expect(metadataOf(entry())).not.toHaveProperty("reading");
  });

  it("keeps the backup source id, which a patch would otherwise erase", () => {
    expect(metadataOf(entry({ sourceId: "asset-99" })).sourceId).toBe("asset-99");
  });

  it("writes no sourceId for a file never backed up from the library", () => {
    expect(metadataOf(entry())).not.toHaveProperty("sourceId");
  });

  it("metadataOf keeps an email's mail fields", () => {
    const mail = {
      messageId: "<booking-1@example.com>",
      from: "Example Air",
      fromAddress: "bookings@example.com",
      to: ["traveller@example.com"],
      date: 1_760_000_000_000,
      subject: "Your booking",
      attachmentIds: ["att-1", "att-2"],
    };
    expect(metadataOf(entry({ mail })).mail).toEqual(mail);
    expect(metadataOf(entry())).not.toHaveProperty("mail");
  });

  it("metadataOf keeps an attachment's mailParent", () => {
    expect(metadataOf(entry({ mailParent: "email-7" })).mailParent).toBe("email-7");
    expect(metadataOf(entry())).not.toHaveProperty("mailParent");
  });

  it("still carries the fields it always did", () => {
    const meta = metadataOf(entry({ category: "Documents", favorite: true }));
    expect(meta).toMatchObject({
      name: "passport.pdf",
      mime: "application/pdf",
      category: "Documents",
      tags: ["documents"],
      favorite: true,
    });
  });
});

/**
 * A multi-photo pick from a phone is the common upload, and its wall-clock
 * time is the per-file pipeline times the batch when nothing overlaps. The
 * folder path has had a bounded pool from the start; this holds the plain
 * file path to the same standard.
 */
describe("uploadFiles", () => {
  beforeAll(async () => {
    await ready();
  });

  it("overlaps the per-file pipelines instead of uploading one at a time", async () => {
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey: generateKey(),
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
    });
    const files = Array.from(
      { length: 6 },
      (_, i) => new File([new Uint8Array(64)], `p${i}.jpg`, { type: "image/jpeg" }),
    );
    await useStore.getState().uploadFiles(files, "folder-1");
    expect(gauge.peak).toBeGreaterThan(1);
    expect(gauge.peak).toBeLessThanOrEqual(4);
    expect(useStore.getState().files.size).toBe(6);
  });

  /**
   * A photo added by hand through the picker used to carry no library
   * identity, so the automatic backup re-uploaded it under another name.
   * The picker now says which asset each file came from; the stamp is what
   * the backup ledger keys on.
   */
  it("stamps a picked source's library id into its metadata", async () => {
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey: generateKey(),
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
    });
    rig.stampedSourceIds.length = 0;
    const picked = Object.assign(
      new File([new Uint8Array(8)], "IMG_7.HEIC", { type: "image/heic" }),
      { sourceId: "asset-77" },
    );
    const plain = new File([new Uint8Array(8)], "notes.txt", { type: "text/plain" });
    await useStore.getState().uploadFiles([picked, plain], "folder-1");
    expect(rig.stampedSourceIds).toContain("asset-77");
    expect(rig.stampedSourceIds).toContain(undefined);
  });

  it("uploadFiles writes a source's extra metadata into the file", async () => {
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey: generateKey(),
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
    });
    // An attachment knows which email it came with; analysis, which would
    // call it "Other", must not overwrite what the caller set.
    const attachment = Object.assign(
      new File([new Uint8Array(8)], "ticket.pdf", { type: "application/pdf" }),
      { meta: { mailParent: "e1", category: "Receipts" } },
    );
    await useStore.getState().uploadFiles([attachment], "folder-1");
    const stored = useStore.getState().files.get("up-ticket.pdf")!;
    expect(stored.mailParent).toBe("e1");
    expect(stored.category).toBe("Receipts");
  });
});

/**
 * Files can arrive without thumbnails: the iOS Files-app provider has no
 * way to make one, and nothing on the server ever can (the server never
 * sees pixels). Whichever signed-in device notices the gap fills it, so
 * these tests pin the sweep's contract: fill exactly the files that need
 * it, honor the phone's size cap, and never retry a file that failed.
 */
/**
 * Backed-up photos used to be stored under their export path (asset id
 * prefixed to the camera name). The one-shot tidy renames exactly those,
 * and nothing else: files without a stamp, files whose prefix is not
 * their own id, and the trash are all left alone.
 */
describe("tidyBackupNames", () => {
  it("renames only files whose stored name is their own export path", async () => {
    const renames: [string, string][] = [];
    const rows: FileEntry[] = [
      entry({
        id: "f1",
        name: "ASSET_1_L0_001-IMG_0042.HEIC",
        sourceId: "ASSET-1/L0/001",
      }),
      entry({ id: "f2", name: "IMG_0043.HEIC", sourceId: "ASSET-2/L0/001" }),
      entry({ id: "f3", name: "ASSET_9_L0_001-doc.pdf" }),
      entry({
        id: "f4",
        name: "ASSET_4_L0_001-IMG_0044.HEIC",
        sourceId: "ASSET-4/L0/001",
        trashed: true,
      }),
    ];
    useStore.setState({
      files: new Map(rows.map((f) => [f.id, f])),
      renameFile: async (id: string, name: string) => {
        renames.push([id, name]);
      },
    });
    const renamed = await useStore.getState().tidyBackupNames();
    expect(renamed).toBe(1);
    expect(renames).toEqual([["f1", "IMG_0042.HEIC"]]);
  });
});

describe("processLibrary", () => {
  beforeAll(async () => {
    await ready();
  });

  const seed = (entries: FileEntry[]) => {
    const masterKey = generateKey();
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey,
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
      files: new Map(entries.map((e) => [e.id, e])),
    });
    const keys = new Map(entries.map((e) => [e.id, e.key]));
    (api as unknown as Record<string, unknown>).patchFile = async (
      id: string,
      patch: { encryptedMeta: FileDto["encryptedMeta"] },
    ): Promise<FileDto> => ({
      id,
      folderId: null,
      encryptedKey: secretBoxSeal(keys.get(id)!, masterKey),
      encryptedMeta: patch.encryptedMeta,
      size: 16,
      // The thumbnail upload preceded this patch, so the reply's row
      // already counts it; hasThumb flips from this very response.
      thumbSize: 9,
      indexSize: 0,
      uploaded: true,
      trashed: false,
      deleted: false,
      updateSeq: 2,
      createdAt: 1,
      updatedAt: 2,
    });
    rig.blobPuts.length = 0;
    rig.thumbAttempts = 0;
  };

  /**
   * The Files-app shape: name, type, size and time and nothing else. One
   * visit, one download, and the file has its preview, its category and
   * its basic tags, the way an upload from this app would.
   */
  it("gives a file stored bare its preview, category and tags in one visit", async () => {
    seed([entry({ id: "img1", name: "roll.jpg", mime: "image/jpeg", hasThumb: false, tags: [] })]);
    const counts = await useStore.getState().processLibrary();
    expect(counts.files).toBe(1);
    expect(counts.previews).toBe(1);
    expect(counts.tagged).toBe(1);
    // Exactly one read of the original for everything it owed.
    expect(rig.thumbAttempts).toBe(1);
    expect(rig.blobPuts).toEqual(["thumbnail:img1"]);
    const after = useStore.getState().files.get("img1")!;
    expect(after.hasThumb).toBe(true);
    expect(after.width).toBe(100);
    expect(after.height).toBe(80);
    expect(after.blur).toBe("bl");
    expect(after.category).toBe("Photos");
    expect(after.tags).toEqual(["photos"]);
    // The pass left one entry saying what it did.
    const { activity } = useStore.getState();
    expect(activity.job).toBeNull();
    expect(activity.log[0]!.title).toBe("Processed 1 file");
    expect(activity.log[0]!.detail).toContain("1 preview");
  });

  it("skips non-candidates, honors the size cap, and never retries a failure", async () => {
    seed([
      entry({ id: "done", mime: "image/jpeg", hasThumb: true, category: "Photos" }),
      entry({ id: "gone", mime: "image/jpeg", trashed: true }),
      entry({ id: "doc", mime: "application/pdf", category: "Documents" }),
      entry({ id: "huge", mime: "image/jpeg", size: 50 * 1024 * 1024, category: "Photos" }),
      // The mock cannot thumbnail a video, standing in for a codec the
      // web layer cannot decode: attempted once, then left alone.
      entry({ id: "clip", mime: "video/mp4", category: "Videos" }),
    ]);
    const skip = new Set<string>();
    const counts = await useStore.getState().processLibrary({ skip, maxBytes: 32 * 1024 * 1024 });
    expect(counts.previews).toBe(0);
    expect(rig.blobPuts).toEqual([]);
    expect(rig.thumbAttempts).toBe(1);
    expect(skip.has("clip")).toBe(true);
    expect(skip.has("huge")).toBe(false);

    const again = await useStore.getState().processLibrary({ skip, maxBytes: 32 * 1024 * 1024 });
    expect(again.files).toBe(0);
    expect(rig.thumbAttempts).toBe(1);
  });

  it("gives a file that only lacks a category its category without a download", async () => {
    seed([entry({ id: "pdf1", name: "notes.pdf", mime: "application/pdf", hasThumb: false, tags: [] })]);
    const counts = await useStore.getState().processLibrary();
    expect(counts.tagged).toBe(1);
    expect(rig.thumbAttempts).toBe(0);
    const after = useStore.getState().files.get("pdf1")!;
    expect(after.category).toBe("Documents");
    expect(after.tags).toContain("documents");
    expect(after.tags).toContain("pdf");
  });
});

/**
 * The scanner sweeps were built for a hand-invoked palette command; run
 * automatically they must remember what they already attempted, or one
 * stubborn file would be rescanned after every sync for as long as the
 * tab lives.
 */
describe("sweeps remember what they attempted", () => {
  beforeAll(async () => {
    await ready();
  });

  it("processLibrary skips ids in the given set, records attempts, and names failures", async () => {
    const calls: string[] = [];
    const original = useStore.getState().processFile;
    useStore.setState({
      files: new Map([["p1", entry({ id: "p1", name: "p1.jpg", mime: "image/jpeg", hasClip: false })]]),
      processFile: async (id: string) => {
        calls.push(id);
        throw new Error("unreadable");
      },
    });
    try {
      const skip = new Set<string>();
      const outcomes: Array<[string, boolean]> = [];
      const counts = await useStore
        .getState()
        .processLibrary({ skip, onOutcome: (id, ok) => outcomes.push([id, ok]) });
      expect(calls).toEqual(["p1"]);
      expect(skip.has("p1")).toBe(true);
      expect(outcomes).toEqual([["p1", false]]);
      expect(counts.failed).toEqual(["p1.jpg"]);
      await useStore.getState().processLibrary({ skip });
      expect(calls).toEqual(["p1"]);
    } finally {
      useStore.setState({ processFile: original });
    }
  });

  it("scanLibraryForFacts skips ids in the given set and records new attempts", async () => {
    useStore.setState({
      files: new Map([
        ["d1", entry({ id: "d1", mime: "text/plain", text: "no dates in here", facts: [] })],
      ]),
    });
    const totals: number[] = [];
    const unsub = useStore.subscribe((s) => {
      if (s.activity.job?.title === "Reading dates") {
        totals.push(s.activity.job.total);
      }
    });
    const skip = new Set<string>();
    await useStore.getState().scanLibraryForFacts({ skip });
    expect(totals.length).toBeGreaterThan(0);
    expect(totals.every((t) => t === 1)).toBe(true);
    expect(skip.has("d1")).toBe(true);
    totals.length = 0;
    await useStore.getState().scanLibraryForFacts({ skip });
    expect(totals).toEqual([]);
    unsub();
  });
});

/**
 * A running sweep must stop when asked: the file in hand finishes, the
 * rest wait for another day. Downloading someone's originals is not
 * something an app gets to insist on.
 */
describe("sweeps stop when asked", () => {
  const stopAfter = (n: number) => {
    let seen = 0;
    return {
      probe: () => seen >= n,
      count: () => seen++,
    };
  };

  it("processLibrary stops between files, and the bell's Stop ends it too", async () => {
    const gate = stopAfter(1);
    const original = useStore.getState().processFile;
    useStore.setState({
      files: new Map([
        ["t1", entry({ id: "t1", name: "a.jpg", mime: "image/jpeg" })],
        ["t2", entry({ id: "t2", name: "b.jpg", mime: "image/jpeg" })],
        ["t3", entry({ id: "t3", name: "c.jpg", mime: "image/jpeg" })],
        ["t4", entry({ id: "t4", name: "d.jpg", mime: "image/jpeg" })],
      ]),
      processFile: async () => {
        gate.count();
        return { previews: 1, text: 0, meaning: 0, tagged: 0, facts: 0, summaries: 0, summaryPaused: 0 };
      },
    });
    try {
      const counts = await useStore.getState().processLibrary({ stop: gate.probe });
      // Two lanes may already hold a file each when the stop lands.
      expect(counts.files).toBeLessThanOrEqual(2);
      expect(counts.files).toBeLessThan(4);
      expect(counts.stopped).toBe(true);
      expect(counts.remaining).toBeGreaterThan(0);
      expect(useStore.getState().activity.log[0]!.title).toMatch(/^Stopped after/);

      // The job's own Stop, the one the bell shows.
      let seen = 0;
      useStore.setState({
        processFile: async () => {
          seen++;
          if (seen === 1) {
            useStore.getState().activity.job?.stop?.();
          }
          return { previews: 1, text: 0, meaning: 0, tagged: 0, facts: 0, summaries: 0, summaryPaused: 0 };
        },
      });
      const viaBell = await useStore.getState().processLibrary();
      expect(viaBell.stopped).toBe(true);
      expect(seen).toBeLessThan(4);
    } finally {
      useStore.setState({ processFile: original });
    }
  });

  it("scanLibraryForFacts stops between files", async () => {
    useStore.setState({
      files: new Map([
        ["d1", entry({ id: "d1", name: "a.txt", mime: "text/plain", text: "plain words" })],
        ["d2", entry({ id: "d2", name: "b.txt", mime: "text/plain", text: "plain words" })],
      ]),
    });
    const totals: number[] = [];
    const unsub = useStore.subscribe((s) => {
      if (s.activity.job?.title === "Reading dates" && s.activity.job.current) {
        totals.push(s.activity.job.done);
      }
    });
    let iterations = 0;
    await useStore.getState().scanLibraryForFacts({
      stop: () => iterations++ >= 1,
    });
    unsub();
    // Two candidates, one iteration before the stop was honored.
    expect(totals).toEqual([0]);
  });
});

/**
 * Meaning vectors from different models are not comparable: a cosine
 * between them is noise that ranks with confidence. Every embedding
 * therefore carries the version of the model that made it, the sweep
 * re-opens files whose version lags, and search only compares vectors the
 * current model can answer for. Absence reads as version 1: everything
 * stored before the tag existed came from the first model.
 */
describe("embedding model version", () => {
  it("needsClip re-opens files without a vector or with a stale one", () => {
    const image = (over: Partial<FileEntry>) => entry({ mime: "image/jpeg", ...over });
    expect(needsClip(image({ hasClip: false }), 1)).toBe(true);
    expect(needsClip(image({ hasClip: true }), 1)).toBe(false);
    expect(needsClip(image({ hasClip: true }), 2)).toBe(true);
    expect(needsClip(image({ hasClip: true, clipVersion: 2 }), 2)).toBe(false);
    expect(needsClip(image({ hasClip: true, trashed: true }), 2)).toBe(false);
    // A video embeds from its stored poster frame; without one there is
    // nothing to embed yet.
    expect(needsClip(entry({ mime: "video/mp4", hasThumb: false }), 1)).toBe(false);
    expect(needsClip(entry({ mime: "video/mp4", hasThumb: true }), 1)).toBe(true);
    expect(needsClip(entry({ mime: "application/pdf" }), 1)).toBe(false);
  });

  it("needsThumb wants exactly the untrashed media without a preview", () => {
    expect(needsThumb(entry({ mime: "image/jpeg", hasThumb: false }))).toBe(true);
    expect(needsThumb(entry({ mime: "video/mp4", hasThumb: false }))).toBe(true);
    expect(needsThumb(entry({ mime: "image/jpeg", hasThumb: true }))).toBe(false);
    expect(needsThumb(entry({ mime: "image/jpeg", trashed: true }))).toBe(false);
    expect(needsThumb(entry({ mime: "application/pdf" }))).toBe(false);
  });

  it("staleText names the files whose text an older text step wrote: a PDF with text, a stored mail", () => {
    const pdf = entry({ name: "bill.pdf", mime: "application/pdf", hasText: true, category: "Documents" });
    expect(staleText(pdf)).toBe(true);
    expect(staleText({ ...pdf, textEdition: 2 })).toBe(false);
    // A scan with no text is the text pass's, not this one's.
    expect(staleText({ ...pdf, hasText: false })).toBe(false);
    expect(staleText({ ...pdf, trashed: true })).toBe(false);
    expect(staleText({ ...pdf, inlineText: true, text: "words" })).toBe(false);
    // A file shared for viewing is its owner's to write.
    expect(staleText({ ...pdf, shared: true, role: "viewer" })).toBe(false);
    expect(staleText(entry({ name: "Booking.email", mime: "application/vnd.engram.email+json", hasText: true }))).toBe(true);
    expect(staleText(entry({ name: "photo.jpg", mime: "image/jpeg", hasText: true }))).toBe(false);
    expect(staleText(entry({ name: "notes.txt", mime: "text/plain", hasText: true }))).toBe(false);
  });

  it("the pass owes a stale file its new text only when it was stored in the last ninety days", () => {
    const day = 86_400_000;
    const pdf = entry({ name: "bill.pdf", mime: "application/pdf", hasText: true, category: "Documents" });
    const recent = { ...pdf, createdAt: Date.now() - 10 * day };
    expect(needsProcessing(recent)).toBe(true);
    // Its original is fetched, so a phone's size limit applies to it.
    expect(wantsOriginal(recent)).toBe(true);
    expect(needsProcessing({ ...pdf, createdAt: Date.now() - 200 * day })).toBe(false);
    expect(needsProcessing({ ...recent, textEdition: 2 })).toBe(false);
  });

  it("metadataOf keeps the stamp of the text step", () => {
    expect(metadataOf(entry({ hasText: true, textEdition: 2 })).textEdition).toBe(2);
    expect("textEdition" in metadataOf(entry({ hasText: true }))).toBe(false);
  });

  it("needsText wants exactly the unread images and scannable PDFs", () => {
    expect(needsText(entry({ mime: "image/jpeg", hasText: false }))).toBe(true);
    expect(needsText(entry({ name: "scan.pdf", mime: "application/pdf", hasText: false }))).toBe(
      true,
    );
    expect(needsText(entry({ mime: "image/jpeg", hasText: true }))).toBe(false);
    // Read once with nothing found is DONE, not forever-pending: without
    // this, every ordinary photo counts as unfinished work for all time.
    expect(needsText(entry({ mime: "image/jpeg", noText: true }))).toBe(false);
    expect(needsText(entry({ mime: "image/jpeg", trashed: true }))).toBe(false);
    expect(needsText(entry({ name: "notes.txt", mime: "text/plain" }))).toBe(false);
  });

  it("a reading that finds nothing is recorded, so the file leaves the queue", async () => {
    await ready();
    const masterKey = generateKey();
    const file = entry({ id: "r1", name: "sunset.jpg", mime: "image/jpeg", key: generateKey() });
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey,
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
      files: new Map([[file.id, file]]),
    });
    (api as unknown as Record<string, unknown>).patchFile = async (
      id: string,
      patch: { encryptedMeta: FileDto["encryptedMeta"] },
    ): Promise<FileDto> => ({
      id,
      folderId: null,
      encryptedKey: secretBoxSeal(file.key, masterKey),
      encryptedMeta: patch.encryptedMeta,
      size: 16,
      thumbSize: 0,
      indexSize: 0,
      uploaded: true,
      trashed: false,
      deleted: false,
      updateSeq: 2,
      createdAt: 1,
      updatedAt: 2,
    });
    expect(await useStore.getState().recognizeFile("r1")).toBe(false);
    const after = useStore.getState().files.get("r1")!;
    expect(after.noText).toBe(true);
    expect(needsText(after)).toBe(false);
  });

  it("pendingDerivatives counts what each sweep still has to do", () => {
    const files = new Map<string, FileEntry>(
      (
        [
          entry({ id: "a", mime: "image/jpeg", hasThumb: false, hasText: false, hasClip: false }),
          entry({ id: "b", mime: "image/jpeg", hasThumb: true, hasText: true, hasClip: true }),
          entry({ id: "c", name: "scan.pdf", mime: "application/pdf", hasText: false }),
          entry({ id: "d", name: "clip.mp4", mime: "video/mp4", hasThumb: false, hasClip: false }),
          entry({ id: "e", mime: "image/png", trashed: true }),
        ] as FileEntry[]
      ).map((f) => [f.id, f]),
    );
    // "a" needs all three; "c" needs text; "d" needs a thumb but cannot
    // embed until its poster frame exists; "b" is done; "e" is trash.
    expect(pendingDerivatives(files, 1)).toMatchObject({ thumbs: 2, text: 2, meaning: 1 });
    // A model bump re-opens the already-embedded file.
    expect(pendingDerivatives(files, 2)).toMatchObject({ thumbs: 2, text: 2, meaning: 2 });
    // None of these were ever categorized; every live one owes that too.
    expect(pendingDerivatives(files, 1).tags).toBe(4);
  });

  it("counts readings that failed for good, for the Retry in Profile", () => {
    const reading = (outcome: "failed" | "found") => ({
      reader: "apple",
      rank: 2,
      version: 1,
      tasks: ["summary"] as ("summary" | "facts")[],
      outcome,
      tries: outcome === "failed" ? 3 : 1,
      at: 1,
    });
    const files = new Map<string, FileEntry>(
      [
        entry({ id: "a", reading: reading("failed") }),
        entry({ id: "b", reading: reading("found") }),
        entry({ id: "c", reading: reading("failed"), trashed: true }),
        // An older build's write dropped the stamp; the legacy pair still says it failed.
        entry({ id: "d", assistVersion: 1, noSummary: "failed" }),
      ].map((f) => [f.id, f]),
    );
    expect(pendingDerivatives(files, 1).failedReadings).toBe(2);
  });

  /**
   * The automatic sweeps skip kinds whose preference is off, so a count
   * that includes them describes work nothing will ever take up. With
   * reading and meaning off by default, every deferred backup photo read
   * as a permanently pending queue the size of the library.
   */
  it("pendingDerivatives excludes kinds whose sweep is turned off", () => {
    const files = new Map<string, FileEntry>(
      (
        [
          entry({ id: "a", mime: "image/jpeg", hasThumb: false, hasText: false, hasClip: false }),
          entry({ id: "c", name: "scan.pdf", mime: "application/pdf", hasText: false }),
        ] as FileEntry[]
      ).map((f) => [f.id, f]),
    );
    expect(pendingDerivatives(files, 1, { ocr: false, semantic: true })).toMatchObject({
      thumbs: 1,
      text: 0,
      meaning: 1,
    });
    expect(pendingDerivatives(files, 1, { ocr: true, semantic: false })).toMatchObject({
      thumbs: 1,
      text: 2,
      meaning: 0,
    });
  });

  it("clipComparable admits only vectors from the current model", () => {
    const clip = new Float32Array(4);
    expect(clipComparable(entry({ hasClip: true, clip }), 1)).toBe(true);
    expect(clipComparable(entry({ hasClip: true, clip, clipVersion: 1 }), 2)).toBe(false);
    expect(clipComparable(entry({ hasClip: true, clip, clipVersion: 2 }), 2)).toBe(true);
    expect(clipComparable(entry({ hasClip: true }), 1)).toBe(false);
  });

  it("embedFile stamps the model version into metadata", async () => {
    await ready();
    const masterKey = generateKey();
    const file = entry({ id: "v1", mime: "image/jpeg", hasClip: false, key: generateKey() });
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey,
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
      files: new Map([[file.id, file]]),
    });
    (api as unknown as Record<string, unknown>).patchFile = async (
      id: string,
      patch: { encryptedMeta: FileDto["encryptedMeta"] },
    ): Promise<FileDto> => ({
      id,
      folderId: null,
      encryptedKey: secretBoxSeal(file.key, masterKey),
      encryptedMeta: patch.encryptedMeta,
      size: 16,
      thumbSize: 0,
      indexSize: 9,
      uploaded: true,
      trashed: false,
      deleted: false,
      updateSeq: 2,
      createdAt: 1,
      updatedAt: 2,
    });
    expect(await useStore.getState().embedFile("v1")).toBe(true);
    const after = useStore.getState().files.get("v1")!;
    expect(after.hasClip).toBe(true);
    expect(after.clipVersion).toBe(1);
  });
});

/**
 * A backup pass wants the photo on the server, not fully understood: the
 * heavy scanners run later, from whichever signed-in device picks the file
 * up. If backup ever ran them inline again, every photo would pay seconds
 * of OCR and embedding before its first byte went out.
 */
describe("backupAsset", () => {
  beforeAll(async () => {
    await ready();
  });

  it("defers heavy analysis to the backfill sweeps", async () => {
    const folderKey = generateKey();
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey: generateKey(),
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
      folders: new Map([
        [
          "camera-roll",
          {
            id: "camera-roll",
            parentId: null,
            name: "Camera Roll",
            key: folderKey,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      ]),
    });
    gauge.analyzeOpts.length = 0;
    const photo = new File([new Uint8Array(64)], "roll.jpg", { type: "image/jpeg" });
    await useStore.getState().backupAsset(photo, "asset-1");
    expect(gauge.analyzeOpts).toEqual([{ defer: true }]);
  });
});

/**
 * Mail files itself under Mail/<account>/Attachments/<year>, and category
 * filing wants one root folder: both ask one helper, so two imports in
 * flight never create the same folder twice.
 */
describe("ensureFolderPath", () => {
  beforeAll(async () => {
    await ready();
  });

  const folder = (id: string, name: string, parentId: string | null) => ({
    id,
    parentId,
    name,
    key: generateKey(),
    createdAt: 1,
    updatedAt: 1,
  });

  const rigFolders = (existing: ReturnType<typeof folder>[]) => {
    const created: Array<{ parentId: string | null }> = [];
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey: generateKey(),
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      folders: new Map(existing.map((f) => [f.id, f])),
    });
    (api as unknown as Record<string, unknown>).createFolder = async (
      parentId: string | null,
      encryptedKey: FolderDto["encryptedKey"],
      encryptedMeta: FolderDto["encryptedMeta"],
    ): Promise<FolderDto> => {
      created.push({ parentId });
      const id = `new-${created.length}`;
      // A round trip, so concurrent callers really overlap.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        id,
        parentId,
        encryptedKey,
        encryptedMeta,
        deleted: false,
        updateSeq: 1,
        createdAt: 1,
        updatedAt: 1,
      };
    };
    return created;
  };

  it("ensureFolderPath reuses existing folders by name", async () => {
    const created = rigFolders([
      folder("mail", "Mail", null),
      folder("acct", "me@example.com", "mail"),
    ]);
    const id = await useStore.getState().ensureFolderPath(["Mail", "me@example.com"]);
    expect(id).toBe("acct");
    expect(created).toEqual([]);
  });

  it("ensureFolderPath creates only the missing tail", async () => {
    const created = rigFolders([folder("mail", "Mail", null)]);
    const id = await useStore.getState().ensureFolderPath(["Mail", "me@example.com", "Attachments"]);
    expect(created).toEqual([{ parentId: "mail" }, { parentId: "new-1" }]);
    expect(id).toBe("new-2");
    const folders = useStore.getState().folders;
    expect(folders.get("new-1")!.name).toBe("me@example.com");
    expect(folders.get("new-2")).toMatchObject({ name: "Attachments", parentId: "new-1" });
  });

  it("concurrent ensureFolderPath calls create each folder once", async () => {
    const created = rigFolders([]);
    const [a, b, c] = await Promise.all([
      useStore.getState().ensureFolderPath(["Mail", "me@example.com", "2026"]),
      useStore.getState().ensureFolderPath(["Mail", "me@example.com", "2026"]),
      useStore.getState().ensureFolderPath(["Mail", "me@example.com", "2025"]),
    ]);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
    // Mail, the account, 2026, 2025: four folders, never a second Mail.
    expect(created).toHaveLength(4);
    const names = [...useStore.getState().folders.values()].map((f) => f.name).sort();
    expect(names).toEqual(["2025", "2026", "Mail", "me@example.com"]);
  });
});

/**
 * The importer is a store job: it files records and attachments through the
 * same upload path as any file, links them both ways, and narrates through
 * the bell rather than adding an upload row per email.
 */
describe("importMail", () => {
  beforeAll(async () => {
    await ready();
  });

  const rigImport = () => {
    const masterKey = generateKey();
    useStore.setState({
      session: { email: "t@example.com", token: "t", masterKey, privateKey: new Uint8Array(32), publicKey: "" },
      refreshUsage: async () => {},
      folders: new Map(),
      files: new Map(),
      uploads: [],
    });
    let folderCount = 0;
    (api as unknown as Record<string, unknown>).createFolder = async (
      parentId: string | null,
      encryptedKey: FolderDto["encryptedKey"],
      encryptedMeta: FolderDto["encryptedMeta"],
    ): Promise<FolderDto> => ({
      id: `dir-${++folderCount}`,
      parentId,
      encryptedKey,
      encryptedMeta,
      deleted: false,
      updateSeq: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    (api as unknown as Record<string, unknown>).patchFile = async (
      id: string,
      patch: { encryptedMeta: FileDto["encryptedMeta"] },
    ): Promise<FileDto> => {
      const file = useStore.getState().files.get(id)!;
      return {
        id,
        folderId: file.folderId,
        encryptedKey: secretBoxSeal(file.key, masterKey),
        encryptedMeta: patch.encryptedMeta,
        size: file.size,
        thumbSize: 0,
        indexSize: 0,
        uploaded: true,
        trashed: false,
        deleted: false,
        updateSeq: 2,
        createdAt: 1,
        updatedAt: 2,
      };
    };
  };

  const ticketEml = () => {
    const eml = [
      "From: Example Air <bookings@example.com>",
      "Subject: Your ticket",
      "Date: Mon, 15 Jun 2026 12:00:00 +0000",
      "Message-ID: <ticket-1@example.com>",
      'Content-Type: multipart/mixed; boundary="m"',
      "",
      "--m",
      "Content-Type: text/plain",
      "",
      "Attached.",
      "--m",
      'Content-Type: application/pdf; name="ticket.pdf"',
      'Content-Disposition: attachment; filename="ticket.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0xLjQK",
      "--m--",
      "",
    ].join("\r\n");
    return new File([eml], "ticket.eml", { type: "message/rfc822" });
  };

  it("stores an email and its attachment through the upload path, linked both ways", async () => {
    rigImport();
    const report = await useStore.getState().importMail([ticketEml()]);

    expect(report).toEqual({ imported: 1, alreadyPresent: 0, skipped: [], attachments: 1, dates: 0 });
    const files = useStore.getState().files;
    const record = files.get("up-Your ticket.email")!;
    const ticket = files.get("up-ticket.pdf")!;
    expect(record.mail).toMatchObject({ messageId: "<ticket-1@example.com>", attachmentIds: [ticket.id] });
    expect(ticket.mailParent).toBe(record.id);
    const folders = useStore.getState().folders;
    expect(folders.get(record.folderId!)!.name).toBe("Imported");
    expect(folders.get(ticket.folderId!)!.name).toBe("2026");
    // One bell job, no upload rows.
    expect(useStore.getState().uploads).toEqual([]);
    expect(useStore.getState().activity.log[0]!.title).toBe("Imported 1 email and 1 attachment");
  });

  it("saveNewFile stores one file with its metadata and answers its id", async () => {
    rigImport();
    const pdf = Object.assign(new File([new Uint8Array(12)], "Your ticket.pdf", { type: "application/pdf" }), {
      meta: { mailParent: "email-9" },
    });
    const id = await useStore.getState().saveNewFile(pdf, "dir-x");
    const stored = useStore.getState().files.get(id)!;
    expect(stored).toMatchObject({ name: "Your ticket.pdf", folderId: "dir-x", mailParent: "email-9" });
    expect(useStore.getState().uploads).toEqual([]);
  });

  it("a second import started meanwhile waits and stores nothing twice", async () => {
    rigImport();
    const [first, second] = await Promise.all([
      useStore.getState().importMail([ticketEml()]),
      useStore.getState().importMail([ticketEml()]),
    ]);
    expect(first.imported).toBe(1);
    expect(second).toMatchObject({ imported: 0, alreadyPresent: 1 });
  });
});

/**
 * Two readers that disagree are asked about once: the owner's answer must
 * settle both readings in the same write, or the loser would be offered
 * again on its own.
 */
describe("answering a disagreement", () => {
  beforeAll(async () => {
    await ready();
  });

  const rig = () => {
    const masterKey = generateKey();
    const key = generateKey();
    const amount = (value: string, source: "label" | "model", confidence: number, other: string) => ({
      id: `amount:${value}`,
      kind: "amount" as const,
      document: "invoice" as const,
      value,
      unit: "USD",
      label: "Amount due",
      source,
      confidence,
      disputed: `amount:${other}`,
    });
    const bill = entry({
      id: "bill",
      key,
      facts: [amount("56.00", "label", 0.7, "65.00"), amount("65.00", "model", 0.45, "56.00")],
    });
    useStore.setState({
      session: { email: "t@example.com", token: "t", masterKey, privateKey: new Uint8Array(32), publicKey: "" },
      files: new Map([["bill", bill]]),
    });
    let writes = 0;
    (api as unknown as Record<string, unknown>).patchFile = async (
      id: string,
      patch: { encryptedMeta: FileDto["encryptedMeta"] },
    ): Promise<FileDto> => {
      writes++;
      return {
        id,
        folderId: null,
        encryptedKey: secretBoxSeal(key, masterKey),
        encryptedMeta: patch.encryptedMeta,
        size: 1024,
        thumbSize: 0,
        indexSize: 0,
        uploaded: true,
        trashed: false,
        deleted: false,
        updateSeq: 2,
        createdAt: 1,
        updatedAt: 2,
      };
    };
    return { writes: () => writes };
  };

  const settled = () => {
    const facts = useStore.getState().files.get("bill")!.facts;
    return {
      kept: facts.find((f) => f.value === "65.00")!,
      other: facts.find((f) => f.value === "56.00")!,
    };
  };

  it("confirming one reading dismisses the other in the same write", async () => {
    const { writes } = rig();
    await useStore.getState().confirmFact("bill", "amount:65.00");
    const { kept, other } = settled();
    expect(kept).toMatchObject({ confirmed: true });
    expect(other).toMatchObject({ dismissed: true });
    expect(kept.disputed).toBeUndefined();
    expect(other.disputed).toBeUndefined();
    expect(writes()).toBe(1);
  });

  it("a batch answer settles a disagreement the same way", async () => {
    rig();
    await useStore.getState().resolveFacts("bill", { confirm: ["amount:65.00"] });
    const { kept, other } = settled();
    expect(kept.confirmed).toBe(true);
    expect(other.dismissed).toBe(true);
  });
});

describe("decryptSharedFile", () => {
  beforeAll(async () => {
    await ready();
  });

  it("opens the sealed key with the account key pair and marks the entry shared", async () => {
    const { generateKeyPair, sealToPublicKey, encryptFileMetadata: encMeta } = await import(
      "@engramer/crypto"
    );
    const { decryptSharedFile } = await import("./store");
    const pair = generateKeyPair();
    const session = {
      email: "r@example.com",
      token: "t",
      masterKey: generateKey(),
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
    };
    const fileKey = generateKey();
    const dto = {
      id: "sf1",
      folderId: null as null,
      encryptedMeta: encMeta(
        { name: "team.docx", mime: "application/pdf", size: 9, mtime: 5 },
        fileKey,
      ),
      size: 9,
      thumbSize: 0,
      indexSize: 0,
      uploaded: true,
      updateSeq: 3,
      createdAt: 1,
      updatedAt: 2,
      ownerEmail: "owner@example.com",
      role: "editor" as const,
      sealedKey: sealToPublicKey(fileKey, pair.publicKey),
      keyEpoch: 0,
      revoked: false,
    };
    const entry = decryptSharedFile(dto, session);
    expect(entry.name).toBe("team.docx");
    expect(entry.shared).toBe(true);
    expect(entry.role).toBe("editor");
    expect(entry.ownerEmail).toBe("owner@example.com");
    expect(entry.folderId).toBeNull();
    expect(entry.key).toEqual(fileKey);
  });

  it("keeps metadataOf byte-preserving for a shared entry", async () => {
    const meta = metadataOf(
      entry({ shared: true, role: "viewer", ownerEmail: "o@example.com" } as Partial<FileEntry>),
    );
    expect(meta.name).toBe("passport.pdf");
    // Share bookkeeping lives in the membership row, never inside the
    // encrypted metadata, which stays exactly the owner's document.
    expect(meta).not.toHaveProperty("role");
    expect(meta).not.toHaveProperty("ownerEmail");
  });
});

/**
 * A collaborator's save uploads bytes, then applies the server's reply.
 * That reply carries the OWNER's wrapped key, which the collaborator's
 * master key cannot open — so applying it must keep using the key the
 * share delivered. Caught live: the bytes landed and the editor still
 * reported "wrong secret key for the given ciphertext".
 */
describe("entryFromUpdate", () => {
  beforeAll(async () => {
    await ready();
  });

  it("keeps a shared entry's own key and share facts across an update", async () => {
    const { entryFromUpdate } = await import("./store");
    const { encryptFileMetadata: encMeta, secretBoxSeal: seal } = await import("@engramer/crypto");
    const ownerMaster = generateKey();
    const otherMaster = generateKey();
    const fileKey = generateKey();
    const prior = entry({
      id: "shared-1",
      key: fileKey,
      shared: true,
      role: "editor",
      ownerEmail: "owner@example.com",
      folderId: null,
    });
    const dto = {
      id: "shared-1",
      folderId: "owners-folder",
      // The owner's wrapping: opaque to this account.
      encryptedKey: seal(fileKey, ownerMaster),
      encryptedMeta: encMeta(
        { name: "coedit.docx", mime: "application/octet-stream", size: 42, mtime: 9 },
        fileKey,
      ),
      size: 42,
      thumbSize: 0,
      indexSize: 0,
      uploaded: true,
      trashed: false,
      deleted: false,
      updateSeq: 5,
      createdAt: 1,
      updatedAt: 9,
    };
    const updated = entryFromUpdate(prior, dto, otherMaster);
    expect(updated.name).toBe("coedit.docx");
    expect(updated.size).toBe(42);
    expect(updated.key).toEqual(fileKey);
    expect(updated.shared).toBe(true);
    expect(updated.role).toBe("editor");
    expect(updated.ownerEmail).toBe("owner@example.com");
    // The owner's tree is not this account's business.
    expect(updated.folderId).toBeNull();
  });

  it("entryFromUpdate keeps mail fields on a shared file", async () => {
    const { entryFromUpdate } = await import("./store");
    const { encryptFileMetadata: encMeta, secretBoxSeal: seal } = await import("@engramer/crypto");
    const fileKey = generateKey();
    const mail = {
      messageId: "<bill-3@example.com>",
      from: "Example Power",
      fromAddress: "billing@example.com",
      to: ["owner@example.com"],
      date: 1_760_000_000_000,
      subject: "Your bill",
      attachmentIds: ["att-9"],
    };
    const prior = entry({ id: "shared-2", key: fileKey, shared: true, role: "viewer" });
    const dto = {
      id: "shared-2",
      folderId: "owners-folder",
      encryptedKey: seal(fileKey, generateKey()),
      encryptedMeta: encMeta(
        {
          name: "Your bill.email",
          mime: "application/vnd.engram.email+json",
          size: 12,
          mtime: 9,
          mail,
          mailParent: "email-1",
        },
        fileKey,
      ),
      size: 12,
      thumbSize: 0,
      indexSize: 0,
      uploaded: true,
      trashed: false,
      deleted: false,
      updateSeq: 6,
      createdAt: 1,
      updatedAt: 9,
    };
    const updated = entryFromUpdate(prior, dto, generateKey());
    expect(updated.mail).toEqual(mail);
    expect(updated.mailParent).toBe("email-1");
  });

  it("still unwraps an owned file with the master key", async () => {
    const { entryFromUpdate } = await import("./store");
    const { encryptFileMetadata: encMeta, secretBoxSeal: seal } = await import("@engramer/crypto");
    const master = generateKey();
    const fileKey = generateKey();
    const dto = {
      id: "own-1",
      folderId: "f1",
      encryptedKey: seal(fileKey, master),
      encryptedMeta: encMeta(
        { name: "mine.docx", mime: "application/octet-stream", size: 7, mtime: 3 },
        fileKey,
      ),
      size: 7,
      thumbSize: 0,
      indexSize: 0,
      uploaded: true,
      trashed: false,
      deleted: false,
      updateSeq: 2,
      createdAt: 1,
      updatedAt: 3,
    };
    const updated = entryFromUpdate(undefined, dto, master);
    expect(updated.name).toBe("mine.docx");
    expect(updated.folderId).toBe("f1");
    expect(updated.shared).toBeUndefined();
  });
});

describe("albums in the store", () => {
  beforeAll(async () => {
    await ready();
  });

  /**
   * Seeds the store with real-crypto files and stubs api.patchFile to echo
   * the encrypted metadata straight back, so every assertion below reads
   * what would actually have been stored, after the full seal/open cycle.
   * The stub also measures overlap: with the batch route absent (the
   * suite's default) writes fall back to the single route a few at a
   * time. Overlap is safe because every file's metadata is sealed once,
   * before any write, so no two writes ever target the same file.
   */
  const setup = (tagsById: Record<string, string[]>) => {
    const masterKey = generateKey();
    const keys = new Map<string, Uint8Array>();
    const files = new Map<string, FileEntry>();
    for (const [id, tags] of Object.entries(tagsById)) {
      const key = generateKey();
      keys.set(id, key);
      files.set(id, entry({ id, tags, key, mtime: 5 }));
    }
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey,
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      files,
    });
    const gauge = { order: [] as string[], running: 0, peak: 0 };
    let seq = 100;
    const spy = vi.spyOn(api, "patchFile").mockImplementation(async (id, patch) => {
      gauge.order.push(id);
      gauge.running++;
      gauge.peak = Math.max(gauge.peak, gauge.running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      gauge.running--;
      return {
        id,
        folderId: null,
        encryptedKey: secretBoxSeal(keys.get(id)!, masterKey),
        encryptedMeta: patch.encryptedMeta!,
        size: 1,
        thumbSize: 0,
        indexSize: 0,
        uploaded: true,
        trashed: false,
        deleted: false,
        updateSeq: seq++,
        createdAt: 1,
        updatedAt: 2,
      } satisfies FileDto;
    });
    return { gauge, spy, tagsOf: (id: string) => useStore.getState().files.get(id)!.tags };
  };

  it("addToAlbum tags every member once and skips existing members", async () => {
    const { gauge, spy, tagsOf } = setup({
      a: ["sunny"],
      b: ["album:beach"],
      c: [],
    });
    await useStore.getState().addToAlbum(["a", "b", "c"], "album:beach");
    expect(tagsOf("a")).toEqual(["sunny", "album:beach"]);
    expect(tagsOf("c")).toEqual(["album:beach"]);
    expect([...gauge.order].sort()).toEqual(["a", "c"]);
    expect(gauge.peak).toBeLessThanOrEqual(4);
    spy.mockRestore();
  });

  it("setTags refuses hand-typed reserved tags but keeps existing membership", async () => {
    const { spy, tagsOf } = setup({ a: ["album:beach", "sunny"] });
    await useStore.getState().setTags("a", ["sunny", "warm", "album:forged", "trip:fake-2026-01"]);
    expect(tagsOf("a")).toEqual(["sunny", "warm", "album:beach"]);
    spy.mockRestore();
  });

  it("renameAlbum retags every member and returns the new tag", async () => {
    const { gauge, spy, tagsOf } = setup({
      a: ["album:beach", "sunny"],
      b: ["album:beach"],
      c: ["album:city"],
    });
    const next = await useStore.getState().renameAlbum("album:beach", "Beach Trip");
    expect(next).toBe("album:beach-trip");
    expect(tagsOf("a")).toEqual(["album:beach-trip", "sunny"]);
    expect(tagsOf("b")).toEqual(["album:beach-trip"]);
    expect(tagsOf("c")).toEqual(["album:city"]);
    expect(gauge.peak).toBeLessThanOrEqual(4);
    spy.mockRestore();
  });

  it("deleteAlbum strips the tag and keeps the files", async () => {
    const { spy, tagsOf } = setup({ a: ["album:beach", "sunny"], b: ["album:beach"] });
    await useStore.getState().deleteAlbum("album:beach");
    expect(tagsOf("a")).toEqual(["sunny"]);
    expect(tagsOf("b")).toEqual([]);
    expect(useStore.getState().files.size).toBe(2);
    spy.mockRestore();
  });

  it("confirmed trips dedupe their tag on a second confirmation", async () => {
    const { spy, tagsOf } = setup({ a: ["trip:rome-2026-03"] });
    await useStore.getState().addToAlbum(["a"], "album:rome");
    await useStore.getState().addToAlbum(["a"], "album:rome");
    expect(tagsOf("a")).toEqual(["trip:rome-2026-03", "album:rome"]);
    spy.mockRestore();
  });
});

describe("moveFiles", () => {
  beforeAll(async () => {
    await ready();
  });

  it("moves every file a few at a time and reports exactly what failed", async () => {
    const masterKey = generateKey();
    const key = generateKey();
    const entries = ["a", "b", "c", "d", "e", "f"].map((id) =>
      entry({ id, key, name: `${id}.jpg`, mime: "image/jpeg" }),
    );
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey,
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
      files: new Map(entries.map((e) => [e.id, e])),
    });
    let inFlight = 0;
    let peak = 0;
    (api as unknown as Record<string, unknown>).patchFile = async (
      id: string,
      patch: { folderId?: string | null },
    ): Promise<FileDto> => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      if (id === "d") {
        throw new Error("boom");
      }
      return {
        id,
        folderId: patch.folderId ?? null,
        encryptedKey: secretBoxSeal(key, masterKey),
        encryptedMeta: encryptFileMetadata(metadataOf(entries.find((e) => e.id === id)!), key),
        size: 1024,
        thumbSize: 0,
        indexSize: 0,
        uploaded: true,
        trashed: false,
        deleted: false,
        updateSeq: 3,
        createdAt: 1,
        updatedAt: 3,
      };
    };

    const result = await useStore.getState().moveFiles(
      entries.map((e) => e.id),
      "folder-1",
    );

    expect([...result.done].sort()).toEqual(["a", "b", "c", "e", "f"]);
    expect(result.failed).toEqual([{ id: "d", error: "boom" }]);
    // Bounded: more than one in flight, never more than the lane count.
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    const files = useStore.getState().files;
    expect(files.get("a")!.folderId).toBe("folder-1");
    expect(files.get("d")!.folderId).toBeNull();
  });
});

describe("moveFiles against a server with the batch route", () => {
  beforeAll(async () => {
    await ready();
  });

  it("sends one request per chunk, applies every row in one commit, and reports refusals", async () => {
    const masterKey = generateKey();
    const key = generateKey();
    const entries = ["a", "b", "c"].map((id) => entry({ id, key, name: `${id}.jpg`, mime: "image/jpeg" }));
    useStore.setState({
      session: {
        email: "batch@example.com",
        token: "t",
        masterKey,
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
      files: new Map(entries.map((e) => [e.id, e])),
    });
    const dto = (id: string, folderId: string | null): FileDto => ({
      id,
      folderId,
      encryptedKey: secretBoxSeal(key, masterKey),
      encryptedMeta: encryptFileMetadata(metadataOf(entries.find((e) => e.id === id)!), key),
      size: 1024,
      thumbSize: 0,
      indexSize: 0,
      uploaded: true,
      trashed: false,
      deleted: false,
      updateSeq: 9,
      createdAt: 1,
      updatedAt: 9,
    });
    const requests: unknown[] = [];
    let singleCalls = 0;
    const spy = vi.spyOn(api, "patchFile").mockImplementation(async () => {
      singleCalls++;
      throw new Error("the single route must not be used when the batch route exists");
    });
    rig.batch = async (body) => {
      requests.push(body);
      return {
        results: [
          { id: "a", ok: true },
          { id: "b", ok: false, status: 403, error: "only the owner can move this file" },
          { id: "c", ok: true },
        ],
        files: [dto("a", "dest"), dto("c", "dest")],
      };
    };
    let commits = 0;
    const unsubscribe = useStore.subscribe((state, prior) => {
      if (state.files !== prior.files) {
        commits++;
      }
    });
    try {
      const result = await useStore.getState().moveFiles(["a", "b", "c"], "dest");
      expect(requests).toEqual([
        {
          action: "patch",
          items: [
            { id: "a", folderId: "dest" },
            { id: "b", folderId: "dest" },
            { id: "c", folderId: "dest" },
          ],
        },
      ]);
      expect(result.done).toEqual(["a", "c"]);
      expect(result.failed).toEqual([{ id: "b", error: "only the owner can move this file" }]);
      expect(singleCalls).toBe(0);
      // Two rows, one map commit.
      expect(commits).toBe(1);
      const files = useStore.getState().files;
      expect(files.get("a")!.folderId).toBe("dest");
      expect(files.get("b")!.folderId).toBeNull();
      expect(files.get("c")!.folderId).toBe("dest");
    } finally {
      unsubscribe();
      spy.mockRestore();
      rig.batch = null;
    }
  });
});

describe("a file created with its first content", () => {
  beforeAll(async () => {
    await ready();
  });

  /**
   * The create answer says generation 0, the upload of the first bytes
   * makes it 1. The library row must say 1 at once: an editor that opened
   * the file before the next sync would otherwise read the correction as
   * somebody else's save and refuse to save over it.
   */
  it("carries the generation the backend committed", async () => {
    useStore.setState({
      session: {
        email: "t@example.com",
        token: "t",
        masterKey: generateKey(),
        privateKey: new Uint8Array(32),
        publicKey: "",
      },
      refreshUsage: async () => {},
    });
    rig.generation = 1;
    try {
      const document = await useStore.getState().createOfficeDocument("Plan", "docx", null);
      expect(useStore.getState().files.get(document)?.generation).toBe(1);
      const note = await useStore.getState().createNote("Ideas", null);
      expect(useStore.getState().files.get(note)?.generation).toBe(1);
    } finally {
      rig.generation = undefined;
    }
  });

  it("keeps the create answer's generation when the backend names none", async () => {
    const document = await useStore.getState().createOfficeDocument("Older", "docx", null);
    expect(useStore.getState().files.get(document)?.generation).toBe(0);
  });
});

/**
 * Warming the search index reads every file's encrypted index blob. Applying
 * each reading with its own store update copied the whole library once per
 * file, so the work grew with the square of the library: a fresh device with
 * 10,000 indexed files waited about 75 seconds instead of about 4. The
 * property pinned here is the bound on store updates, whatever the size.
 */
describe("search index warm-up", () => {
  beforeAll(async () => {
    await ready();
  });

  const library = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      entry({ id: `w${i}`, name: `note-${i}.txt`, mime: "text/plain", hasText: true, key: generateKey() }),
    );

  /** Serves index blobs through both routes and counts the requests each
   * one receives. `batchRoute: false` answers the batch route with the 404
   * an older server gives; `budget` answers only that many ids per batch,
   * as a server does once a batch reaches its byte budget. */
  const serve = (
    files: FileEntry[],
    opts: { unreadable?: string; batchRoute?: boolean; budget?: number } = {},
  ) => {
    const byId = new Map(files.map((f) => [f.id, f]));
    const blob = (id: string) => encryptBytes(encodeIndexPayload({ text: `words of ${id}` }), byId.get(id)!.key);
    const calls = { batch: 0, single: 0 };
    (api as unknown as Record<string, unknown>).downloadBlob = async (id: string) => {
      calls.single++;
      if (id === opts.unreadable) {
        throw new Error("index blob missing");
      }
      return blob(id);
    };
    (api as unknown as Record<string, unknown>).downloadIndexBatch = async (ids: string[]) => {
      calls.batch++;
      if (opts.batchRoute === false) {
        throw new ApiError(404, "not found");
      }
      return new Map(
        ids
          .slice(0, opts.budget ?? ids.length)
          .filter((id) => id !== opts.unreadable)
          .map((id) => [id, blob(id)]),
      );
    };
    return calls;
  };

  const seedLibrary = (files: FileEntry[]) =>
    useStore.setState({ files: new Map(files.map((f) => [f.id, f])), indexWarm: null, indexBatch: "unknown" });

  it("warms 1,000 files with at most 5 batch requests", async () => {
    const files = library(1_000);
    seedLibrary(files);
    const calls = serve(files);
    await useStore.getState().warmSearchIndex();
    expect(calls.batch).toBeLessThanOrEqual(5);
    expect(calls.single).toBe(0);
    expect([...useStore.getState().files.values()].every((f) => f.text === `words of ${f.id}`)).toBe(true);
  });

  it("falls back to per-file downloads when the server has no batch route", async () => {
    const files = library(10);
    seedLibrary(files);
    const calls = serve(files, { batchRoute: false });
    await useStore.getState().warmSearchIndex();
    expect([...useStore.getState().files.values()].every((f) => f.text === `words of ${f.id}`)).toBe(true);
    expect(useStore.getState().indexBatch).toBe("unsupported");
    // A second warm-up in the same session goes straight to per-file downloads.
    useStore.setState({ files: new Map(files.map((f) => [f.id, f])), indexWarm: null });
    const batchCallsBefore = calls.batch;
    await useStore.getState().warmSearchIndex();
    expect(calls.batch).toBe(batchCallsBefore);
    expect([...useStore.getState().files.values()].every((f) => f.text === `words of ${f.id}`)).toBe(true);
  });

  it("applies readings in batches, never one store update per file", async () => {
    const files = library(1_000);
    seedLibrary(files);
    serve(files);
    let updates = 0;
    const stop = useStore.subscribe(() => {
      updates++;
    });
    await useStore.getState().warmSearchIndex();
    stop();
    expect(updates).toBeLessThanOrEqual(Math.ceil(1_000 / 200) + 2);
    expect([...useStore.getState().files.values()].every((f) => f.text === `words of ${f.id}`)).toBe(true);
    expect(useStore.getState().indexWarm).toBeNull();
  });

  it("downloads the files a batch left out one by one", async () => {
    const files = library(10);
    seedLibrary(files);
    const calls = serve(files, { budget: 6 });
    await useStore.getState().warmSearchIndex();
    expect(calls.batch).toBe(1);
    expect(calls.single).toBe(4);
    expect([...useStore.getState().files.values()].every((f) => f.text === `words of ${f.id}`)).toBe(true);
  });

  it("leaves the rest searchable when one file's index cannot be read", async () => {
    const files = library(5);
    seedLibrary(files);
    serve(files, { unreadable: "w2" });
    await useStore.getState().warmSearchIndex();
    const after = useStore.getState().files;
    expect(after.get("w2")?.text).toBeUndefined();
    expect(["w0", "w1", "w3", "w4"].every((id) => after.get(id)?.text === `words of ${id}`)).toBe(true);
  });
});

describe("the bell's slot and the storage figures after mail", () => {
  beforeAll(async () => {
    await ready();
  });
  const session = () => ({
    email: "slot@example.com",
    token: "t",
    masterKey: generateKey(),
    privateKey: new Uint8Array(32),
    publicKey: "",
  });

  it("a counted line ends only its own kind's job: another job keeps the slot", () => {
    const reading = { kind: "processing" as const, title: "Reading dates", done: 1, total: 9, failed: 0, startedAt: 1 };
    useStore.setState({ session: session(), activity: { job: reading, log: [] } });
    useStore.getState().finishCountedActivity("fetching-mail", { done: 2, failed: 0 }, (counts) => `Fetched ${counts.done}`);
    expect(useStore.getState().activity.job).toEqual(reading);
    expect(useStore.getState().activity.log[0]?.title).toBe("Fetched 2");
    useStore.setState({ activity: { job: { ...reading, kind: "fetching-mail" }, log: [] } });
    useStore.getState().finishCountedActivity("fetching-mail", { done: 1, failed: 0 }, (counts) => `Fetched ${counts.done}`);
    expect(useStore.getState().activity.job).toBeNull();
  });

  it("an import of mail reads the storage figures again when it ends", async () => {
    const refreshUsage = vi.fn(async () => {});
    useStore.setState({ session: session(), refreshUsage, activity: { job: null, log: [] } });
    await useStore.getState().importMail([]);
    expect(refreshUsage).toHaveBeenCalled();
  });
});
