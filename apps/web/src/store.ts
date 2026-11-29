import { create } from "zustand";
import {
  chunkedEncrypt,
  contentDigest,
  decryptBytes,
  digestMatches,
  decryptFileMetadata,
  decryptFolderMetadata,
  encryptBytes,
  encryptFileMetadata,
  encryptFolderMetadata,
  encryptJson,
  generateKey,
  openSealed,
  publicKeyFingerprint,
  secretBoxOpen,
  secretBoxSeal,
  utf8Encode,
  type FileMetadata,
  type MailMeta,
  type SecretBox,
} from "@engramer/crypto";
import {
  abortPartUpload,
  ApiError,
  api,
  BATCH_MAX,
  uploadBlob,
  withRetry,
  type BatchRequest,
  type BatchResponse,
  type FileDto,
  type FolderDto,
  type SharedFileDto,
 type LocalCapability,
} from "./api";
import { albumTag, isReservedTag } from "./albums";
import { openSharedFileKey, sealFileKeyFor } from "./collab";
import { SaveConflictError, copyName } from "./conflict";
import { analysisLanes, uploadLanes, withAnalysisSlot } from "./analysisslot";
import { clearCache, loadCache, storeSyncRows } from "./cache";
import { clearDecisions, decide, decided } from "./decisions";
import { clearMail, MAIL_EVENT, mailEvents, type Mailbox } from "./mail/mailbox";
import { acquireLease, leaseDevice, releaseLease } from "./mail/lease";
import type { MailState } from "./mail/live";
import { accountSecrets } from "./mail/secret";
import { fetchedLine } from "./mail/states";
import { wireMail } from "./mail/wire";
import { forgetSettings, pullSettings } from "./settingsync";
import { deletionProof } from "./accountdeletion";
import { boundedRun, folderPlan, pathKey, type TreeFile } from "./uploader";
import {
  activateSession,
  clearSession,
  renewSessionIfDue,
  suspendSession,
  type Session,
} from "./session";
import { checkPin, KeyChangedError, pinKey, pinnedKey } from "./keypins";
import { autoReleaseMatches, forgetAutoRelease } from "./autorelease";
import { holdTransferLock, releaseTransferLock } from "./wakelock";
import { importMail as runMailImport, mailIngest, type ImportReport, type ImportTarget } from "./mail/importer";
import {
  analyzeFile,
  downloadAndDecrypt,
  downloadThumbnail,
  encryptAndUpload,
  makeThumbnail,
  uploadFirstContent,
  withDeadlineOrThrow,
  type UploadSource,
} from "./transfer";
import { materializeForAnalysis, NativePickedFile } from "./nativefile";
import { tidyBackupName } from "./backupnames";
import {
  nativeOfflineClear,
  nativeOfflineClearCache,
  nativeOfflineStatus,
  nativeOfflineUnpin,
  nativeStagedSource,
  pickedSweep,
  type NativeOfflineEntry,
  nativeLocalVaultDelete,
  nativeMailAvailable,
  nativeMailClose,
  nativeMailFetch,
  nativeMailListNew,
  nativeMailListOlder,
  nativeMailOpen,
  nativeMailSecretDelete,
  nativeMailSecretStore,
  nativeMailWatch,
  onMailChanged,
  onMailTick,
} from "./native";
import { invalidateStaleOffline, offlineStale, pinFileOffline } from "./offlinefiles";
import {
  clearResumeRecord,
  loadResumeRecords,
  makeJournal,
  resumeStateOf,
  type ResumeRecord,
} from "./resumeupload";
import { resumableUpload, type UploadJournal } from "./transfer";
import { openWithFreshEntry } from "./freshen";
import { ocrEnabled, renderPdfPage } from "./intel/ocr";
import { categorize } from "./intel/categorize";
import { SCENES_VERSION, readScenes } from "./intel/scenes";
import {
  describeProcessing,
  loadActivityLog,
  saveActivityLog,
  clearActivityLog,
  withCounted,
  withEntry,
  type ActivityCounts,
  type ActivityEntry,
  type ActivityJob,
  type ActivityKind,
  type ProcessingCounts,
} from "./activity";
import { extractText, isPdf, TEXT_EDITION } from "./intel/extract";
import { CLIP_MODEL_VERSION, embedImage, semanticEnabled } from "./intel/semantic";
import {
  asFacts,
  mergeFacts,
  ownerDecided,
  reconcileFacts,
  rereadFacts,
  settleDisputes,
  withoutStaleRuleWord,
  withoutUnreadLines,
  type Fact,
  type FactEvidence,
} from "./intel/facts";
import { factsEnabled, scanForFacts } from "./intel/scan";
import { assistantAvailableNow, assistantEnabled, lastAssistantState } from "./intel/assistant";
import { CATEGORIES } from "./intel/categorize";
import { FactsOwed, MIN_MAIL_TEXT, MIN_TEXT, cleanTags, outcomeFor, readingContext, summarize, type Summary } from "./intel/summarize";
import { isEmailRecord, parseEmailRecord } from "./mail/kind";
import { remainingModelReads, spendModelReads } from "./modelbudget";
import { acceptance, modelScores, trustedKind, trustedMailKind } from "./intel/confidence";
import {
  MAX_TRIES,
  MODEL_READER,
  READER_RANK,
  readingWindowMonths,
  modelStamp,
  needsReading,
  stampInto,
  stampOf,
  type ReadingStamp,
} from "./intel/reading";
import { isPlanDismissed, planTrips, type TripPlan } from "./intel/agenda";
import { assembleTripsEnabled } from "./intel/trips";
import { decodeIndexPayload, encodeIndexPayload } from "./indexblob";
import { mergeRestoredMeta } from "./versions";
import { blankDocument, DOCX_MIME, XLSX_MIME } from "./office/templates";

export interface FolderEntry {
  id: string;
  parentId: string | null;
  name: string;
  key: Uint8Array;
  createdAt: number;
  updatedAt: number;
}

export interface FileEntry {
  id: string;
  folderId: string | null;
  name: string;
  mime: string;
  size: number;
  mtime: number;
  width?: number;
  height?: number;
  blur?: string;
  /** In-memory search text (lazily fetched from the index blob). */
  text?: string;
  /** An encrypted search-text blob exists for this file. */
  hasText: boolean;
  /** A text reading ran and found nothing; the file is read, not pending. */
  noText?: boolean;
  /** In-memory semantic embedding (lazily fetched from the index blob). */
  clip?: Float32Array;
  /** All meaning vectors when a video sampled several frames. */
  clips?: Float32Array[];
  /** The index blob carries a semantic embedding for this file. */
  hasClip: boolean;
  /** Which embedding model made the vector; absent = the first model. */
  clipVersion?: number;
  /** Which scene vocabulary labeled the tags from the vector; absent = never. */
  scenesVersion?: number;
  /** Which text step wrote the search text; absent = the first. */
  textEdition?: number;
  /** One sentence the assistant read from the opening; absent = none. */
  summary?: string;
  /** Which assistant model last had its turn, whatever the outcome. */
  assistVersion?: number;
  /** Why there is no summary at that version. */
  noSummary?: string;
  /** The last model reading, synced; see intel/reading.ts. */
  reading?: ReadingStamp;
  /** Legacy row still carrying text inside its metadata. */
  inlineText: boolean;
  category?: string;
  tags: string[];
  /** Facts read out of the contents, summarized. Evidence is in the index blob. */
  facts: Fact[];
  favorite: boolean;
  /** Digest of the contents, recorded on the device that uploaded them. */
  digest?: string;
  /** The photo-library asset this file was backed up from, if any. */
  sourceId?: string;
  /** Set on an email record: its headers and the files that came with it. */
  mail?: MailMeta;
  /** Set on a file that came with an email: that email's record id. */
  mailParent?: string;
  /** Set once a read has found the contents disagreeing with that digest. */
  corrupt?: boolean;
  /** Set once a read in this session has matched it. Not remembered across
   * reloads: it describes a check that happened, not a property of the file. */
  verified?: boolean;
  key: Uint8Array;
  hasThumb: boolean;
  trashed: boolean;
  createdAt: number;
  updatedAt: number;
  /** Shared into this vault by another account. */
  shared?: boolean;
  /** This account's rights on a shared file. */
  role?: "viewer" | "editor";
  /** Who shared it; shown wherever the file appears. */
  ownerEmail?: string;
  /** The key generation this entry's key belongs to (rotation counter). */
  keyEpoch?: number;
  /** Which content generation is current; snapshot bookkeeping reads it. */
  generation?: number;
  /** Anyone else holds a key: the owner-side collaboration marker, since
   * shared only ever marks the recipient. Stale-entry healing reads it. */
  hasCollaborators?: boolean;
}

/** A claimed invitation whose key the owner has not released yet. */
export interface PendingClaim {
  token: string;
  fileId: string;
  fileName: string;
  claimantEmail: string;
  role: "viewer" | "editor";
}

export interface UploadItem {
  id: string;
  name: string;
  progress: number;
  status: "encrypting" | "uploading" | "finalizing" | "done" | "error";
  /** What the preparing phase is actually doing (analyzing, reading
   * scanned pages, indexing by meaning); shown in place of "encrypting". */
  detail?: string;
  error?: string;
  /** Where the upload lands, once known: the folder the user picked, or
   * the category folder a root upload is filed into. */
  folderId?: string | null;
}

export interface Usage {
  usedBytes: number;
  quotaBytes: number;
}

export interface RevealItem {
  fileId: string;
  name: string;
  category: string;
  folderId: string | null;
  folderName: string | null;
  tags: string[];
}

export interface Reveal {
  items: RevealItem[];
  at: number;
}

/** The background work in hand and what earlier work did. */
export interface ActivityState {
  job: ActivityJob | null;
  log: ActivityEntry[];
}

/** What one file still owes, or is forced to redo. */
export interface ProcessNeeds {
  thumb: boolean;
  text: boolean;
  /** The text an older text step wrote is read again with the current one. */
  reread: boolean;
  meaning: boolean;
  category: boolean;
  scenes: boolean;
  summary: boolean;
}

export interface ProcessOptions {
  signal?: AbortSignal;
  /** Redo these kinds whether or not the file already carries them. */
  force?: Partial<ProcessNeeds>;
}

/** What one pass over one file produced, in whole derivatives. */
export interface ProcessOutcome {
  previews: number;
  text: number;
  meaning: number;
  tagged: number;
  facts: number;
  summaries: number;
  /** A summary the model would not read now (the app was in the
   * background); the file stays owed. */
  summaryPaused: number;
}

/**
 * How an automatic sweep remembers its session: every id it attempts goes
 * into `skip`, and ids already there are not attempted again. Without this
 * a file the sweep cannot improve (no text found, undecodable bytes) would
 * be redone after every sync for as long as the tab lives. A hand-invoked
 * sweep passes nothing and keeps its retry-everything behavior.
 */
/**
 * What a sweep consults to know it should leave a file alone. A plain
 * Set satisfies it (one session's memory); the automatic passes hand in
 * one backed by this device's persisted record, so a file it has given
 * up on is skipped without the caller having to enumerate candidates.
 */
export interface SweepSkip {
  has(id: string): boolean;
  add(id: string): void;
}

export interface SweepOptions {
  skip?: SweepSkip;
  /** Consulted between files; true stops the sweep after the file in hand. */
  stop?: () => boolean;
  /**
   * Told how each file went. A background pass keeps this across app
   * opens, so a file this device cannot manage stops being retried, and
   * a run of failures can end a pass that is fighting a dead connection.
   */
  onOutcome?: (id: string, ok: boolean) => void;
}

/**
 * How long a background pass waits on one step before calling it failed.
 * A phone on a failing radio produces requests that never come back, and
 * a decode can hang on a codec quirk; either would otherwise wedge the
 * pass and have the next app open start it over.
 */
export const SWEEP_DOWNLOAD_MS = 45_000;
export const SWEEP_READ_MS = 60_000;

/** Aggregate progress for a large transfer; per-file rows would drown the UI. */
export interface BatchProgress {
  done: number;
  failed: number;
  total: number;
  current: string;
}

interface StoreState {
  session: Session | null;
  synced: boolean;
  /** The server sequence the last pull reached (the sync cursor). Zero
   * before any pull. Autosync compares it with the sequence a change
   * poke announced to know whether the pull actually saw the change. */
  syncSeq: number;
  /** True once a sync round-trip has landed this session. `synced` alone
   * can come from the on-device cache, which is a stale ledger for any
   * pass that decides what still needs uploading. */
  serverSynced: boolean;
  /** Set when the last sync attempt failed; the UI offers a retry. */
  syncError: string | null;
  folders: Map<string, FolderEntry>;
  files: Map<string, FileEntry>;
  usage: Usage | null;
  isAdmin: boolean;
  /** Present when the vault lives on this device: each feature pack's
   * state and the vault's size, as the on-device backend reports them. */
  local: LocalCapability | null;
  /** The account's name, as the user record carries it. */
  displayName: string | null;
  uploads: UploadItem[];
  /** Files being processed right now; their folders show as busy. */
  working: ReadonlySet<string>;
  /** Files whose last processing pass failed this session; their folders
   * show the failure until a later pass succeeds. */
  workFailed: ReadonlySet<string>;
  /** Interrupted uploads whose bytes still wait on disk, found at start;
   * the tray offers to continue or discard each. */
  pendingResumes: ResumeRecord[];
  /** Checks the resume records against what is actually on disk, frees
   * what cannot continue, and sweeps the staging directory around the
   * survivors. */
  scanResumableUploads: () => Promise<void>;
  /** Continues an interrupted upload from its last finished part; falls
   * back to one fresh upload of the same bytes if the server side died. */
  resumeUpload: (fileId: string) => Promise<void>;
  /** Drops an interrupted upload: record, server row, and staged file. */
  discardResume: (fileId: string) => Promise<void>;
  /** What the shell keeps on disk for offline access; empty in browsers. */
  offline: NativeOfflineEntry[];
  refreshOffline: () => Promise<void>;
  /** Downloads what is missing, verifies the whole file, and keeps it. */
  pinOffline: (fileId: string) => Promise<boolean>;
  /** Back to ordinary cache: still local, evictable when space is needed. */
  unpinOffline: (fileId: string) => Promise<void>;
  /** Drops every unpinned cached file; answers the bytes freed. */
  clearOfflineCache: () => Promise<number>;
  /** Cancels every transfer in flight; a fresh batch gets a fresh scope. */
  uploadAbort: AbortController | null;
  reveal: Reveal | null;
  /** The bell: one running job with its Stop, and the entries it left. */
  activity: ActivityState;
  /** Starts narrating a job; the previous one, if any, is replaced. */
  beginActivity: (job: Omit<ActivityJob, "startedAt">) => void;
  updateActivity: (patch: Partial<ActivityJob>) => void;
  /** Ends the job and records what it did; empty outcomes are entries too. */
  finishActivity: (kind: ActivityKind, title: string, detail?: string) => void;
  /** Ends the job with a counted line, which adds into the day's unread line of its kind. */
  finishCountedActivity: (kind: ActivityKind, counts: ActivityCounts, title: (counts: ActivityCounts) => string) => void;
  dismissActivity: (id: string) => void;
  clearActivity: () => void;
  markActivityRead: () => void;
  /** Brings this account's remembered entries into view after sign-in. */
  loadActivity: () => void;
  batch: BatchProgress | null;
  /** Stops whatever the batch pill is narrating; set by the pass that owns it. */
  batchStop: (() => void) | null;
  /** Why automatic backup is holding, shown beside the knob that caused it. */
  backupHold: "wifi" | "shell-videos" | null;
  /** The shell change-feed holder's reported state; "off" outside the
   * desktop shell. Written only from the holder's own transitions, so
   * what Profile shows is what the feed is doing. */
  liveFeed: "off" | "connecting" | "live" | "unavailable";
  /** Search-index warm-up progress; null when idle or complete. */
  indexWarm: { done: number; total: number } | null;
  /** Whether this session's server answers the batch index download; an
   * older self-hosted server does not, and warm-up then fetches per file. */
  indexBatch: "unknown" | "unsupported";

  startSession: (session: Session) => Promise<void>;
  /** Signs this device out. "expired" is the server's verdict rather
   * than the person's choice, and keeps the extension toggle so the
   * next sign-in reconnects the drive on its own. */
  logout: (reason?: "expired") => void;
  /** Asks for a fresh token once the current one has served a day, and
   * installs it everywhere; nothing happens when none is due. */
  renewToken: () => Promise<void>;
  /** Locks the vault but keeps device-unlock enrolled; Touch ID reopens it. */
  lockVault: () => void;
  /** Signs every other device out; this tab carries on with a fresh token. */
  signOutEverywhere: () => Promise<void>;
  /** Deletes the account for good after proving the password here (and
   * a second factor when one is on), then leaves this device signed out
   * with nothing of the account kept. */
  deleteAccount: (password: string, code?: string) => Promise<void>;
  /** Removes the vault kept on this device once the passphrase checks out. */
  localVaultDelete: (password: string) => Promise<void>;
  /** Installs a renewed token (after a password change) everywhere a
   * sign-in would, so this tab's reload record and unlock record follow. */
  adoptToken: (token: string) => void;
  refresh: () => Promise<void>;
  resyncLibrary: () => Promise<void>;
  refreshUsage: () => Promise<void>;
  createFolder: (name: string, parentId: string | null) => Promise<void>;
  /** Finds or creates a folder path from the root; returns the last folder's id. */
  ensureFolderPath: (path: string[]) => Promise<string>;
  /** Imports .eml and .mbox files as email records and attachment files. */
  importMail: (sources: UploadSource[]) => Promise<ImportReport>;
  /** What the fetch of the account's mailbox is doing on this device. */
  mailLive: MailState;
  /** Connects a mailbox: the password goes to the Keychain, the login is checked, the account keeps the password sealed, then the mailbox is kept and fetched. */
  connectMailbox: (
    draft: Mailbox,
    secret: string,
  ) => Promise<{ ok: true } | { ok: false; state: MailState; record?: boolean }>;
  /** The connected mailbox's password, typed on a device that does not keep it. */
  retypeMailPassword: (secret: string) => Promise<{ ok: true } | { ok: false; state: MailState; record?: boolean }>;
  /** Disconnects the mailbox. The mail already kept stays. */
  disconnectMailbox: () => Promise<void>;
  fetchMailNow: () => void;
  stopMailFetch: () => void;
  /** A year more of the mailbox's history. */
  fetchOlderMail: () => void;
  /** Tries the messages that were given up on again. */
  retrySkippedMail: () => void;
  /** Empties the list of messages that were given up on. */
  dismissSkippedMail: () => void;
  /** The owner's Retry: readings that failed three times start their count again. Answers how many. */
  retryFailedReadings: () => Promise<number>;
  /** Stores one new file in a folder, without an upload row; answers its id. */
  saveNewFile: (file: UploadSource, folderId: string | null) => Promise<string>;
  renameFolder: (id: string, name: string) => Promise<void>;
  deleteFolder: (id: string) => Promise<void>;
  uploadFiles: (files: UploadSource[], folderId: string | null) => Promise<void>;
  uploadTree: (items: TreeFile[], baseFolderId: string | null) => Promise<void>;
  saveFileContent: (id: string, text: string) => Promise<void>;
  saveFileBinary: (
    id: string,
    bytes: Uint8Array,
    searchText?: string,
    opts?: {
      collabSnapshot?: boolean;
      collabUpTo?: number;
      collabMode?: "content" | "checkpoint";
      collabConn?: string;
    },
  ) => Promise<void>;
  createNote: (name: string, folderId: string | null) => Promise<string>;
  createOfficeDocument: (
    name: string,
    kind: "docx" | "xlsx",
    folderId: string | null,
  ) => Promise<string>;
  /** A conflicting save kept as this account's own new file. */
  saveFileCopy: (
    sourceId: string,
    bytes: Uint8Array,
    searchText?: string,
    opts?: { name?: string },
  ) => Promise<string>;
  /** Owner only: re-encrypts everything under a fresh key and re-seals it
   * for every remaining member. Revocation's second half. */
  rotateFileKey: (id: string) => Promise<void>;
  renameFile: (id: string, name: string) => Promise<void>;
  setTags: (id: string, tags: string[]) => Promise<void>;
  /** Backs one exported original up into the Camera Roll folder, stamped
   * with its library id so a reinstall recognizes it. Returns the file id. */
  backupAsset: (file: UploadSource, sourceId: string) => Promise<string>;
  /** One-shot: renames backed-up files still carrying their export-path
   * name (asset id prefixed) back to their camera name. Returns how many. */
  tidyBackupNames: () => Promise<number>;
  /** Adds every file to the album, one metadata write at a time. */
  addToAlbum: (ids: string[], tag: string) => Promise<void>;
  removeFromAlbum: (ids: string[], tag: string) => Promise<void>;
  /** Retags every member; returns the tag the album now lives under. */
  renameAlbum: (oldTag: string, name: string) => Promise<string>;
  /** Removes the tag from every member; the files themselves stay. */
  deleteAlbum: (tag: string) => Promise<void>;
  /**
   * Pins a fact the owner accepted. Pass `value` when they corrected an
   * ambiguous reading; nothing acts on a fact until this has been called.
   */
  confirmFact: (id: string, factId: string, value?: string) => Promise<void>;
  /** Puts a fact away. It is not offered again by a later scan. */
  dismissFact: (id: string, factId: string) => Promise<void>;
  /** Answers several of one file's facts in a single metadata write. */
  resolveFacts: (
    id: string,
    decisions: { confirm?: string[]; dismiss?: string[] },
  ) => Promise<void>;
  /**
   * The owner's "Group as": the trip's tag lands on every member in one
   * batch, its exact events become the owner's word, and the trip is the
   * owner's from then on, so Not a trip leaves it alone.
   */
  confirmTrip: (plan: TripPlan) => Promise<void>;
  /**
   * Not a trip, the owner's own refusal from the trip's page: takes the
   * trip's tag off every member, including the files the owner added, and
   * records the refusal first so the trip never comes back. Answers how
   * many files changed.
   */
  undoTrip: (tag: string) => Promise<number>;
  /** Takes files out of a trip for good: the assembler never puts them back. */
  leaveTrip: (fileIds: string[], tag: string) => Promise<void>;
  /**
   * The owner puts these files in a trip, even ones taken out before; the
   * trip is the owner's from then on.
   */
  addToTrip: (fileIds: string[], tag: string) => Promise<void>;
  /**
   * Groups every journey that booking data states exactly as a trip, with
   * the documents that link to it exactly, across all of time. Refused
   * trips and files taken out stay out; a second run writes nothing.
   * Answers the files tagged.
   */
  assembleTrips: () => Promise<number>;
  /**
   * The evidence behind a file's facts: the complete reference numbers and
   * the passages they came from. Fetched on request rather than held, which
   * is the entire reason metadata carries only the last four characters.
   */
  factEvidence: (id: string) => Promise<FactEvidence[]>;
  /**
   * Records a checksum for a file that has none, from bytes just read.
   * A baseline for future checks, not a verification of the past: nothing
   * can know what a digest-less file held before today, which is why this
   * only ever fills an absence and never overwrites a recorded digest.
   */
  recordDigest: (id: string, bytes: Uint8Array) => Promise<void>;
  /** Records that a read found this file disagreeing with its digest. */
  markCorrupt: (id: string) => void;
  /** Records that a read matched the digest recorded for this file. */
  markVerified: (id: string) => void;
  toggleFavorite: (id: string) => Promise<void>;
  moveFile: (id: string, folderId: string | null) => Promise<void>;
  /** Moves many files at once and says exactly which made it. */
  moveFiles: (ids: readonly string[], folderId: string | null) => Promise<BulkResult>;
  trashFile: (id: string) => Promise<void>;
  trashFiles: (ids: readonly string[]) => Promise<BulkResult>;
  restoreFile: (id: string) => Promise<void>;
  restoreFiles: (ids: readonly string[]) => Promise<BulkResult>;
  /**
   * Re-seals many files' metadata with a change computed per file; a
   * file whose `patch` returns null is left alone. Favorites and album
   * edits ride this.
   */
  patchFilesMeta: (
    ids: readonly string[],
    patch: (file: FileEntry) => Partial<FileMetadata> | null,
  ) => Promise<BulkResult>;
  deleteForever: (id: string) => Promise<void>;
  clearFinishedUploads: () => void;
  cancelUploads: () => void;
  dismissReveal: () => void;
  createFileRequest: (label: string, folderId: string | null, expiresAt: number | null) => Promise<string>;
  ingestRequestUploads: () => Promise<number>;
  /** Invitations someone has claimed, waiting for this owner to approve. */
  pendingClaims: PendingClaim[];
  /** One-shot toast text after an automatic key release; consumed by the UI. */
  autoReleasedNote: string | null;
  consumeAutoReleaseNote: () => void;
  refreshPendingClaims: () => Promise<void>;
  /** Releases the file key to the account that claimed this invitation. */
  approveClaim: (token: string, options?: { trustNewKey?: boolean }) => Promise<void>;
  /**
   * Everything one stored file still owes, in one go: its original is
   * downloaded and decrypted once (when anything needs it) and goes
   * through the same analyzer every upload does. Null when nothing was owed.
   */
  processFile: (id: string, opts?: ProcessOptions) => Promise<ProcessOutcome | null>;
  /** Drops the assistant's summary and remembers the choice for this model. */
  removeSummary: (id: string) => Promise<void>;
  /** The file's extracted text, fetched and decrypted on demand. */
  loadText: (id: string) => Promise<string | undefined>;
  /** The pass over every file that owes something, a few at a time. */
  processLibrary: (
    opts?: SweepOptions & {
      maxBytes?: number;
      /** At most this many model readings in this pass; the rest stay owed. */
      modelBudget?: number;
    },
  ) => Promise<ProcessingCounts>;
  /** Reads (or re-reads) the text of one stored image or scan. */
  recognizeFile: (id: string) => Promise<boolean>;
  /**
   * Reads a file's text again with the current text step, from bytes that
   * are already at hand (the preview holds them), when an older step wrote
   * it. True when new text was written. A file of any age: opening it is
   * what brings an old file its new text.
   */
  rereadText: (id: string, bytes: Uint8Array) => Promise<boolean>;
  /** Reads dates out of documents stored before this feature existed. */
  scanLibraryForFacts: (opts?: SweepOptions) => Promise<number>;
  /** Computes (or recomputes) one file's meaning vector. */
  embedFile: (id: string) => Promise<boolean>;
  /** Generates and stores the missing thumbnail for one stored image or video. */
  backfillThumbnail: (id: string) => Promise<boolean>;
  restoreVersion: (id: string, generation: number) => Promise<void>;
  warmSearchIndex: () => Promise<void>;
}

function decryptFolder(dto: FolderDto, masterKey: Uint8Array): FolderEntry {
  const key = secretBoxOpen(dto.encryptedKey, masterKey);
  const meta = decryptFolderMetadata(dto.encryptedMeta, key);
  return {
    id: dto.id,
    parentId: dto.parentId,
    name: meta.name,
    key,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

function decryptFile(dto: FileDto, masterKey: Uint8Array, prior?: FileEntry): FileEntry {
  const key = secretBoxOpen(dto.encryptedKey, masterKey);
  const meta = decryptFileMetadata(dto.encryptedMeta, key);
  return {
    id: dto.id,
    folderId: dto.folderId,
    name: meta.name,
    mime: meta.mime,
    size: meta.size,
    mtime: meta.mtime,
    width: meta.width,
    height: meta.height,
    blur: meta.blur,
    text: meta.text,
    hasText: meta.hasText === true || meta.text !== undefined,
    ...(meta.noText ? { noText: true } : {}),
    hasClip: meta.hasClip === true,
    clipVersion: meta.clipVersion,
    scenesVersion: meta.scenesVersion,
    textEdition: meta.textEdition,
    summary: meta.summary,
    assistVersion: meta.assistVersion,
    noSummary: meta.noSummary,
    ...(meta.reading ? { reading: meta.reading } : {}),
    inlineText: meta.text !== undefined,
    category: meta.category,
    tags: meta.tags ?? [],
    facts: asFacts(meta.facts),
    digest: meta.digest,
    sourceId: meta.sourceId,
    ...(meta.mail ? { mail: meta.mail } : {}),
    ...(meta.mailParent ? { mailParent: meta.mailParent } : {}),
    favorite: meta.favorite ?? false,
    key,
    hasThumb: dto.thumbSize > 0,
    trashed: dto.trashed,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
    keyEpoch: dto.keyEpoch ?? 0,
    // Unknown, not zero, for a row cached before backends named it: the
    // editor's pre-save check then falls back to the modification time
    // instead of reading a real generation as somebody else's save.
    generation: dto.generation,
    // Sticky across replies that did not compute it (cached rows, older
    // servers): known-collaborative must not flicker back to private.
    hasCollaborators: dto.hasCollaborators ?? prior?.hasCollaborators ?? false,
  };
}

/**
 * The entry a server reply describes, given what this account already
 * holds. A shared file's reply carries the OWNER's wrapped key, which this
 * account's master key cannot open and has no need to: the key arrived
 * with the share and is already in hand. Getting this wrong made every
 * collaborator's save land its bytes and then report failure.
 */
export function entryFromUpdate(
  prior: FileEntry | undefined,
  dto: FileDto,
  masterKey: Uint8Array,
): FileEntry {
  if (!prior?.shared) {
    return decryptFile(dto, masterKey, prior);
  }
  const meta = decryptFileMetadata(dto.encryptedMeta, prior.key);
  return {
    ...prior,
    name: meta.name,
    mime: meta.mime,
    size: meta.size,
    mtime: meta.mtime,
    width: meta.width,
    height: meta.height,
    blur: meta.blur,
    text: meta.text,
    hasText: meta.hasText === true || meta.text !== undefined,
    ...(meta.noText ? { noText: true } : {}),
    hasClip: meta.hasClip === true,
    clipVersion: meta.clipVersion,
    scenesVersion: meta.scenesVersion,
    textEdition: meta.textEdition,
    summary: meta.summary,
    assistVersion: meta.assistVersion,
    noSummary: meta.noSummary,
    ...(meta.reading ? { reading: meta.reading } : {}),
    inlineText: meta.text !== undefined,
    category: meta.category,
    tags: meta.tags ?? [],
    facts: asFacts(meta.facts),
    digest: meta.digest,
    sourceId: meta.sourceId,
    ...(meta.mail ? { mail: meta.mail } : {}),
    ...(meta.mailParent ? { mailParent: meta.mailParent } : {}),
    favorite: meta.favorite ?? false,
    hasThumb: dto.thumbSize > 0,
    // The owner's tree and wrapping stay the owner's business.
    folderId: null,
    updatedAt: dto.updatedAt,
    generation: dto.generation ?? prior.generation,
  };
}

/**
 * A file shared in by another account. The key arrives sealed to this
 * account's public key rather than wrapped under the master key; once open,
 * everything downstream is identical because metadata is encrypted under
 * the FILE key. Exported for its tests.
 */
export function decryptSharedFile(dto: SharedFileDto, session: Session): FileEntry {
  const key = openSharedFileKey(dto.sealedKey, session);
  const meta = decryptFileMetadata(dto.encryptedMeta, key);
  return {
    id: dto.id,
    folderId: null,
    name: meta.name,
    mime: meta.mime,
    size: meta.size,
    mtime: meta.mtime,
    width: meta.width,
    height: meta.height,
    blur: meta.blur,
    text: meta.text,
    hasText: meta.hasText === true || meta.text !== undefined,
    ...(meta.noText ? { noText: true } : {}),
    hasClip: meta.hasClip === true,
    clipVersion: meta.clipVersion,
    scenesVersion: meta.scenesVersion,
    textEdition: meta.textEdition,
    summary: meta.summary,
    assistVersion: meta.assistVersion,
    noSummary: meta.noSummary,
    ...(meta.reading ? { reading: meta.reading } : {}),
    inlineText: meta.text !== undefined,
    category: meta.category,
    tags: meta.tags ?? [],
    facts: asFacts(meta.facts),
    digest: meta.digest,
    sourceId: meta.sourceId,
    ...(meta.mail ? { mail: meta.mail } : {}),
    ...(meta.mailParent ? { mailParent: meta.mailParent } : {}),
    favorite: meta.favorite ?? false,
    key,
    hasThumb: dto.thumbSize > 0,
    trashed: false,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
    shared: true,
    role: dto.role,
    ownerEmail: dto.ownerEmail,
    keyEpoch: dto.keyEpoch,
    generation: dto.generation,
  };
}

/**
 * The entry, back in the shape it is stored in.
 *
 * Every patch rebuilds metadata from here and sends the result, so a field
 * this function forgets is destroyed the next time the file is renamed,
 * tagged or favorited. That failure is silent, which is why it has its own
 * tests: nothing errors, the file still opens, and the loss only surfaces
 * later when something that needed the field cannot run.
 */
export function metadataOf(file: FileEntry): FileMetadata {
  return {
    name: file.name,
    mime: file.mime,
    size: file.size,
    mtime: file.mtime,
    width: file.width,
    height: file.height,
    blur: file.blur,
    // Legacy rows keep their inline text until migrated; split rows carry
    // only the marker, with text living in the index blob.
    ...(file.inlineText ? { text: file.text } : file.hasText ? { hasText: true } : {}),
    ...(file.noText ? { noText: true } : {}),
    ...(file.hasClip ? { hasClip: true } : {}),
    // Provenance of the vector; losing it would make a model upgrade
    // unable to tell fresh embeddings from stale ones.
    ...(file.clipVersion !== undefined ? { clipVersion: file.clipVersion } : {}),
    ...(file.scenesVersion !== undefined ? { scenesVersion: file.scenesVersion } : {}),
    // Without it a rename would make a file read again look never read.
    ...(file.textEdition !== undefined ? { textEdition: file.textEdition } : {}),
    ...(file.summary !== undefined ? { summary: file.summary } : {}),
    ...(file.assistVersion !== undefined ? { assistVersion: file.assistVersion } : {}),
    ...(file.noSummary !== undefined ? { noSummary: file.noSummary } : {}),
    // The one record that keeps a read file from being read again.
    ...(file.reading ? { reading: file.reading } : {}),
    category: file.category,
    tags: file.tags,
    ...(file.facts.length > 0 ? { facts: file.facts } : {}),
    favorite: file.favorite,
    // Without this a rename erased the digest, and with it the only record of
    // what the file held when it was stored. Nothing failed at the time; the
    // file simply became unverifiable, and "Verify my vault" would report it
    // as never checked forever after.
    digest: file.digest,
    // Same hazard for the backup link: dropping it would make a later
    // pass re-upload every already-backed-up photo.
    ...(file.sourceId ? { sourceId: file.sourceId } : {}),
    // The duplicate check reads the Message-ID, and an attachment's link
    // back to its email lives only here: a rename must keep both.
    ...(file.mail ? { mail: file.mail } : {}),
    ...(file.mailParent ? { mailParent: file.mailParent } : {}),
  };
}

/** What a bulk action did, item by item, so the message afterwards can be
 * honest: which moved, which did not, and why. */
export interface BulkResult {
  done: string[];
  failed: Array<{ id: string; error: string }>;
}

/** Requests a bulk action keeps in flight at once. */
const BULK_LANES = 4;

/** One file's decoded index blob, waiting to be applied to the library. */
interface IndexReading {
  id: string;
  text?: string;
  clip?: Float32Array;
  clips?: Float32Array[];
}

/** Index readings applied per library update while the search index warms. */
const INDEX_APPLY_BATCH = 200;

/** Whether the thumbnail sweep still owes this file a preview. */
export function needsThumb(file: FileEntry): boolean {
  return (
    !file.trashed &&
    !file.hasThumb &&
    (file.mime.startsWith("image/") || file.mime.startsWith("video/"))
  );
}

/** Whether the text sweep still owes this file a reading. A reading that
 * ran and found nothing (`noText`) counts as done, or every ordinary
 * photo would sit in the queue forever. */
export function needsText(file: FileEntry): boolean {
  return (
    !file.trashed &&
    !file.hasText &&
    !file.noText &&
    (file.mime.startsWith("image/") || isPdf(file.name, file.mime))
  );
}

/**
 * Whether the file's search text was written by an older text step: a PDF
 * that has text, or a stored mail, whose stamp lags. Such a file is read
 * again once. A file shared for viewing is its owner's to write, and a row
 * that still carries its text inside its metadata is left as it is.
 */
export function staleText(file: FileEntry): boolean {
  return (
    !file.trashed &&
    !file.inlineText &&
    (file.textEdition ?? 1) < TEXT_EDITION &&
    !(file.shared && file.role === "viewer") &&
    ((isPdf(file.name, file.mime) && file.hasText) || isEmailRecord(file.name, file.mime))
  );
}

/** How far back the pass reads stale text again by itself; an older file is read again when it is opened. */
const TEXT_REREAD_DAYS = 90;

/** Whether the pass owes this file its text read again: stale, and stored lately. Never the whole archive. */
function owesReread(file: FileEntry): boolean {
  return staleText(file) && Date.now() - file.createdAt <= TEXT_REREAD_DAYS * 86_400_000;
}

/**
 * Whether the file was stored without ever being categorized: the iOS
 * Files provider writes name, type, size and time and nothing else, so a
 * photo from there has no category and no tags until a device that can
 * run the analyzer takes it up.
 */
export function needsCategory(file: FileEntry): boolean {
  return !file.trashed && file.category === undefined;
}

/** Whether the pass owes this file anything at all, under the current switches. */
export function needsProcessing(file: FileEntry): boolean {
  return (
    needsThumb(file) ||
    needsCategory(file) ||
    (ocrEnabled() && needsText(file)) ||
    owesReread(file) ||
    (semanticEnabled() &&
      (needsClip(file, CLIP_MODEL_VERSION) || needsScenes(file, CLIP_MODEL_VERSION, SCENES_VERSION))) ||
    owesModelReading(file)
  );
}

/** Whether this device should read the file with the on-device model now. */
export function owesModelReading(file: FileEntry): boolean {
  return (
    assistantEnabled() &&
    assistantAvailableNow() &&
    needsReading(file, MODEL_READER, {
      factsWanted: factsEnabled(),
      now: Date.now(),
      windowMonths: readingWindowMonths(),
    })
  );
}

/** Whether serving this file's needs means downloading its original. */
export function wantsOriginal(file: FileEntry): boolean {
  const isImage = file.mime.startsWith("image/");
  return (
    needsThumb(file) ||
    (ocrEnabled() && needsText(file)) ||
    owesReread(file) ||
    (semanticEnabled() && isImage && needsClip(file, CLIP_MODEL_VERSION)) ||
    (isImage && needsCategory(file))
  );
}

/**
 * Whether the file's meaning vector has not yet been read for scene
 * labels with the current vocabulary. Needs a vector from the current
 * model first; a stale vector re-embeds and then labels in one go.
 */
export function needsScenes(file: FileEntry, clipVersion: number, scenesVersion: number): boolean {
  if (file.trashed || !file.hasClip || (file.clipVersion ?? 1) !== clipVersion) {
    return false;
  }
  return (file.scenesVersion ?? 0) < scenesVersion;
}

/**
 * What the pass still has to do, counted with the pass's own predicates
 * so the numbers a person reads are exactly the work it would take up.
 * Facts are deliberately absent: a file with unanswered facts stays
 * rescan-eligible by design, so its "remaining" count would never reach
 * zero and would read as a stuck queue. Pass the reading/meaning
 * preferences to exclude kinds the automatic pass skips: with a kind
 * off, its count describes work nothing will ever take up, and it read
 * as a permanently pending queue the size of the library.
 */
export function pendingDerivatives(
  files: Map<string, FileEntry>,
  clipVersion: number,
  opts: {
    ocr?: boolean;
    semantic?: boolean;
    scenesVersion?: number;
    /** Count files the model still owes a reading, given whether dates are wanted. */
    readings?: { factsWanted: boolean; now: number; windowMonths?: number };
  } = {},
): {
  thumbs: number;
  text: number;
  meaning: number;
  tags: number;
  scenes: number;
  summaries: number;
  /** Readings that failed three times and wait for the owner's Retry. */
  failedReadings: number;
} {
  const countText = opts.ocr !== false;
  const countMeaning = opts.semantic !== false;
  const scenesVersion = opts.scenesVersion ?? 0;
  let thumbs = 0;
  let text = 0;
  let meaning = 0;
  let tags = 0;
  let scenes = 0;
  let summaries = 0;
  let failedReadings = 0;
  for (const file of files.values()) {
    if (!file.trashed && stampOf(file)?.outcome === "failed") {
      failedReadings++;
    }
    if (opts.readings && needsReading(file, MODEL_READER, opts.readings)) {
      summaries++;
    }
    if (needsThumb(file)) {
      thumbs++;
    }
    if (countText && needsText(file)) {
      text++;
    }
    if (countMeaning && needsClip(file, clipVersion)) {
      meaning++;
    }
    if (needsCategory(file)) {
      tags++;
    }
    if (countMeaning && scenesVersion > 0 && needsScenes(file, clipVersion, scenesVersion)) {
      scenes++;
    }
  }
  return { thumbs, text, meaning, tags, scenes, summaries, failedReadings };
}

/**
 * Whether the meaning sweep should (re-)embed this file: it has no vector,
 * or its vector came from an older model than `currentVersion`. Metadata
 * without a version predates the tag and reads as version 1.
 */
export function needsClip(file: FileEntry, currentVersion: number): boolean {
  if (file.trashed) {
    return false;
  }
  const embeddable =
    file.mime.startsWith("image/") || (file.mime.startsWith("video/") && file.hasThumb);
  if (!embeddable) {
    return false;
  }
  return !file.hasClip || (file.clipVersion ?? 1) < currentVersion;
}

/**
 * Whether this file's warmed vector may be scored against the current
 * model's output. Vectors from different models are not comparable; a
 * stale one stays out of results until the sweep re-embeds it.
 */
export function clipComparable(
  file: FileEntry,
  currentVersion: number,
): file is FileEntry & { clip: Float32Array } {
  return file.clip !== undefined && (file.clipVersion ?? 1) === currentVersion;
}

export const useStore = create<StoreState>((set, get) => {
  const masterKey = () => {
    const session = get().session;
    if (!session) {
      throw new Error("not signed in");
    }
    return session.masterKey;
  };

  /** The resume journal a native upload writes through, when its bytes
   * would survive an app kill; nothing for browser Files, whose contents
   * die with the page. */
  const journalFor = (
    local: UploadSource,
    folderId: string | null,
  ): UploadJournal | undefined => {
    const session = get().session;
    if (!session || !(local instanceof NativePickedFile) || !resumableUpload(local)) {
      return undefined;
    }
    return makeJournal(session.email, session.masterKey, {
      path: local.path,
      family: local.family,
      name: local.name,
      type: local.type,
      size: local.size,
      mtime: local.lastModified,
      ...(local.sourceId ? { sourceId: local.sourceId } : {}),
      folderId,
    });
  };

  /** The last sync sequence applied in this tab; 0 forces a full sync. */
  let syncCursor = 0;
  /** Set while the vault on this device is being removed: no sync may
   * refill the cache that was just emptied, or a later visit would trust
   * a cache that claims a cursor and holds no rows. */
  let removingVault = false;
  /** Every move of the cursor is mirrored into state as `syncSeq`, so
   * autosync can tell a pull that reached an announced change from one
   * that ran before it committed. */
  const moveCursor = (seq: number) => {
    syncCursor = seq;
    set({ syncSeq: seq });
  };
  let autoReleasing = false;

  /** Decrypts a complete row set into fresh maps, skipping tombstones and
   * pending uploads, and carrying warmed search text over from the current
   * entries. One corrupt row must never take the whole library down. */
  const buildLibrary = (
    folderDtos: FolderDto[],
    fileDtos: FileDto[],
    sharedDtos: SharedFileDto[] = [],
  ) => {
    const key = masterKey();
    const prior = get().files;
    const folders = new Map<string, FolderEntry>();
    const files = new Map<string, FileEntry>();
    let undecryptable = 0;
    for (const dto of folderDtos) {
      if (!dto.deleted) {
        try {
          folders.set(dto.id, decryptFolder(dto, key));
        } catch {
          undecryptable++;
        }
      }
    }
    for (const dto of fileDtos) {
      if (!dto.deleted && dto.uploaded) {
        try {
          const entry = decryptFile(dto, key);
          const before = prior.get(dto.id);
          if (entry.text === undefined && entry.hasText && before?.text !== undefined) {
            entry.text = before.text;
          }
          if (entry.clip === undefined && entry.hasClip && before?.clip !== undefined) {
            entry.clip = before.clip;
            entry.clips = before.clips;
          }
          files.set(dto.id, entry);
        } catch {
          undecryptable++;
        }
      }
    }
    const session = get().session;
    for (const dto of sharedDtos) {
      if (dto.revoked || !dto.uploaded || !session) {
        continue;
      }
      try {
        const entry = decryptSharedFile(dto, session);
        const before = prior.get(dto.id);
        if (entry.text === undefined && entry.hasText && before?.text !== undefined) {
          entry.text = before.text;
        }
        files.set(dto.id, entry);
      } catch {
        undecryptable++;
      }
    }
    if (undecryptable > 0) {
      console.warn(`${undecryptable} item(s) could not be decrypted and were skipped`);
    }
    return { folders, files };
  };

  const applyFolder = (dto: FolderDto) => {
    const folders = new Map(get().folders);
    if (dto.deleted) {
      folders.delete(dto.id);
    } else {
      folders.set(dto.id, decryptFolder(dto, masterKey()));
    }
    set({ folders });
  };

  /** Folds one reply row into a working copy of the map. */
  const reduceFile = (files: Map<string, FileEntry>, dto: FileDto) => {
    if (dto.deleted) {
      files.delete(dto.id);
      return;
    }
    const entry = entryFromUpdate(files.get(dto.id), dto, masterKey());
    // Keep already-warmed search text across metadata updates.
    const prior = files.get(dto.id);
    if (entry.text === undefined && entry.hasText && prior?.text !== undefined) {
      entry.text = prior.text;
    }
    if (entry.clip === undefined && entry.hasClip && prior?.clip !== undefined) {
      entry.clip = prior.clip;
      entry.clips = prior.clips;
    }
    files.set(dto.id, entry);
  };

  const applyFile = (dto: FileDto) => {
    const files = new Map(get().files);
    reduceFile(files, dto);
    set({ files });
  };

  /**
   * Many reply rows, one map copy, one render. The rows also go into this
   * device's offline copy: a bulk change applied here and lost from the
   * cache would show the old folders on the next cold start until a sync
   * caught up. The cursor is left alone (seq 0): rows from elsewhere may
   * sit between it and these.
   */
  const applyFiles = (dtos: readonly FileDto[]) => {
    if (dtos.length === 0) {
      return;
    }
    const files = new Map(get().files);
    for (const dto of dtos) {
      reduceFile(files, dto);
    }
    set({ files });
    const account = get().session?.email;
    if (account) {
      void storeSyncRows(account, { seq: 0, folders: [], files: [...dtos] });
    }
  };

  /**
   * One request per chunk for a bulk action, or the single route per file
   * where the server predates the batch route (it answers 404). Either
   * way the answer names exactly what changed.
   */
  const runBatch = async (
    ids: readonly string[],
    request: (chunk: string[]) => BatchRequest,
    single: (id: string) => Promise<void>,
  ): Promise<BulkResult> => {
    const result: BulkResult = { done: [], failed: [] };
    const fallback = async (chunk: string[]) => {
      await boundedRun(chunk, BULK_LANES, async (id) => {
        try {
          await single(id);
          result.done.push(id);
        } catch (error) {
          result.failed.push({ id, error: error instanceof Error ? error.message : String(error) });
        }
      });
    };
    for (let at = 0; at < ids.length; at += BATCH_MAX) {
      const chunk = ids.slice(at, at + BATCH_MAX);
      let reply: BatchResponse;
      try {
        reply = await api.batchFiles(request(chunk));
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          await fallback(chunk);
          continue;
        }
        for (const id of chunk) {
          result.failed.push({ id, error: error instanceof Error ? error.message : String(error) });
        }
        continue;
      }
      applyFiles(reply.files);
      for (const row of reply.results) {
        if (row.ok) {
          result.done.push(row.id);
        } else {
          result.failed.push({ id: row.id, error: row.error ?? `refused (${row.status ?? "?"})` });
        }
      }
    }
    return result;
  };

  /**
   * The one way a trip's tag is written, by the owner's "Group as" or by
   * the assembler: one batch over the live files that lack it. The owner's
   * write also makes the exact events the owner's word and the trip the
   * owner's; the assembler's is remembered pair by pair, so Not a trip can
   * take back exactly what it wrote. Answers the files written.
   */
  const tagTrip = async (
    tag: string,
    fileIds: readonly string[],
    by: "owner" | "assembler",
    opts?: { evenIfExcluded?: boolean },
  ): Promise<string[]> => {
    const account = get().session?.email;
    // A file the owner took out of this trip stays out, whoever writes,
    // unless the owner puts that very file back.
    const excluded = account && !opts?.evenIfExcluded ? decided(account, "tripExclusions") : new Set<string>();
    const ids = fileIds.filter((id) => {
      const file = get().files.get(id);
      return file !== undefined && !file.trashed && !file.tags.includes(tag) && !excluded.has(`${tag}|${id}`);
    });
    const { done } = await get().patchFilesMeta(ids, (file) => {
      if (file.tags.includes(tag)) {
        return null;
      }
      const tags = normalizeTags([...file.tags, tag]);
      if (by === "assembler") {
        return { tags };
      }
      // Accepting the group is ratification: the exact events that formed
      // it become confirmed in the same write. Soft facts never took part
      // in the grouping and stay as they were; nobody has looked at them.
      const facts = file.facts.map((fact) =>
        fact.kind === "event" && !ownerDecided(fact) && fact.accepted === "exact" ? { ...fact, confirmed: true } : fact,
      );
      return { tags, facts };
    });
    if (account) {
      if (by === "owner") {
        decide(account, "ownedTrips", [tag]);
      } else if (done.length > 0) {
        decide(
          account,
          "assembledTrips",
          done.map((id) => `${tag}|${id}`),
        );
      }
    }
    return done;
  };

  /** The trip assembly in flight, shared by whoever asks meanwhile. */
  let assemblyRun: Promise<number> | null = null;

  /** One assembly pass; see `assembleTrips`. */
  const assemble = async (): Promise<number> => {
    const account = get().session?.email;
    if (!account || !assembleTripsEnabled() || !factsEnabled()) {
      return 0;
    }
    const live = [...get().files.values()].filter((file) => !file.trashed);
    const plans = await planTrips(live, Date.now());
    const grown: { title: string; documents: number }[] = [];
    let written = 0;
    for (const plan of plans) {
      // Only a journey booked exactly assembles; the rest is offered. The
      // owner's refusals are read again before each trip, so a Not a trip
      // said while this run is under way holds.
      if (plan.anchorId === undefined || isPlanDismissed(plan, decided(account, "dismissedTrips"))) {
        continue;
      }
      const excluded = decided(account, "tripExclusions");
      const ids = [...plan.exact.keys()].filter((id) => !excluded.has(`${plan.tag}|${id}`));
      const done = await tagTrip(plan.tag, ids, "assembler");
      if (done.length > 0) {
        grown.push({ title: plan.title, documents: ids.length });
        written += done.length;
      }
    }
    // One line for the run, however many trips years of mail held.
    if (grown.length === 1) {
      get().finishActivity("processing", `Assembled ${grown[0]!.title} from ${grown[0]!.documents} documents`);
    } else if (grown.length > 1) {
      get().finishActivity("processing", `Assembled ${grown.length} trips from your bookings`);
    }
    return written;
  };

  /** One cancel scope shared by every transfer in flight; a scope that has
   * been cancelled is spent, so the next batch opens a fresh one. */
  const transferScope = (): AbortController => {
    const existing = get().uploadAbort;
    if (existing && !existing.signal.aborted) {
      return existing;
    }
    const fresh = new AbortController();
    set({ uploadAbort: fresh });
    return fresh;
  };

  /** Replaces one entry's in-memory search text. */
  const setEntryClip = (id: string, clip: Float32Array, clips?: Float32Array[]) => {
    const entry = get().files.get(id);
    if (!entry) {
      return;
    }
    const files = new Map(get().files);
    files.set(id, { ...entry, clip, ...(clips ? { clips } : {}), hasClip: true });
    set({ files });
  };

  const setEntryText = (id: string, text: string | undefined, inlineText?: boolean) => {
    const files = new Map(get().files);
    const entry = files.get(id);
    if (entry) {
      files.set(id, {
        ...entry,
        text,
        hasText: text !== undefined || entry.hasText,
        inlineText: inlineText ?? entry.inlineText,
      });
      set({ files });
    }
  };

  /**
   * Applies many index readings with one copy of the library and one store
   * update, together with the warm-up's progress. Applying them one at a
   * time copied the whole library once per file, so warming the index grew
   * with the square of the library's size.
   */
  const applyIndexReadings = (
    readings: readonly IndexReading[],
    indexWarm: { done: number; total: number } | null,
  ) => {
    const files = new Map(get().files);
    for (const reading of readings) {
      const entry = files.get(reading.id);
      if (!entry) {
        continue;
      }
      files.set(reading.id, {
        ...entry,
        ...(reading.text !== undefined ? { text: reading.text, hasText: true } : {}),
        ...(reading.clip
          ? { clip: reading.clip, ...(reading.clips ? { clips: reading.clips } : {}), hasClip: true }
          : {}),
      });
    }
    set({ files, indexWarm });
  };

  /** Whether a pass changed a file's tags: by content, since one tag can
   * replace another (an email's kind) without the count moving. */
  const tagsChanged = (next: ReadonlySet<string>, before: readonly string[]): boolean =>
    next.size !== before.length || before.some((tag) => !next.has(tag));

  const normalizeTags = (tags: readonly string[]): string[] => [
    ...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean)),
  ];

  const patchFileMeta = async (id: string, patch: Partial<FileMetadata>) => {
    const file = get().files.get(id);
    if (!file) {
      return;
    }
    const dto = await api.patchFile(id, {
      encryptedMeta: encryptFileMetadata({ ...metadataOf(file), ...patch }, file.key),
    });
    applyFile(dto);
  };

  /**
   * Reads a stored file's text again with the current text step, from its
   * bytes. True when new text was written.
   *
   * The new text replaces the old in the index blob; the blob's vectors
   * stay, and so does the evidence of every fact that stays. The label
   * rules' readings are made fresh from the new text (`rereadFacts`); the
   * owner's answers and every other reader's facts stand, and the model is
   * not asked again: its reading is of the same bytes.
   *
   * A file that reads as nothing, or as less than half of what is stored,
   * keeps its text (a scan's text came from recognition, not from this
   * reader) and is stamped all the same: it is settled, for every device.
   * A reader that could not run throws; nothing is written and the file
   * stays owed. A second call finds the stamp and does nothing.
   */
  const rereadStored = async (id: string, source: File): Promise<boolean> => {
    const file = get().files.get(id);
    if (!file || !staleText(file)) {
      return false;
    }
    const fresh = await extractText(source, { strict: true });
    const payload = decodeIndexPayload(decryptBytes(await api.downloadBlob(id, "index", { timeoutMs: SWEEP_DOWNLOAD_MS }), file.key));
    // Another device may have finished while this one was reading. And the
    // contents may have been replaced (a save): what was read is then another
    // version's text, and nothing of it is written or stamped.
    const current = get().files.get(id);
    if (!current || !staleText(current) || current.digest !== file.digest || current.size !== file.size) {
      return false;
    }
    if (fresh === undefined || fresh.length * 2 < (payload.text ?? "").length) {
      await patchFileMeta(id, { textEdition: TEXT_EDITION });
      return false;
    }
    let text = fresh;
    let facts: Fact[] | undefined;
    let evidence = payload.evidence ?? [];
    if (factsEnabled()) {
      const record = isEmailRecord(current.name, current.mime) ? parseEmailRecord(await source.text()) : undefined;
      const writtenAt = record && Number.isFinite(record.date) && record.date > 0 ? record.date : undefined;
      // A code read off the page at upload joined the text then; where the
      // file has such a fact, the code is read again so it joins the new text.
      const coded = isPdf(current.name, current.mime) && current.facts.some((fact) => fact.source === "barcode");
      const page = coded ? await renderPdfPage(source).catch(() => null) : null;
      const scanned = await scanForFacts({
        name: current.name,
        mime: current.mime,
        text: fresh,
        ...(record?.html ? { raw: record.html } : {}),
        ...(page ? { file: page } : {}),
        storedAt: current.mtime || Date.now(),
        ...(writtenAt !== undefined ? { writtenAt } : {}),
      });
      if (scanned.decoded.length > 0) {
        text = [fresh, ...scanned.decoded].join("\n").trim();
      }
      const merged = mergeFacts(
        rereadFacts(current.facts, scanned.facts),
        scanned.facts.map((fact) => ({ ...fact, digest: current.digest })),
      );
      if (JSON.stringify(merged) !== JSON.stringify(current.facts)) {
        facts = merged;
      }
      const kept = new Set(merged.map((fact) => fact.id));
      const again = new Set(scanned.evidence.map((item) => item.id));
      evidence = [...evidence.filter((item) => kept.has(item.id) && !again.has(item.id)), ...scanned.evidence];
    }
    if (get().files.get(id)?.digest !== file.digest) {
      // Replaced while the rules were reading it.
      return false;
    }
    await uploadBlob(
      id,
      "index",
      encryptBytes(encodeIndexPayload({ text, clip: payload.clip, clips: payload.clips, ...(evidence.length > 0 ? { evidence } : {}) }), current.key),
    );
    await patchFileMeta(id, { textEdition: TEXT_EDITION, hasText: true, ...(facts ? { facts } : {}) });
    setEntryText(id, text, false);
    return true;
  };
  /** Files whose text could not be read again when they were opened in this session: one failed try for each. */
  const rereadTried = new Set<string>();

  /**
   * Facts for contents that have just been replaced.
   *
   * A fact describes contents, so a save has to make every one of them answer
   * for itself. Returns what should be stored, and the evidence to write
   * beside it. Cheap when the preference is off, in which case the facts a
   * file already carries are left exactly as they are rather than discarded:
   * turning the setting off should stop new reading, not erase old answers.
   */
  const rescanFacts = async (
    file: FileEntry,
    text: string | undefined,
    digest: string,
  ): Promise<{ facts: Fact[]; evidence: FactEvidence[] } | null> => {
    // Whether or not the file carried facts before: an edit can introduce
    // the first labelled date a document has ever had, and skipping the
    // scan then would mean saves never discover anything, only lose it.
    if (!factsEnabled()) {
      return null;
    }
    const found = await scanForFacts({
      name: file.name,
      mime: file.mime,
      text,
      ...(file.mail && file.mail.date > 0 ? { writtenAt: file.mail.date } : {}),
    }).catch(() => null);
    if (!found) {
      return null;
    }
    return { facts: reconcileFacts(file.facts, found.facts, digest), evidence: found.evidence };
  };

  /** Applies a change to one fact and stores the whole set back. */
  const updateFact = async (id: string, factId: string, change: (fact: Fact) => Fact) => {
    const file = get().files.get(id);
    if (!file) {
      return;
    }
    // An answer to a disagreement settles both readings in this one write.
    const facts = settleDisputes(file.facts.map((fact) => (fact.id === factId ? change(fact) : fact)));
    await patchFileMeta(id, { facts });
  };

  /**
   * Find or create a folder path from the root, one name per level, and
   * return the last folder's id. Creates in flight are shared by the path
   * up to that level, so two callers racing for the same path create each
   * folder once.
   */
  const folderPathPromises = new Map<string, Promise<string>>();
  const ensureFolderPath = async (path: string[]): Promise<string> => {
    let parentId: string | null = null;
    for (let depth = 0; depth < path.length; depth++) {
      const name = path[depth]!;
      const existing = [...get().folders.values()].find(
        (folder) => folder.parentId === parentId && folder.name === name,
      );
      if (existing) {
        parentId = existing.id;
        continue;
      }
      const key = path.slice(0, depth + 1).join("\u0000");
      let pending = folderPathPromises.get(key);
      if (!pending) {
        const parent = parentId;
        pending = (async () => {
          const folderKey = generateKey();
          const dto = await api.createFolder(
            parent,
            secretBoxSeal(folderKey, masterKey()),
            encryptFolderMetadata({ name }, folderKey),
          );
          applyFolder(dto);
          return dto.id;
        })().finally(() => folderPathPromises.delete(key));
        folderPathPromises.set(key, pending);
      }
      parentId = await pending;
    }
    if (parentId === null) {
      throw new Error("A folder path needs at least one name");
    }
    return parentId;
  };

  /** Find or create a root folder for a category. */
  const ensureCategoryFolder = (name: string): Promise<string> => ensureFolderPath([name]);

  /** Mail imports run one after another: each checks for duplicates
   * against what the last one stored. */
  let mailImports: Promise<unknown> = Promise.resolve();
  /** The library, as the paths that store mail see it. */
  const mailTarget: ImportTarget = {
    files: () => get().files.values(),
    ensureFolderPath: (path) => ensureFolderPath(path),
    store: (file, folderId) => storeSource(file, folderId),
    setMail: (id, mail) => patchFileMeta(id, { mail }),
    begin: (job) => get().beginActivity(job),
    update: (patch) => get().updateActivity(patch),
    finish: (title, detail) => get().finishActivity("importing", title, detail),
  };
  const importMailNow = async (sources: UploadSource[]): Promise<ImportReport> => {
    holdTransferLock();
    try {
      return await runMailImport(sources, mailTarget);
    } finally {
      releaseTransferLock();
    }
  };

  // The account's mailbox on this device. Reading one is the Mac app's;
  // every other device says so and fetches nothing.
  let mailCapable = false;
  /** The account whose library came in step with the server since the app opened or unlocked. */
  let mailReadyFor: string | undefined;
  const mailWiring = wireMail({
    shell: {
      secretStore: nativeMailSecretStore,
      secretDelete: nativeMailSecretDelete,
      open: (mailbox) => nativeMailOpen(mailbox.id, mailbox.host, mailbox.port, mailbox.user, mailbox.kind),
      watch: nativeMailWatch,
      close: nativeMailClose,
      listNew: nativeMailListNew,
      listOlder: nativeMailListOlder,
      fetch: nativeMailFetch,
    },
    // Sealed and opened here with the account's key: the server reads none of it.
    secrets: accountSecrets(masterKey),
    available: () => mailCapable,
    account: () => get().session?.email,
    inStep: async () => {
      await get().refresh();
      const session = get().session;
      if (session) {
        // A stale cursor only lists again what the library already holds.
        await pullSettings(session.email, session.masterKey).catch(() => {});
      }
    },
    ingest: (folderPath) => mailIngest(mailTarget, folderPath),
    // An import and a session run one after another: each checks for
    // duplicates against what the last one stored.
    serial: (run) => {
      const next = mailImports.then(run);
      mailImports = next.catch(() => {});
      return next;
    },
    lease: {
      acquire: (name) => acquireLease(name, leaseDevice()),
      release: (name) => releaseLease(name, leaseDevice()),
    },
    activity: {
      begin: (total) => {
        holdTransferLock();
        get().beginActivity({
          kind: "fetching-mail",
          title: "Fetching mail",
          done: 0,
          total,
          failed: 0,
          stop: () => mailWiring.stop(),
        });
        set({ mailLive: { kind: "fetching", done: 0, total } });
      },
      update: (done, total, title) => {
        const job = get().activity.job;
        if (job?.kind === "fetching-mail") {
          get().updateActivity({ done, total, ...(title ? { current: title } : {}) });
          set({ mailLive: { kind: "fetching", done, total } });
        }
      },
      // The run's end: one counted line, which adds into the day's unread mail line.
      finish: ({ kept, gaveUp }) => {
        releaseTransferLock();
        if (kept + gaveUp > 0) {
          get().finishCountedActivity(
            "fetching-mail",
            { done: kept, failed: gaveUp },
            (counts) => fetchedLine(counts.done, counts.failed) ?? "",
          );
        } else if (get().activity.job?.kind === "fetching-mail") {
          // Nothing worth a line: the job ends and leaves no entry.
          set({ activity: { ...get().activity, job: null } });
        }
      },
      // Locked is the vault without its keys, and nothing else: a library
      // that is not in step yet is brought in step by the session itself.
      locked: () => get().session === null,
      online: () => typeof navigator === "undefined" || navigator.onLine !== false,
    },
    tell: (state) => set({ mailLive: state }),
    now: () => Date.now(),
  });
  mailEvents.addEventListener(MAIL_EVENT, () => void mailWiring.recordChanged());
  // Outside a window (and outside the shell) there is nothing to listen to.
  if (typeof window !== "undefined") {
    void onMailChanged((mailboxId) => mailWiring.changed(mailboxId)).catch(() => {});
    void onMailTick((mailboxId) => mailWiring.tick(mailboxId)).catch(() => {});
    // The shell ticks only while it watches a connection: the page's own
    // clock stands in before one is open, after one failed, and after a
    // sign-out, so a retry that is promised happens.
    setInterval(() => mailWiring.pageTick(), 60_000);
    if (typeof window.addEventListener === "function") {
      window.addEventListener("online", () => mailWiring.online());
    }
    void nativeMailAvailable()
      .then((can) => {
        mailCapable = can;
        if (can && mailReadyFor) {
          mailWiring.ready();
        }
      })
      .catch(() => {});
  }

  /**
   * Stores one source in a folder through the same analysis and upload
   * steps as a picked file, but without an upload row: background jobs
   * (photo backup, mail import) narrate through the bell instead. Answers
   * the stored file's id and the digest taken on the way up.
   */
  const storeSource = async (
    file: UploadSource,
    folderId: string | null,
    opts?: { defer?: boolean; meta?: Partial<FileMetadata> },
  ): Promise<{ id: string; digest?: string }> => {
    const key = masterKey();
    let local: UploadSource = file;
    try {
      // Native image sources become real bytes inside the slot, which
      // bounds how many are held at once; videos stay streamed handles.
      const prepared = await withAnalysisSlot(async () => {
        local = await materializeForAnalysis(file);
        return opts?.defer
          ? analyzeFile(local, undefined, undefined, { defer: true })
          : analyzeFile(local);
      });
      Object.assign(prepared.meta, file.meta, opts?.meta);
      const journal = journalFor(local, folderId);
      const result = await encryptAndUpload(
        local,
        folderId,
        key,
        prepared,
        () => {},
        undefined,
        journal ? { journal } : undefined,
      );
      applyFile(result.dto);
      return { id: result.dto.id, digest: get().files.get(result.dto.id)?.digest };
    } finally {
      void local.dispose?.();
    }
  };

  const state: StoreState = {
    session: null,
    pendingClaims: [],
    autoReleasedNote: null,
    consumeAutoReleaseNote: () => set({ autoReleasedNote: null }),
    synced: false,
    syncSeq: 0,
    serverSynced: false,
    syncError: null,
    folders: new Map(),
    files: new Map(),
    usage: null,
    isAdmin: false,
    local: null,
    displayName: null,
    uploads: [],
    working: new Set(),
    workFailed: new Set(),
    pendingResumes: [],
    offline: [],
    uploadAbort: null,
    reveal: null,
    activity: { job: null, log: [] },
    beginActivity: (job) =>
      set({ activity: { ...get().activity, job: { ...job, startedAt: Date.now() } } }),
    updateActivity: (patch) => {
      const job = get().activity.job;
      if (job) {
        set({ activity: { ...get().activity, job: { ...job, ...patch } } });
      }
    },
    finishActivity: (kind, title, detail) => {
      const entry: ActivityEntry = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        at: Date.now(),
        kind,
        title,
        ...(detail ? { detail } : {}),
        unread: true,
      };
      const log = withEntry(get().activity.log, entry);
      set({ activity: { job: null, log } });
      const account = get().session?.email;
      if (account) {
        saveActivityLog(account, log);
      }
    },
    finishCountedActivity: (kind, counts, title) => {
      const at = Date.now();
      const entry = {
        id: `${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        at,
        kind,
        title: title(counts),
        counts,
        unread: true,
      };
      const log = withCounted(get().activity.log, entry, title);
      set({ activity: { job: null, log } });
      const account = get().session?.email;
      if (account) {
        saveActivityLog(account, log);
      }
    },
    dismissActivity: (id) => {
      const log = get().activity.log.filter((e) => e.id !== id);
      set({ activity: { ...get().activity, log } });
      const account = get().session?.email;
      if (account) {
        saveActivityLog(account, log);
      }
    },
    clearActivity: () => {
      set({ activity: { ...get().activity, log: [] } });
      const account = get().session?.email;
      if (account) {
        clearActivityLog(account);
      }
    },
    loadActivity: () => {
      const account = get().session?.email;
      if (account) {
        set({ activity: { ...get().activity, log: loadActivityLog(account) } });
      }
    },
    markActivityRead: () => {
      if (!get().activity.log.some((e) => e.unread)) {
        return;
      }
      const log = get().activity.log.map((e) => (e.unread ? { ...e, unread: false } : e));
      set({ activity: { ...get().activity, log } });
      const account = get().session?.email;
      if (account) {
        saveActivityLog(account, log);
      }
    },
    batch: null,
    batchStop: null,
    backupHold: null,
    liveFeed: "off",
    indexWarm: null,
    indexBatch: "unknown",

    // A failed first sync must never strand the user on a spinner: the
    // session (and its keys) are kept, the error is surfaced, and the UI
    // offers a retry.
    startSession: async (session) => {
      moveCursor(0);
      set({
        session,
        // A new session may be a different server, with different routes.
        indexBatch: "unknown",
        synced: false,
        serverSynced: false,
        syncError: null,
        folders: new Map(),
        files: new Map(),
        uploads: [],
        working: new Set(),
        workFailed: new Set(),
        reveal: null,
      });
      try {
        // The user record first: it says whether the vault lives on this
        // device, which the sync's follow-up calls read before they ask a
        // server for what only a server has. One fetch, as before; a
        // second only when the first did not land.
        let userKnown = true;
        await get().refreshUsage().catch(() => {
          userKnown = false;
        });
        await get().refresh();
        if (!userKnown) {
          await get().refreshUsage();
        }
      } catch {
        // refresh() already recorded syncError; nothing else to do here.
      }
      // A session reopened with Face ID or Touch ID carries the token
      // it signed in with; this is where it stops aging.
      void get().renewToken();
    },

    renewToken: async () => {
      const session = get().session;
      if (!session) {
        return;
      }
      const renewed = await renewSessionIfDue(session);
      // Only the session that asked adopts the answer: a sign-out or a
      // different sign-in during the request must not have a token
      // installed over it. Activation puts the token wherever a sign-in
      // would (unlock record, extension handoff, reload record).
      if (renewed && get().session?.token === session.token) {
        activateSession(renewed);
        set({ session: renewed });
      }
    },

    signOutEverywhere: async () => {
      const session = get().session;
      if (!session) {
        return;
      }
      const { token } = await api.revokeAllSessions();
      get().adoptToken(token);
    },

    deleteAccount: async (password, code) => {
      if (!get().session) {
        throw new Error("not signed in");
      }
      const { keyAttributes } = await api.keyAttributes();
      // The password is checked on this device first; the server only
      // ever sees the login key it already holds the digest of.
      const proof = deletionProof(password, keyAttributes);
      await api.deleteAccount(proof, code);
      // Everything of the account on this device goes with it.
      get().logout();
    },

    localVaultDelete: async (password) => {
      const session = get().session;
      if (!session) {
        throw new Error("not signed in");
      }
      const { keyAttributes } = await api.keyAttributes();
      // The passphrase is checked on this device first; nothing below runs
      // on a wrong one.
      try {
        deletionProof(password, keyAttributes);
      } catch {
        throw new Error("That is not your passphrase.");
      }
      // This browser's copies of the library go before the vault does: the
      // cache, the decisions mirror and the shell's offline store belong to
      // an origin the next vault will not use, so nothing would clear them
      // later. No sync runs meanwhile. The session stays until the shell
      // has removed the vault, so a failure leaves the person signed in
      // with the vault intact.
      const account = session.email;
      removingVault = true;
      try {
        await clearCache(account).catch(() => {});
        // The account's mailbox ends on this device, as at a sign-out.
        await mailWiring.end().catch(() => {});
        mailReadyFor = undefined;
        clearDecisions(account);
        clearMail(account);
        forgetSettings(account);
        await nativeOfflineClear().catch(() => {});
        // The shell removes the vault, the keys and the extension records,
        // and returns to its first page.
        await nativeLocalVaultDelete(account);
      } catch (err) {
        // The vault is still here and this browser's cache is gone: the
        // next sync starts from zero and refills it, so a later visit does
        // not trust an empty cache.
        removingVault = false;
        moveCursor(0);
        set({ synced: false });
        void get()
          .refresh()
          .catch(() => {});
        // The shell's sentence arrives as a plain string, not an Error.
        throw new Error(
          typeof err === "string" ? err : err instanceof Error ? err.message : "Could not remove the vault.",
        );
      }
      get().logout();
      removingVault = false;
    },

    adoptToken: (token) => {
      const session = get().session;
      if (!session) {
        return;
      }
      const next = { ...session, token };
      activateSession(next);
      set({ session: next });
    },

    logout: (reason) => {
      const account = get().session?.email;
      // The account's mailbox ends on this device: its session stops, its
      // lease is let go and its password leaves the Keychain (the account
      // keeps its sealed copy). Asked for first, while the account can
      // still reach the server.
      void mailWiring.end();
      mailReadyFor = undefined;
      if (account) {
        void clearCache(account);
      }
      // Signing out empties the shell's offline store, pins included:
      // kept files belong to a signed-in account, not the device.
      void nativeOfflineClear();
      moveCursor(0);
      clearSession(account, { keepExtensions: reason === "expired" });
      // The device's mirror of the account's decisions holds plaintext
      // fragments of the library (search terms, notice keys); it must
      // not outlive the session on a shared device. The account's copy
      // comes back with the next sign-in. So does the mailbox record,
      // which names an address.
      if (account) {
        // The next sign-in reads the account's settings again in full, so
        // the copies dropped here come back before anything is sent up.
        clearDecisions(account);
        clearMail(account);
        forgetSettings(account);
      }
      set({
        session: null,
        synced: false,
        serverSynced: false,
        activity: { job: null, log: [] },
        folders: new Map(),
        files: new Map(),
        usage: null,
        local: null,
        displayName: null,
        uploads: [],
        working: new Set(),
        workFailed: new Set(),
        offline: [],
        reveal: null,
      });
    },

    lockVault: () => {
      // A fetch ends after the message in hand, and starts again with the unlock.
      mailWiring.stop();
      mailReadyFor = undefined;
      moveCursor(0);
      suspendSession();
      // The offline store keeps its ciphertext through a lock: without
      // the keys it is unreadable, and unlocking should not redownload.
      set({
        session: null,
        synced: false,
        serverSynced: false,
        activity: { job: null, log: [] },
        folders: new Map(),
        files: new Map(),
        usage: null,
        local: null,
        displayName: null,
        uploads: [],
        working: new Set(),
        workFailed: new Set(),
        offline: [],
        reveal: null,
      });
    },

    refresh: async () => {
      const account = get().session?.email;
      if (!account) {
        throw new Error("not signed in");
      }
      if (removingVault) {
        return;
      }
      // Warm boot: the rows cached on this device (ciphertext, exactly as the
      // server sent them) put the library on screen before the network answers.
      if (!get().synced && syncCursor === 0) {
        const cached = await loadCache(account);
        if (cached) {
          const { folders, files } = buildLibrary(cached.folders, cached.files, cached.shared);
          moveCursor(cached.seq);
          set({ folders, files, synced: true, syncError: null });
        }
      }
      let response;
      try {
        response = await api.sync(syncCursor);
      } catch (err) {
        set({ syncError: err instanceof Error ? err.message : "could not reach the server" });
        throw err;
      }
      set({ serverSynced: true });
      // Rows whose content digest moved under a copy the shell keeps:
      // their local bytes are stale the moment this sync lands.
      const staleOffline: string[] = [];
      if (syncCursor === 0) {
        const beforeFiles = get().files;
        const { folders, files } = buildLibrary(response.folders, response.files, response.shared);
        if (beforeFiles.size > 0) {
          for (const entry of files.values()) {
            if (offlineStale(beforeFiles.get(entry.id), entry)) {
              staleOffline.push(entry.id);
            }
          }
        }
        set({ folders, files, synced: true, syncError: null });
      } else if (
        response.folders.length > 0 ||
        response.files.length > 0 ||
        (response.shared?.length ?? 0) > 0
      ) {
        // Delta on top of what is already showing: tombstones prune, live
        // rows replace. A row that fails to decrypt keeps its prior entry.
        const key = masterKey();
        const folders = new Map(get().folders);
        const files = new Map(get().files);
        for (const dto of response.folders) {
          if (dto.deleted) {
            folders.delete(dto.id);
            continue;
          }
          try {
            folders.set(dto.id, decryptFolder(dto, key));
          } catch {
            // keep the prior entry
          }
        }
        for (const dto of response.files) {
          if (dto.deleted) {
            files.delete(dto.id);
            continue;
          }
          if (!dto.uploaded) {
            continue; // created but not yet uploaded; nothing to show
          }
          try {
            const entry = decryptFile(dto, key);
            const before = files.get(dto.id);
            if (entry.text === undefined && entry.hasText && before?.text !== undefined) {
              entry.text = before.text;
            }
            if (offlineStale(before, entry)) {
              staleOffline.push(dto.id);
            }
            files.set(dto.id, entry);
          } catch {
            // keep the prior entry
          }
        }
        const session = get().session;
        for (const dto of response.shared ?? []) {
          // A revoked membership, or a share whose file left the living
          // set, is the tombstone.
          if (dto.revoked || !dto.uploaded) {
            files.delete(dto.id);
            continue;
          }
          if (!session) {
            continue;
          }
          try {
            const entry = decryptSharedFile(dto, session);
            const before = files.get(dto.id);
            if (entry.text === undefined && entry.hasText && before?.text !== undefined) {
              entry.text = before.text;
            }
            if (offlineStale(before, entry)) {
              staleOffline.push(dto.id);
            }
            files.set(dto.id, entry);
          } catch {
            // keep the prior entry
          }
        }
        set({ folders, files, synced: true, syncError: null });
      } else {
        set({ synced: true, syncError: null });
      }
      moveCursor(response.seq);
      // The library is in step with the server for the first time since
      // the app opened or unlocked: the account's mailbox may be fetched.
      if (mailReadyFor !== account) {
        mailReadyFor = account;
        mailWiring.ready();
      }
      if (staleOffline.length > 0) {
        // Fire and forget: dropping stale copies and renewing pins is
        // background housekeeping, never something a sync waits on.
        void invalidateStaleOffline(staleOffline, get().offline, async (id) => {
          await get().pinOffline(id);
        })
          .then(() => get().refreshOffline())
          .catch(() => {});
      }
      void storeSyncRows(account, response);
      // Anything that arrived through a file request gets filed
      // automatically. Share invitations do NOT self-complete: releasing a
      // file key is a decision, and it waits for the owner to look at who
      // actually claimed it.
      await get().ingestRequestUploads().catch(() => 0);
      await get().refreshPendingClaims().catch(() => {});
    },

    /** Escape hatch: full sync from the server and an exact cache rebuild,
     * for when this device's copy is suspected stale or corrupt. */
    resyncLibrary: async () => {
      const account = get().session?.email;
      if (!account) {
        throw new Error("not signed in");
      }
      const response = await api.sync(0);
      const { folders, files } = buildLibrary(response.folders, response.files, response.shared);
      moveCursor(response.seq);
      set({ folders, files, synced: true, syncError: null });
      await storeSyncRows(account, response, true);
      await get().refreshUsage();
    },

    refreshUsage: async () => {
      const user = await api.user();
      set({
        usage: { usedBytes: user.usedBytes, quotaBytes: user.quotaBytes },
        isAdmin: user.isAdmin === true,
        local: user.local ?? null,
        displayName: user.displayName ?? null,
      });
    },

    ensureFolderPath,
    createFolder: async (name, parentId) => {
      const folderKey = generateKey();
      const dto = await api.createFolder(
        parentId,
        secretBoxSeal(folderKey, masterKey()),
        encryptFolderMetadata({ name }, folderKey),
      );
      applyFolder(dto);
    },

    renameFolder: async (id, name) => {
      const folder = get().folders.get(id);
      if (!folder) {
        return;
      }
      const dto = await api.patchFolder(id, {
        encryptedMeta: encryptFolderMetadata({ name }, folder.key),
      });
      applyFolder(dto);
    },

    deleteFolder: async (id) => {
      await api.deleteFolder(id);
      await get().refresh();
    },

    uploadFiles: async (fileList, folderId) => {
      const key = masterKey();
      const revealItems: RevealItem[] = [];
      const cancel = transferScope();
      holdTransferLock();
      // Transfers overlap; READING the files does not, beyond what the
      // device can hold. Analysing four photos at once exhausted an
      // iPhone's memory and iOS killed the app mid-upload.
      await boundedRun(fileList, uploadLanes(), async (file) => {
        if (cancel.signal.aborted) {
          return;
        }
        const uploadId = crypto.randomUUID();
        set({
          uploads: [
            ...get().uploads,
            {
              id: uploadId,
              name: file.name,
              progress: 0,
              status: "encrypting",
              ...(folderId ? { folderId } : {}),
            },
          ],
        });
        const update = (patch: Partial<UploadItem>) =>
          set({
            uploads: get().uploads.map((u) => (u.id === uploadId ? { ...u, ...patch } : u)),
          });
        // Native sources are handles until the slot admits them: image
        // decoders need real bytes, and the slot is what bounds how many
        // are held at once. Videos stay handles the whole way through.
        let local: UploadSource = file;
        try {
          const prepared = await withAnalysisSlot(async () => {
            local = await materializeForAnalysis(file);
            return analyzeFile(local, cancel.signal, (phase) => update({ detail: phase }));
          });
          update({ detail: "encrypting" });
          if (file.sourceId) {
            // The picker said which library asset this is; the stamp is
            // what keeps the automatic backup from uploading it again.
            prepared.meta.sourceId = file.sourceId;
          }
          if (file.meta) {
            Object.assign(prepared.meta, file.meta);
          }
          // Root uploads are auto-filed into a category folder; uploads into a
          // folder the user picked stay where the user put them.
          const destination =
            folderId ?? (await ensureCategoryFolder(prepared.analysis.category));
          update({ folderId: destination });
          // The bar never walks backwards (a retried part restarts its own
          // count), and a full bar that is still working reads "finalizing"
          // while the server stitches parts together.
          let peak = 0;
          const journal = journalFor(local, destination);
          const result = await encryptAndUpload(
            local,
            destination,
            key,
            prepared,
            (fraction) => {
              peak = Math.max(peak, fraction);
              update({ status: peak >= 1 ? "finalizing" : "uploading", progress: peak });
            },
            cancel.signal,
            journal ? { journal } : undefined,
          );
          applyFile(result.dto);
          update({ status: "done", progress: 1 });
          revealItems.push({
            fileId: result.dto.id,
            name: file.name,
            category: prepared.analysis.category,
            folderId: destination,
            folderName: destination ? (get().folders.get(destination)?.name ?? null) : null,
            tags: prepared.analysis.tags,
          });
        } catch (err) {
          update({
            status: "error",
            error: cancel.signal.aborted
              ? "cancelled"
              : err instanceof Error
                ? err.message
                : "upload failed",
          });
        } finally {
          // A native source staged a file on disk; settled either way, so
          // the staging can go. Materialization already cleaned its own.
          void local.dispose?.();
        }
      });
      releaseTransferLock();
      if (revealItems.length > 0) {
        set({ reveal: { items: revealItems, at: Date.now() } });
      }
      await get().refreshUsage();
    },

    /**
     * A whole tree at once: recreate the folder structure (deduplicated,
     * parents first), then push files through a bounded pool. Concurrency
     * defaults follow transfer-tool practice: modest parallelism beats
     * hammering, and throttled requests retry with backoff instead of dying.
     */
    uploadTree: async (items, baseFolderId) => {
      const key = masterKey();
      const cancel = transferScope();
      holdTransferLock();
      set({ batch: { done: 0, failed: 0, total: items.length, current: "" } });

      // Folder plan: create every needed path once, parents before children.
      const folderIds = new Map<string, string | null>();
      folderIds.set(pathKey([]), baseFolderId);
      for (const path of folderPlan(items)) {
        const parent = folderIds.get(pathKey(path.slice(0, -1))) ?? baseFolderId;
        const name = path[path.length - 1]!;
        // Reuse an existing subfolder of the same name at the same spot.
        const existing = [...get().folders.values()].find(
          (f) => f.parentId === (parent ?? null) && f.name === name,
        );
        if (existing) {
          folderIds.set(pathKey(path), existing.id);
          continue;
        }
        const folderKey = generateKey();
        const dto = await withRetry(() =>
          api.createFolder(parent, secretBoxSeal(folderKey, key), encryptFolderMetadata({ name }, folderKey)),
        );
        applyFolder(dto);
        folderIds.set(pathKey(path), dto.id);
      }

      const revealItems: RevealItem[] = [];
      await boundedRun(items, uploadLanes(), async (item) => {
        if (cancel.signal.aborted) {
          const skipped = get().batch;
          set({ batch: skipped ? { ...skipped, failed: skipped.failed + 1 } : null });
          return;
        }
        const current = get().batch;
        set({ batch: current ? { ...current, current: item.file.name } : null });
        // Same discipline as the flat path: native sources stay handles
        // until the slot admits them, and videos stay handles throughout.
        let local: UploadSource = item.file;
        try {
          const analyzed = await withAnalysisSlot(async () => {
            local = await materializeForAnalysis(item.file);
            return analyzeFile(local, cancel.signal);
          });
          // Caller-supplied tags join the analysis rather than replace it, so
          // a watched file keeps its category and gains its origin.
          const prepared = item.tags?.length
            ? {
                ...analyzed,
                analysis: {
                  ...analyzed.analysis,
                  tags: [...new Set([...analyzed.analysis.tags, ...item.tags])],
                },
              }
            : analyzed;
          if (item.file.meta) {
            Object.assign(prepared.meta, item.file.meta);
          }
          const destination =
            item.path.length > 0
              ? (folderIds.get(pathKey(item.path)) ?? baseFolderId)
              : (baseFolderId ?? (await ensureCategoryFolder(prepared.analysis.category)));
          const journal = journalFor(local, destination);
          const result = await withRetry(() =>
            encryptAndUpload(
              local,
              destination,
              key,
              prepared,
              () => {},
              cancel.signal,
              journal ? { journal } : undefined,
            ),
          );
          applyFile(result.dto);
          if (revealItems.length < 3) {
            revealItems.push({
              fileId: result.dto.id,
              name: item.file.name,
              category: prepared.analysis.category,
              folderId: destination,
              folderName: destination ? (get().folders.get(destination)?.name ?? null) : null,
              tags: prepared.analysis.tags,
            });
          }
          const after = get().batch;
          if (after) {
            set({ batch: { ...after, done: after.done + 1 } });
          }
        } catch {
          const after = get().batch;
          if (after) {
            set({ batch: { ...after, failed: after.failed + 1 } });
          }
        } finally {
          // Settled either way; a staged native source can go. Watched
          // sources make this a no-op: those files are the person's own.
          void local.dispose?.();
        }
      });

      releaseTransferLock();
      set({ batch: null });
      if (revealItems.length > 0) {
        set({ reveal: { items: revealItems, at: Date.now() } });
      }
      await get().refreshUsage();
    },

    // In-app editing: re-encrypt with the file's existing key and replace the
    // blob, then refresh the metadata (size, mtime, search text) in one patch.
    saveFileContent: async (id, text) => {
      const file = get().files.get(id);
      if (!file) {
        throw new Error("file not found");
      }
      const bytes = utf8Encode(text);
      const digest = contentDigest(bytes);
      const searchText = text.slice(0, 100_000);
      // Metadata rides the bytes and commits with them; see saveFileBinary.
      const rescanned = await rescanFacts(file, searchText, digest);
      const nextMeta = encryptFileMetadata(
        {
          ...metadataOf(file),
          size: bytes.length,
          mtime: Date.now(),
          hasText: true,
          text: undefined,
          digest,
          ...(rescanned ? { facts: rescanned.facts } : {}),
        },
        file.key,
      );
      const metaFits = JSON.stringify(nextMeta).length < 6_000;
      let committed: FileDto | null = null;
      try {
        await uploadBlob(id, "data", encryptBytes(bytes, file.key), undefined, undefined, {
          ...(metaFits ? { encryptedMeta: nextMeta } : {}),
          onBody: (body) => {
            const reply = body as { file?: FileDto };
            committed = reply.file ?? null;
          },
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          throw new SaveConflictError(id);
        }
        throw err;
      }
      await uploadBlob(
        id,
        "index",
        encryptBytes(
          encodeIndexPayload({
            text: searchText,
            clip: file.clip,
            clips: file.clips,
            evidence: rescanned?.evidence,
          }),
          file.key,
        ),
      );
      if (committed) {
        applyFile(committed);
      } else {
        await patchFileMeta(id, {
          size: bytes.length,
          mtime: Date.now(),
          hasText: true,
          text: undefined,
          digest,
          ...(rescanned ? { facts: rescanned.facts } : {}),
        });
      }
      setEntryText(id, searchText, false);
      await get().refreshUsage();
    },

    // Binary flavor of the same flow, for document formats where the editor
    // exports bytes (e.g. .docx). searchText, when the editor can provide it,
    // keeps the file findable through client-side search.
    saveFileBinary: async (id, bytes, searchText, opts) => {
      const file = get().files.get(id);
      if (!file) {
        throw new Error("file not found");
      }
      // Before storing: what we are about to write must read back as what
      // we were given. A save that cannot be read back is not stored at all,
      // and the previous version stays the current one.
      const sealed = encryptBytes(bytes, file.key);
      const readBack = decryptBytes(sealed, file.key);
      const digest = contentDigest(bytes);
      if (!digestMatches(readBack, digest)) {
        throw new Error("this save could not be verified and was not stored");
      }
      // The metadata describing these bytes is built BEFORE the upload so
      // it can commit in the same transaction: written separately, every
      // reader landing between the two requests saw the new generation
      // beside the old digest.
      const rescanned = await rescanFacts(file, searchText, digest);
      const nextMeta = encryptFileMetadata(
        {
          ...metadataOf(file),
          size: bytes.length,
          mtime: Date.now(),
          // The digest describes the bytes just written; dropping it would
          // leave the previous version's digest attached to new content
          // and a verification pass would call a healthy file damaged.
          digest,
          ...(searchText !== undefined ? { hasText: true, text: undefined } : {}),
          ...(rescanned ? { facts: rescanned.facts } : {}),
        },
        file.key,
      );
      // Oversized metadata falls back to the two-request path rather than
      // risk a header limit; the paced open retries still cover that gap.
      const metaFits = JSON.stringify(nextMeta).length < 6_000;
      let committed: FileDto | null = null;
      try {
        await uploadBlob(id, "data", sealed, undefined, undefined, {
          collabSnapshot: opts?.collabSnapshot,
          collabUpTo: opts?.collabUpTo,
          collabMode: opts?.collabMode,
          collabConn: opts?.collabConn,
          ...(metaFits ? { encryptedMeta: nextMeta } : {}),
          onBody: (body) => {
            const reply = body as { file?: FileDto };
            committed = reply.file ?? null;
          },
        });
      } catch (err) {
        // Someone else's save landed first. Typed, so the editor can offer
        // the two honest ways out instead of a generic failure.
        if (err instanceof ApiError && err.status === 409) {
          throw new SaveConflictError(id);
        }
        throw err;
      }
      if (searchText !== undefined || rescanned) {
        await uploadBlob(
          id,
          "index",
          encryptBytes(
            encodeIndexPayload({
              text: searchText?.slice(0, 100_000),
              clip: file.clip,
              clips: file.clips,
              evidence: rescanned?.evidence,
            }),
            file.key,
          ),
        );
      }
      if (committed) {
        // The server committed the metadata with the bytes and returned
        // the row; nothing else to write.
        applyFile(committed);
      } else {
        // An older server ignored the riding metadata (or it was too
        // large); the classic second request keeps the row coherent.
        await patchFileMeta(id, {
          size: bytes.length,
          mtime: Date.now(),
          digest,
          ...(searchText !== undefined ? { hasText: true, text: undefined } : {}),
          ...(rescanned ? { facts: rescanned.facts } : {}),
        });
      }
      if (searchText !== undefined) {
        setEntryText(id, searchText.slice(0, 100_000), false);
      }
      await get().refreshUsage();
    },

    createNote: async (name, folderId) => {
      const fileName = /\.(md|txt)$/i.test(name) ? name : `${name}.md`;
      const fileKey = generateKey();
      const meta: FileMetadata = {
        name: fileName,
        mime: "text/markdown",
        size: 0,
        mtime: Date.now(),
        category: "Notes",
        tags: ["notes", "md", String(new Date().getFullYear())],
      };
      const dto = await api.createFile(
        folderId,
        secretBoxSeal(fileKey, masterKey()),
        encryptFileMetadata(meta, fileKey),
      );
      const generation = await uploadFirstContent(dto.id, encryptBytes(new Uint8Array(0), fileKey));
      applyFile({ ...dto, uploaded: true, ...(generation !== undefined ? { generation } : {}) });
      return dto.id;
    },

    /** A new Word document or spreadsheet, created empty and encrypted here. */
    createOfficeDocument: async (name, kind, folderId) => {
      const extension = `.${kind}`;
      const fileName = name.toLowerCase().endsWith(extension) ? name : `${name}${extension}`;
      const bytes = blankDocument(kind);
      const fileKey = generateKey();
      const meta: FileMetadata = {
        name: fileName,
        mime: kind === "docx" ? DOCX_MIME : XLSX_MIME,
        size: bytes.length,
        mtime: Date.now(),
        category: kind === "docx" ? "Documents" : "Spreadsheets",
        tags: [kind, String(new Date().getFullYear())],
      };
      const dto = await api.createFile(
        folderId,
        secretBoxSeal(fileKey, masterKey()),
        encryptFileMetadata(meta, fileKey),
      );
      const generation = await uploadFirstContent(dto.id, encryptBytes(bytes, fileKey));
      applyFile({
        ...dto,
        uploaded: true,
        size: bytes.length,
        ...(generation !== undefined ? { generation } : {}),
      });
      return dto.id;
    },

    /**
     * Rotates a file's key after a collaborator loses access. Everything the
     * file has — content, thumbnail, search index — is re-encrypted under a
     * fresh key, the row flips its wrapped key (which advances the epoch),
     * and every REMAINING member gets the new key sealed to them. Order is
     * fail-closed: new blobs first, the flip second, the re-seals last, so a
     * failure part-way can lock members out until retried but never leaves
     * the revoked key valid for new content.
     */
    rotateFileKey: async (id) => {
      const file = get().files.get(id);
      if (!file || file.shared) {
        throw new Error("only the owner can rotate a file's key");
      }
      const plaintext = await downloadAndDecrypt(id, file.key, file.digest);
      const newKey = generateKey();
      const isMedia = file.mime.startsWith("video/") || file.mime.startsWith("audio/");
      await uploadBlob(
        id,
        "data",
        isMedia ? chunkedEncrypt(plaintext, newKey) : encryptBytes(plaintext, newKey),
      );
      if (file.hasThumb) {
        const thumb = decryptBytes(await api.downloadBlob(id, "thumbnail"), file.key);
        await uploadBlob(id, "thumbnail", encryptBytes(thumb, newKey));
      }
      if (file.hasText || file.hasClip) {
        const index = decryptBytes(await api.downloadBlob(id, "index"), file.key);
        await uploadBlob(id, "index", encryptBytes(index, newKey));
      }
      const meta = { ...metadataOf(file), digest: contentDigest(plaintext) };
      const dto = await api.patchFile(id, {
        encryptedKey: secretBoxSeal(newKey, masterKey()),
        encryptedMeta: encryptFileMetadata(meta, newKey),
      });
      applyFile(dto);
      const { collaborators } = await api.listCollaborators(id);
      // Members whose account key no longer matches the pinned one are
      // left out rather than sealed to on the server's word alone.
      const changed: string[] = [];
      const held = collaborators.filter((member) => {
        if (checkPin(member.email, member.publicKey) === "changed") {
          changed.push(member.email);
          return false;
        }
        pinKey(member.email, member.publicKey);
        return true;
      });
      if (held.length > 0) {
        await api.rekeyShared(
          id,
          (file.keyEpoch ?? 0) + 1,
          held.map((member) => ({
            userId: member.userId,
            sealedKey: sealFileKeyFor(newKey, member.publicKey),
          })),
        );
      }
      if (changed.length > 0) {
        set({
          autoReleasedNote: `The new key was not sent to ${changed.join(", ")}: their account key has changed. Check the new fingerprint with them, then remove and invite them again.`,
        });
      }
    },

    /**
     * The way out of a save conflict that keeps the loser's work: their
     * exported bytes land in a NEW file of their own, owned by this account
     * whoever owns the original, and the contested document stays exactly
     * as its winner saved it.
     */
    saveFileCopy: async (sourceId, bytes, searchText, opts) => {
      const source = get().files.get(sourceId);
      if (!source) {
        throw new Error("file not found");
      }
      const fileKey = generateKey();
      const meta: FileMetadata = {
        name: opts?.name ?? copyName(source.name),
        mime: source.mime,
        size: bytes.length,
        mtime: Date.now(),
        category: source.category,
        tags: source.tags,
        digest: contentDigest(bytes),
        ...(searchText !== undefined ? { hasText: true } : {}),
      };
      const dto = await api.createFile(
        source.shared ? null : source.folderId,
        secretBoxSeal(fileKey, masterKey()),
        encryptFileMetadata(meta, fileKey),
      );
      const generation = await uploadFirstContent(dto.id, encryptBytes(bytes, fileKey));
      if (searchText !== undefined) {
        await uploadBlob(
          dto.id,
          "index",
          encryptBytes(encodeIndexPayload({ text: searchText.slice(0, 100_000) }), fileKey),
        );
      }
      applyFile({
        ...dto,
        uploaded: true,
        size: bytes.length,
        ...(generation !== undefined ? { generation } : {}),
      });
      return dto.id;
    },

    renameFile: async (id, name) => patchFileMeta(id, { name }),

    markVerified: (id) => {
      const file = get().files.get(id);
      if (!file || file.verified || !file.digest) {
        return;
      }
      const files = new Map(get().files);
      files.set(id, { ...file, verified: true, corrupt: false });
      set({ files });
    },

    recordDigest: async (id, bytes) => {
      const file = get().files.get(id);
      if (!file || file.digest) {
        // Never overwrite: an existing digest is a record of the past, and
        // replacing it with the present would erase exactly the disagreement
        // a check exists to find.
        return;
      }
      await patchFileMeta(id, { digest: contentDigest(bytes) });
    },

    markCorrupt: (id) => {
      const file = get().files.get(id);
      if (!file || file.corrupt) {
        return;
      }
      const files = new Map(get().files);
      files.set(id, { ...file, corrupt: true });
      set({ files });
    },

    refreshOffline: async () => {
      set({ offline: await nativeOfflineStatus() });
    },

    pinOffline: async (fileId) => {
      const file = get().files.get(fileId);
      const token = get().session?.token;
      if (!file || !token) {
        return false;
      }
      const kept = await pinFileOffline(
        {
          id: file.id,
          name: file.name,
          key: file.key,
          ...(file.digest ? { digest: file.digest } : {}),
        },
        token,
      );
      await get().refreshOffline();
      return kept;
    },

    unpinOffline: async (fileId) => {
      await nativeOfflineUnpin(fileId);
      await get().refreshOffline();
    },

    clearOfflineCache: async () => {
      const freed = await nativeOfflineClearCache();
      await get().refreshOffline();
      return freed;
    },

    setTags: async (id, tags) => {
      const file = get().files.get(id);
      if (!file) {
        return;
      }
      // The free-tag editor cannot mint or drop reserved tags: a hand-typed
      // "album:x" is discarded, and membership the file already has survives
      // an ordinary tag edit untouched. Albums and trips change only through
      // their own flows below.
      const existingReserved = file.tags.filter((t) => isReservedTag(t));
      const edited = normalizeTags(tags).filter(
        (t) => !isReservedTag(t) || existingReserved.includes(t),
      );
      const kept = existingReserved.filter((t) => !edited.includes(t));
      await patchFileMeta(id, { tags: [...edited, ...kept] });
    },

    scanResumableUploads: async () => {
      const account = get().session?.email;
      if (!account) {
        return;
      }
      const alive: ResumeRecord[] = [];
      for (const record of loadResumeRecords(account)) {
        const source = await nativeStagedSource(record);
        if (source) {
          alive.push(record);
        } else {
          // The bytes are gone or changed; nothing safe to continue.
          // Free the server side and forget.
          void abortPartUpload(record.fileId, record.session).catch(() => {});
          void api
            .trashFile(record.fileId)
            .then(() => api.deleteForever(record.fileId))
            .catch(() => {});
          clearResumeRecord(account, record.fileId);
        }
      }
      set({ pendingResumes: alive });
      // The staging directory holds only what interrupted uploads still
      // need; everything else is a leftover of some earlier kill.
      void pickedSweep(alive.filter((r) => r.family === "picked").map((r) => r.path));
    },

    discardResume: async (fileId) => {
      const account = get().session?.email;
      const record = get().pendingResumes.find((r) => r.fileId === fileId);
      set({ pendingResumes: get().pendingResumes.filter((r) => r.fileId !== fileId) });
      if (!account || !record) {
        return;
      }
      clearResumeRecord(account, fileId);
      void abortPartUpload(record.fileId, record.session).catch(() => {});
      void api
        .trashFile(record.fileId)
        .then(() => api.deleteForever(record.fileId))
        .catch(() => {});
      const source = await nativeStagedSource(record);
      void source?.dispose?.();
    },

    resumeUpload: async (fileId) => {
      const session = get().session;
      const record = get().pendingResumes.find((r) => r.fileId === fileId);
      set({ pendingResumes: get().pendingResumes.filter((r) => r.fileId !== fileId) });
      if (!session || !record) {
        return;
      }
      const source = await nativeStagedSource(record);
      if (!source) {
        clearResumeRecord(session.email, fileId);
        return;
      }
      const key = masterKey();
      const cancel = transferScope();
      const uploadId = crypto.randomUUID();
      set({
        uploads: [
          ...get().uploads,
          {
            id: uploadId,
            name: record.name,
            progress: 0,
            status: "encrypting",
            folderId: record.folderId,
          },
        ],
      });
      const update = (patch: Partial<UploadItem>) =>
        set({
          uploads: get().uploads.map((u) => (u.id === uploadId ? { ...u, ...patch } : u)),
        });
      try {
        const prepared = await withAnalysisSlot(() =>
          analyzeFile(source, cancel.signal, (phase) => update({ detail: phase })),
        );
        if (record.sourceId) {
          prepared.meta.sourceId = record.sourceId;
        }
        const resume = resumeStateOf(record, key);
        const journal = journalFor(source, record.folderId);
        let peak = 0;
        const result = await encryptAndUpload(
          source,
          record.folderId,
          key,
          prepared,
          (fraction) => {
            peak = Math.max(peak, fraction);
            update({ status: peak >= 1 ? "finalizing" : "uploading", progress: peak });
          },
          cancel.signal,
          { resume, ...(journal ? { journal } : {}) },
        );
        applyFile(result.dto);
        update({ status: "done", progress: 1 });
        clearResumeRecord(session.email, fileId);
        void source.dispose?.();
      } catch (err) {
        clearResumeRecord(session.email, fileId);
        if (!cancel.signal.aborted) {
          // The recorded session or row died on the server; the bytes on
          // disk are still good, so start the same file over, once.
          const fresh = await nativeStagedSource(record);
          if (fresh) {
            set({ uploads: get().uploads.filter((u) => u.id !== uploadId) });
            await get().uploadFiles([fresh], record.folderId);
            return;
          }
        }
        update({
          status: "error",
          error: cancel.signal.aborted
            ? "cancelled"
            : err instanceof Error
              ? err.message
              : "upload failed",
        });
      }
    },

    tidyBackupNames: async () => {
      const candidates: Array<{ id: string; tidy: string; name: string }> = [];
      for (const file of get().files.values()) {
        // The trash is left as it lies; a restore brings the file back
        // into reach of a later pass.
        if (!file.sourceId || file.trashed) {
          continue;
        }
        const tidy = tidyBackupName(file.name, file.sourceId);
        if (tidy) {
          candidates.push({ id: file.id, tidy, name: file.name });
        }
      }
      let renamed = 0;
      if (candidates.length === 0) {
        return renamed;
      }
      set({ batch: { done: 0, failed: 0, total: candidates.length, current: "" } });
      try {
        for (const candidate of candidates) {
          const progress = get().batch;
          set({ batch: progress ? { ...progress, current: candidate.name } : null });
          try {
            await get().renameFile(candidate.id, candidate.tidy);
            renamed++;
            const after = get().batch;
            set({ batch: after ? { ...after, done: after.done + 1 } : null });
          } catch {
            const after = get().batch;
            set({ batch: after ? { ...after, failed: after.failed + 1 } : null });
          }
        }
      } finally {
        set({ batch: null });
      }
      return renamed;
    },

    backupAsset: async (file, sourceId) => {
      const destination = await ensureCategoryFolder("Camera Roll");
      // Deferred: the heavy scanners leave their flags unset and the
      // backfill sweeps finish the job from whichever device is open. The
      // library id rides inside the encrypted metadata, so a reinstall
      // rebuilds its ledger from the synced library alone.
      const stored = await storeSource(file, destination, { defer: true, meta: { sourceId } });
      return stored.id;
    },

    saveNewFile: async (file, folderId) => (await storeSource(file, folderId)).id,

    retryFailedReadings: async () => {
      // Through stampOf, so a failure an older build left as the legacy pair
      // alone is counted and retried too.
      const failed = [...get().files.values()].filter(
        (file) => !file.trashed && stampOf(file)?.outcome === "failed",
      );
      if (failed.length === 0) {
        return 0;
      }
      await get().patchFilesMeta(
        failed.map((file) => file.id),
        (file) => {
          const stamp = stampOf(file);
          if (!stamp) {
            return null;
          }
          const { reason: _cleared, ...rest } = stamp;
          const meta: Partial<FileMetadata> = {};
          stampInto(meta, { ...rest, outcome: "retrying", tries: 0 });
          return meta;
        },
      );
      return failed.length;
    },

    importMail: (sources) => {
      const run = mailImports.then(() => importMailNow(sources));
      mailImports = run.catch(() => {});
      return run;
    },

    mailLive: { kind: "off" },
    connectMailbox: async (draft, secret) => {
      const said = await mailWiring.connect(draft, secret);
      return said.ok ? { ok: true } : said;
    },
    retypeMailPassword: async (secret) => {
      const said = await mailWiring.retype(secret);
      return said.ok ? { ok: true } : said;
    },
    disconnectMailbox: () => mailWiring.disconnect(),
    fetchMailNow: () => mailWiring.fetchNow(),
    stopMailFetch: () => mailWiring.stop(),
    fetchOlderMail: () => mailWiring.older(),
    retrySkippedMail: () => mailWiring.retrySkipped(),
    dismissSkippedMail: () => mailWiring.dismissSkipped(),

    // Album edits are metadata rewrites, one sealed write per file in one
    // request; a file already in (or out of) the album is left alone.
    addToAlbum: async (ids, tag) => {
      await get().patchFilesMeta(ids, (file) =>
        file.tags.includes(tag) ? null : { tags: normalizeTags([...file.tags, tag]) },
      );
    },

    removeFromAlbum: async (ids, tag) => {
      await get().patchFilesMeta(ids, (file) =>
        file.tags.includes(tag) ? { tags: file.tags.filter((t) => t !== tag) } : null,
      );
    },

    renameAlbum: async (oldTag, name) => {
      const newTag = albumTag(name);
      if (!newTag || newTag === oldTag) {
        return oldTag;
      }
      const members = [...get().files.values()].filter((f) => f.tags.includes(oldTag));
      await get().patchFilesMeta(
        members.map((f) => f.id),
        (file) => ({ tags: normalizeTags(file.tags.map((t) => (t === oldTag ? newTag : t))) }),
      );
      return newTag;
    },

    deleteAlbum: async (tag) => {
      const members = [...get().files.values()].filter((f) => f.tags.includes(tag));
      await get().patchFilesMeta(
        members.map((f) => f.id),
        (file) => ({ tags: file.tags.filter((t) => t !== tag) }),
      );
    },

    confirmFact: async (id, factId, value) =>
      updateFact(id, factId, (fact) => {
        const confirmed: Fact = { ...fact, confirmed: true };
        // The identity stays as it was even when the value is corrected.
        // An id is derived from the reading a scan produced, so keeping it
        // is what lets a later rescan recognize this fact and be suppressed
        // by it. Re-deriving the id would let the original wrong suggestion
        // come back and sit beside the corrected one.
        if (value !== undefined) {
          if (value !== fact.value) {
            // A corrected value is the owner's statement, not the scan's,
            // and the panel should say so instead of claiming a label read
            // something the document may not even contain.
            confirmed.source = "user";
            confirmed.confidence = 1;
          }
          confirmed.value = value;
        }
        delete confirmed.ambiguous;
        return confirmed;
      }),

    dismissFact: async (id, factId) =>
      updateFact(id, factId, (fact) => ({ ...fact, dismissed: true })),

    resolveFacts: async (id, decisions) => {
      const file = get().files.get(id);
      if (!file) {
        return;
      }
      // One patch for the whole file, however many facts were answered. A
      // bulk decision over a thousand-file upload must cost one write per
      // file, not one per click.
      const confirm = new Set(decisions.confirm ?? []);
      const dismiss = new Set(decisions.dismiss ?? []);
      const facts = settleDisputes(
        file.facts.map((fact) => {
          if (confirm.has(fact.id)) {
            const done: Fact = { ...fact, confirmed: true };
            delete done.ambiguous;
            return done;
          }
          return dismiss.has(fact.id) ? { ...fact, dismissed: true } : fact;
        }),
      );
      await patchFileMeta(id, { facts });
    },

    confirmTrip: async (plan) => {
      await tagTrip(plan.tag, [...plan.exact.keys(), ...plan.weak], "owner");
    },

    undoTrip: async (tag) => {
      const account = get().session?.email;
      if (!account) {
        return 0;
      }
      const live = [...get().files.values()].filter((file) => !file.trashed);
      // The refusal is keyed by the trip as planned now, with its tags
      // still on, and recorded first: an assembly run under way reads it
      // before it reaches this trip, and skips it.
      const plan = (await planTrips(live, Date.now())).find((candidate) => candidate.tag === tag);
      decide(account, "dismissedTrips", plan ? plan.dismissKeys : [tag]);
      // The owner refusing the trip is the owner's own word: every member
      // leaves it, the ones they added as well as the assembler's.
      const ids = live.filter((file) => file.tags.includes(tag)).map((file) => file.id);
      const { done } = await get().patchFilesMeta(ids, (file) =>
        file.tags.includes(tag) ? { tags: file.tags.filter((t) => t !== tag) } : null,
      );
      return done.length;
    },

    addToTrip: async (fileIds, tag) => {
      await tagTrip(tag, fileIds, "owner", { evenIfExcluded: true });
    },

    leaveTrip: async (fileIds, tag) => {
      const account = get().session?.email;
      if (account) {
        // Remembered before the write, so an assembly running meanwhile
        // cannot put the file back.
        decide(
          account,
          "tripExclusions",
          fileIds.map((id) => `${tag}|${id}`),
        );
        decide(account, "ownedTrips", [tag]);
      }
      await get().removeFromAlbum(fileIds, tag);
    },

    assembleTrips: () => {
      // One run at a time: a second caller shares the run in flight.
      assemblyRun ??= assemble().finally(() => {
        assemblyRun = null;
      });
      return assemblyRun;
    },

    factEvidence: async (id) => {
      const file = get().files.get(id);
      if (!file) {
        return [];
      }
      try {
        const bytes = await api.downloadBlob(file.id, "index");
        return decodeIndexPayload(decryptBytes(bytes, file.key)).evidence ?? [];
      } catch {
        // A file stored before facts existed has no index blob to read.
        return [];
      }
    },

    toggleFavorite: async (id) => {
      const file = get().files.get(id);
      if (!file) {
        return;
      }
      // Optimistic flip so the star answers instantly.
      const files = new Map(get().files);
      files.set(id, { ...file, favorite: !file.favorite });
      set({ files });
      try {
        await patchFileMeta(id, { favorite: !file.favorite });
      } catch {
        const rollback = new Map(get().files);
        rollback.set(id, file);
        set({ files: rollback });
      }
    },

    moveFile: async (id, folderId) => {
      const dto = await api.patchFile(id, { folderId });
      applyFile(dto);
    },

    moveFiles: (ids, folderId) =>
      runBatch(
        ids,
        (chunk) => ({ action: "patch", items: chunk.map((id) => ({ id, folderId })) }),
        (id) => get().moveFile(id, folderId),
      ),

    trashFile: async (id) => {
      await api.trashFile(id);
      const files = new Map(get().files);
      const file = files.get(id);
      if (file) {
        files.set(id, { ...file, trashed: true });
        set({ files });
      }
    },

    trashFiles: (ids) =>
      runBatch(
        ids,
        (chunk) => ({ action: "trash", ids: chunk }),
        (id) => get().trashFile(id),
      ),

    restoreFile: async (id) => {
      await api.restoreFile(id);
      await get().refresh();
    },

    restoreFiles: (ids) =>
      runBatch(
        ids,
        (chunk) => ({ action: "restore", ids: chunk }),
        (id) => get().restoreFile(id),
      ),

    patchFilesMeta: (ids, patch) => {
      // Each file's new metadata is sealed once, here, from what this
      // device holds now: one write per file, so nothing races itself.
      const sealed = new Map<string, SecretBox>();
      for (const id of ids) {
        const file = get().files.get(id);
        if (!file) {
          continue;
        }
        const change = patch(file);
        if (change) {
          sealed.set(id, encryptFileMetadata({ ...metadataOf(file), ...change }, file.key));
        }
      }
      return runBatch(
        [...sealed.keys()],
        (chunk) => ({
          action: "patch",
          items: chunk.map((id) => ({ id, encryptedMeta: sealed.get(id)! })),
        }),
        async (id) => {
          const dto = await api.patchFile(id, { encryptedMeta: sealed.get(id)! });
          applyFile(dto);
        },
      );
    },

    deleteForever: async (id) => {
      await api.deleteForever(id);
      const files = new Map(get().files);
      files.delete(id);
      set({ files });
      await get().refreshUsage();
    },

    clearFinishedUploads: () => {
      set({ uploads: get().uploads.filter((u) => u.status !== "done" && u.status !== "error") });
    },

    cancelUploads: () => {
      get().uploadAbort?.abort();
    },

    dismissReveal: () => set({ reveal: null }),

    createFileRequest: async (label, folderId, expiresAt) => {
      const { token } = await api.createFileRequest(
        folderId,
        encryptJson({ label }, masterKey()),
        expiresAt,
      );
      return token;
    },

    /**
     * Files every pending request upload into the vault: unseal the file key
     * with the account key pair, re-wrap it under the master key, accept. The
     * sender's device already computed metadata, thumbnail, and search text.
     */
    ingestRequestUploads: async () => {
      const session = get().session;
      // A vault on this device receives no file requests: nothing to ask.
      if (!session || get().local) {
        return 0;
      }
      const { uploads } = await api.listRequestUploads();
      const revealItems: RevealItem[] = [];
      for (const upload of uploads) {
        try {
          const fileKey = openSealed(upload.sealedKey, session.publicKey, session.privateKey);
          const meta = decryptFileMetadata(upload.encryptedMeta, fileKey);
          const dto = await api.acceptRequestUpload(
            upload.id,
            secretBoxSeal(fileKey, session.masterKey),
            encryptFileMetadata(meta, fileKey),
          );
          applyFile(dto);
          revealItems.push({
            fileId: dto.id,
            name: meta.name,
            category: meta.category ?? "Other",
            folderId: dto.folderId,
            folderName: dto.folderId ? (get().folders.get(dto.folderId)?.name ?? null) : null,
            tags: meta.tags ?? [],
          });
        } catch {
          // Another tab may have filed it first, or the seal does not match;
          // either way this upload stays pending rather than blocking the rest.
        }
      }
      if (revealItems.length > 0) {
        set({ reveal: { items: revealItems, at: Date.now() } });
        await get().refreshUsage();
      }
      return revealItems.length;
    },

    /**
     * Who is waiting on a key. An invitation names nobody until it is
     * claimed; once it is, the owner learns which account took it and
     * decides. Nothing is released by simply being asked.
     */
    refreshPendingClaims: async () => {
      // A vault on this device has no collaborators: nothing to ask.
      if (!get().session || get().local) {
        return;
      }
      const { invites } = await api.listCollabInvites();
      const claims: PendingClaim[] = [];
      for (const invite of invites) {
        if (!invite.claimed || invite.granted || invite.revoked || !invite.claimantEmail) {
          continue;
        }
        claims.push({
          token: invite.token,
          fileId: invite.fileId,
          fileName: get().files.get(invite.fileId)?.name ?? "a document",
          claimantEmail: invite.claimantEmail,
          role: invite.role,
        });
      }
      set({ pendingClaims: claims });
      // Invitations that named their person release without a second
      // trip, to exactly that address; every other claim keeps waiting
      // for the explicit approval. Guarded: approveClaim refreshes the
      // claims again, and the nested pass must not double-grant.
      if (autoReleasing) {
        return;
      }
      autoReleasing = true;
      try {
        for (const claim of claims) {
          if (!autoReleaseMatches(claim.token, claim.claimantEmail)) {
            continue;
          }
          try {
            await get().approveClaim(claim.token);
            forgetAutoRelease(claim.token);
            set({
              autoReleasedNote: `Key released to ${claim.claimantEmail} for ${claim.fileName}.`,
            });
          } catch {
            // The claim stays pending and the manual button still works.
          }
        }
      } finally {
        autoReleasing = false;
      }
    },

    approveClaim: async (token, options) => {
      const { invites } = await api.listCollabInvites();
      const invite = invites.find((i) => i.token === token);
      const file = invite ? get().files.get(invite.fileId) : undefined;
      if (!invite?.claimantPublicKey || !file) {
        throw new Error("this invitation is no longer available");
      }
      // The server names the claimant's key. A key that differs from the
      // one this account released to before is not sealed to until the
      // owner has seen both fingerprints and chosen the new one.
      const email = invite.claimantEmail ?? "";
      if (email && checkPin(email, invite.claimantPublicKey) === "changed" && !options?.trustNewKey) {
        throw new KeyChangedError(
          email,
          publicKeyFingerprint(pinnedKey(email)!),
          publicKeyFingerprint(invite.claimantPublicKey),
        );
      }
      await api.grantCollabInvite(token, sealFileKeyFor(file.key, invite.claimantPublicKey));
      if (email) {
        pinKey(email, invite.claimantPublicKey);
      }
      await get().refreshPendingClaims();
    },

    processFile: async (id, opts) => {
      const file = get().files.get(id);
      if (!file || file.trashed) {
        return null;
      }
      const isImage = file.mime.startsWith("image/");
      const isVideo = file.mime.startsWith("video/");
      const force = opts?.force ?? {};
      const needs: ProcessNeeds = {
        thumb: force.thumb ?? needsThumb(file),
        text: force.text ?? (ocrEnabled() && needsText(file)),
        reread: force.reread ?? owesReread(file),
        meaning: force.meaning ?? (semanticEnabled() && needsClip(file, CLIP_MODEL_VERSION)),
        category: force.category ?? needsCategory(file),
        scenes:
          force.scenes ?? (semanticEnabled() && needsScenes(file, CLIP_MODEL_VERSION, SCENES_VERSION)),
        summary:
          force.summary ?? owesModelReading(file),
      };
      if (
        !needs.thumb &&
        !needs.text &&
        !needs.reread &&
        !needs.meaning &&
        !needs.category &&
        !needs.scenes &&
        !needs.summary
      ) {
        return null;
      }
      const signal = opts?.signal;
      const outcome: ProcessOutcome = {
        previews: 0,
        text: 0,
        meaning: 0,
        tagged: 0,
        facts: 0,
        summaries: 0,
        summaryPaused: 0,
      };
      const meta: Partial<FileMetadata> = {};
      const tags = new Set(file.tags);

      /**
       * The assistant's turn at a text-bearing file: one sentence and a few
       * tags into the metadata, or the honest reason there is none. Every
       * outcome except a pause stamps the model version, so the file is
       * never re-read until the model changes.
       */
      const readSummary = async (current: FileEntry, text: string | undefined) => {
        if (!needs.summary) {
          return;
        }
        const factsWanted = factsEnabled();
        const stamp = (outcome: ReadingStamp["outcome"]) =>
          stampInto(meta, modelStamp({ digest: current.digest, factsWanted, outcome, now: Date.now() }));
        // Whether another device finished these same contents while this one
        // was reading: its stamp, at equal or stronger rank, stands, and this
        // result is dropped instead of written over it.
        const startedWith = stampOf(current)?.at;
        const readElsewhere = () => {
          const latest = get().files.get(current.id);
          const theirs = latest ? stampOf(latest) : undefined;
          return (
            theirs !== undefined &&
            theirs.at !== startedWith &&
            // Only a finished reading stands; another device's failure never
            // outweighs this device's answer.
            theirs.outcome !== "retrying" &&
            theirs.outcome !== "failed" &&
            theirs.digest === current.digest &&
            theirs.rank <= READER_RANK[MODEL_READER]!
          );
        };
        const mail = isEmailRecord(current.name, current.mime);
        if (!text || text.length < (mail ? MIN_MAIL_TEXT : MIN_TEXT)) {
          stamp("short");
          return;
        }
        /** Writes a finished reading: its summary, tags and kind, and the dates and amounts it offers. */
        const keep = (reading: Summary) => {
          stamp("found");
          meta.summary = reading.summary;
          for (const tag of cleanTags(reading.tags, [...tags])) {
            tags.add(tag);
          }
          const scores = modelScores();
          if (reading.mailKind && trustedKind(scores)) {
            // One kind per email: a newer reading replaces the older one.
            for (const tag of [...tags]) {
              if (tag.startsWith("mail:")) {
                tags.delete(tag);
              }
            }
            tags.add(`mail:${reading.mailKind}`);
          }
          // The model's kind may sharpen a bare Documents or Other, never
          // override a category a stronger signal chose.
          const category = meta.category ?? current.category;
          if (reading.kind && (category === "Documents" || category === "Other") && reading.kind !== category) {
            meta.category = reading.kind;
          }
          // A newsletter's dates are offers and sale ends, not the owner's
          // dates; set aside only when the model's "newsletter" is itself
          // measured right nearly always.
          const newsletter = reading.mailKind === "newsletter" && trustedMailKind(scores, "newsletter");
          const proposals = newsletter ? [] : reading.facts;
          if (proposals.length > 0) {
            // Named for the reader that proposed them, and counted without a
            // yes only where that reader's measured accuracy allows (intel/confidence.ts).
            const now = Date.now();
            const fresh = proposals.map((fact) => {
              const read: Fact = { ...fact, digest: current.digest, reader: MODEL_READER };
              const basis = acceptance(read, { scores, siblings: proposals, now });
              return basis === "grounded" ? { ...read, accepted: basis } : read;
            });
            meta.facts = mergeFacts(meta.facts ? asFacts(meta.facts) : current.facts, fresh);
            outcome.facts += fresh.length;
          }
          outcome.summaries = 1;
        };
        const state = lastAssistantState();
        try {
          const reading = await summarize({
            text,
            name: current.name,
            categories: CATEGORIES,
            contextSize: state.state === "available" ? state.contextSize : 4096,
            // What the file brings with it: an email its headers, a stored
            // file the day it was kept, and what its other readers found.
            // What this pass has just read counts as found, so a new upload
            // is read the way every later pass would read it.
            ...readingContext(current, { mail, factsWanted, ...(meta.facts ? { soFar: asFacts(meta.facts) } : {}) }),
            signal,
          });
          if (readElsewhere()) {
            return;
          }
          if (!reading) {
            stamp("unsupported");
            return;
          }
          keep(reading);
        } catch (error) {
          if (signal?.aborted) {
            throw error;
          }
          const verdict = outcomeFor(error);
          if (readElsewhere()) {
            return;
          }
          if (verdict === "paused") {
            outcome.summaryPaused = 1;
          } else if (verdict) {
            stamp(verdict);
          } else {
            // A passing failure (a deadline, a busy model): owed again, but the
            // tries are counted in the synced stamp, so every device together
            // gets three before the reading is final and says why.
            const prior = stampOf(current);
            const tries =
              (prior?.outcome === "retrying" && prior.digest === current.digest ? prior.tries : 0) + 1;
            if (tries >= MAX_TRIES && error instanceof FactsOwed) {
              // The summary was read on every try; only the second call kept
              // failing. The last try keeps the summary and gives up the
              // dates, so the trouble never costs more than it touched.
              keep(error.reading);
              return;
            }
            const cause = error instanceof FactsOwed ? error.cause : error;
            const reason = (cause instanceof Error ? cause.message : String(cause)).slice(0, 120);
            stampInto(
              meta,
              modelStamp({
                digest: current.digest,
                factsWanted,
                outcome: tries >= MAX_TRIES ? "failed" : "retrying",
                tries,
                reason,
                now: Date.now(),
              }),
            );
          }
        }
      };

      /** The text the index blob already holds, so a rewrite keeps it. */
      const keptText = async (current: FileEntry): Promise<string | undefined> => {
        if (current.text !== undefined) {
          return current.text;
        }
        if (!current.hasText || current.inlineText) {
          return undefined;
        }
        try {
          const bytes = await api.downloadBlob(current.id, "index", { timeoutMs: SWEEP_DOWNLOAD_MS });
          return decodeIndexPayload(decryptBytes(bytes, current.key)).text;
        } catch {
          // The rewrite still lands; text warms on demand later.
          return undefined;
        }
      };

      /** Files the labels read off a vector into the tags. */
      const labelFrom = (reading: Awaited<ReturnType<typeof readScenes>>) => {
        if (!reading) {
          return;
        }
        for (const label of reading.labels) {
          tags.add(label);
        }
        meta.scenesVersion = SCENES_VERSION;
      };

      // The original is worth fetching for a preview, a text reading, an
      // image's meaning, or an image's EXIF (which its category reads).
      // What the analyzer every upload goes through is run for.
      const wantsAnalysis = needs.thumb || needs.text || (needs.meaning && isImage) || (needs.category && isImage);
      const wantsOriginal = wantsAnalysis || needs.reread;
      // A video already showing a poster embeds from that poster.
      const wantsPoster = !wantsOriginal && needs.meaning && isVideo && file.hasThumb;

      if (wantsOriginal) {
        // A stale shared entry must read as "refresh and retry", never as
        // a damaged file: marking a co-edited file corrupt poisons the
        // library for everyone. openWithFreshEntry directly, because the
        // shared adapter imports this store.
        const bytes = await openWithFreshEntry(
          file,
          (entry) =>
            downloadAndDecrypt(entry.id, entry.key, entry.digest, { timeoutMs: SWEEP_DOWNLOAD_MS }),
          async () => {
            await get().refresh();
            return get().files.get(id) ?? null;
          },
        );
        if (signal?.aborted) {
          throw new Error("stopped");
        }
        const source = new File([bytes.slice().buffer as ArrayBuffer], file.name, {
          type: file.mime,
          lastModified: file.mtime,
        });
        if (needs.reread) {
          // Text an older text step wrote is read again. A reader that
          // could not run throws: nothing is written, and the pass counts
          // a failed try for this file.
          if (await withAnalysisSlot(() => rereadStored(id, source))) {
            outcome.text = 1;
          }
          if (!wantsAnalysis) {
            const reread = get().files.get(id);
            if (reread && needs.summary) {
              await readSummary(reread, reread.text ?? (await keptText(reread)));
              if (tagsChanged(tags, reread.tags)) {
                meta.tags = normalizeTags([...tags]);
              }
              if (Object.keys(meta).length > 0) {
                await patchFileMeta(id, meta);
              }
            }
            return outcome;
          }
        }
        // The one analyzer every upload goes through, told what this file
        // already holds so nothing is computed twice. The slot serializes
        // the decode with every other analysis; a phone holds one decoded
        // original at a time, no matter who asks.
        const prepared = await withAnalysisSlot(() =>
          analyzeFile(source, signal, undefined, {
            skip: {
              text: !needs.text,
              meaning: !(needs.meaning || needs.scenes),
              facts: !factsEnabled(),
            },
            gateTextByMeaning: true,
          }),
        );
        const current = get().files.get(id);
        if (!current) {
          return null;
        }
        // Another device may have finished the preview while the bytes
        // were downloading; sync will have flipped the flag, and a second
        // write is pure waste.
        if (needs.thumb && prepared.thumbnail && !current.hasThumb) {
          await uploadBlob(id, "thumbnail", encryptBytes(prepared.thumbnail.bytes, current.key));
          meta.width = prepared.thumbnail.width;
          meta.height = prepared.thumbnail.height;
          if (prepared.thumbnail.blur) {
            meta.blur = prepared.thumbnail.blur;
          }
          outcome.previews = 1;
        }
        const readText = needs.text && prepared.text !== undefined;
        const madeClip = (needs.meaning || needs.scenes) && prepared.clip !== undefined;
        const facts = asFacts(prepared.meta.facts);
        if (readText || madeClip || (prepared.evidence?.length ?? 0) > 0) {
          const text = readText ? prepared.text : await keptText(current);
          await uploadBlob(
            id,
            "index",
            encryptBytes(
              encodeIndexPayload({
                text,
                clip: prepared.clip ?? current.clip,
                clips: prepared.clips ?? current.clips,
                ...(prepared.evidence?.length ? { evidence: prepared.evidence } : {}),
              }),
              current.key,
            ),
          );
        }
        if (readText) {
          meta.hasText = true;
          meta.text = undefined;
          // Read with the current text step: it is not owed a second reading.
          if (isPdf(current.name, current.mime) || isEmailRecord(current.name, current.mime)) {
            meta.textEdition = TEXT_EDITION;
          }
          outcome.text = 1;
        } else if (needs.text && prepared.meta.noText) {
          // Read, or judged wordless by its meaning: finished either way,
          // or the file would be re-read on every device, forever.
          meta.noText = true;
        }
        if (madeClip) {
          meta.hasClip = true;
          meta.clipVersion = CLIP_MODEL_VERSION;
          outcome.meaning = 1;
        }
        if (needs.category && current.category === undefined) {
          meta.category = prepared.meta.category;
          for (const tag of prepared.analysis.tags) {
            tags.add(tag);
          }
          outcome.tagged = 1;
        }
        labelFrom(prepared.scenes ?? null);
        if (facts.length > 0) {
          meta.facts = mergeFacts(
            // A day the rules counted on their own word and no longer read asks again.
            withoutStaleRuleWord(current.facts, facts),
            facts.map((fact) => ({ ...fact, digest: current.digest })),
          );
          outcome.facts = facts.length;
        }
        await readSummary(current, readText ? prepared.text : await keptText(current));
        if (tagsChanged(tags, current.tags)) {
          meta.tags = normalizeTags([...tags]);
        }
        if (Object.keys(meta).length > 0) {
          await patchFileMeta(id, meta);
        }
        if (readText) {
          setEntryText(id, prepared.text, false);
        }
        if (madeClip && prepared.clip) {
          setEntryClip(id, prepared.clip, prepared.clips);
        }
        return outcome;
      }

      if (wantsPoster) {
        const bytes = await downloadThumbnail(file.id, file.key, { timeoutMs: SWEEP_DOWNLOAD_MS });
        const clip = await withDeadlineOrThrow(
          embedImage(new Blob([bytes.slice().buffer as ArrayBuffer], { type: "image/jpeg" })),
          SWEEP_READ_MS,
          "meaning embedding",
        );
        if (!clip) {
          return outcome;
        }
        const current = get().files.get(id);
        if (!current) {
          return null;
        }
        const text = await keptText(current);
        await uploadBlob(id, "index", encryptBytes(encodeIndexPayload({ text, clip }), current.key));
        meta.hasClip = true;
        meta.clipVersion = CLIP_MODEL_VERSION;
        outcome.meaning = 1;
        labelFrom(await readScenes(clip));
        if (needs.category && current.category === undefined) {
          const analysis = categorize({ name: current.name, mime: current.mime, mtime: current.mtime });
          meta.category = analysis.category;
          for (const tag of analysis.tags) {
            tags.add(tag);
          }
          outcome.tagged = 1;
        }
        if (tagsChanged(tags, current.tags)) {
          meta.tags = normalizeTags([...tags]);
        }
        await patchFileMeta(id, meta);
        setEntryClip(id, clip);
        return outcome;
      }

      // Nothing to fetch: a category from the name and type, and labels
      // from the vector the index already holds.
      let clip = file.clip;
      if (needs.scenes && !clip && file.hasClip) {
        try {
          const bytes = await api.downloadBlob(file.id, "index", { timeoutMs: SWEEP_DOWNLOAD_MS });
          const payload = decodeIndexPayload(decryptBytes(bytes, file.key));
          clip = payload.clip;
          if (payload.text !== undefined) {
            setEntryText(id, payload.text);
          }
          if (clip) {
            setEntryClip(id, clip, payload.clips);
          }
        } catch {
          // No vector to read; the file stays a candidate for later.
        }
      }
      if (needs.category) {
        const analysis = categorize({ name: file.name, mime: file.mime, mtime: file.mtime, text: file.text });
        meta.category = analysis.category;
        for (const tag of analysis.tags) {
          tags.add(tag);
        }
        outcome.tagged = 1;
      }
      if (needs.scenes && clip) {
        labelFrom(await readScenes(clip));
      }
      await readSummary(file, file.text ?? (await keptText(file)));
      if (tagsChanged(tags, file.tags)) {
        meta.tags = normalizeTags([...tags]);
      }
      if (Object.keys(meta).length > 0) {
        await patchFileMeta(id, meta);
      }
      return outcome;
    },

    loadText: async (id) => {
      const file = get().files.get(id);
      if (!file || file.trashed) {
        return undefined;
      }
      if (file.text !== undefined || !file.hasText || file.inlineText) {
        return file.text;
      }
      try {
        const bytes = await api.downloadBlob(id, "index", { timeoutMs: SWEEP_DOWNLOAD_MS });
        const payload = decodeIndexPayload(decryptBytes(bytes, file.key));
        if (payload.text !== undefined) {
          setEntryText(id, payload.text);
        }
        if (payload.clip) {
          setEntryClip(id, payload.clip, payload.clips);
        }
        return payload.text;
      } catch {
        return undefined;
      }
    },

    removeSummary: async (id) => {
      const file = get().files.get(id);
      if (!file) {
        return;
      }
      // The owner's removal is final: no reader reads this file for a summary again.
      const meta: Partial<FileMetadata> = { summary: undefined };
      stampInto(meta, modelStamp({ digest: file.digest, factsWanted: true, outcome: "user", now: Date.now() }));
      await patchFileMeta(id, meta);
    },

    processLibrary: async (opts) => {
      const counts: ProcessingCounts = {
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
        readingsDeferred: 0,
        readingsStarted: 0,
      };
      // Every pass takes from the per-open budget unless told otherwise, so a
      // button that asks for previews or text cannot start thousands of model
      // readings on a phone.
      let modelBudget = opts?.modelBudget ?? remainingModelReads();
      const candidates = [...get().files.values()]
        .filter(
          (f) =>
            !opts?.skip?.has(f.id) &&
            needsProcessing(f) &&
            (opts?.maxBytes === undefined || !wantsOriginal(f) || f.size <= opts.maxBytes),
        )
        // Smallest first: many quick wins before one large video. Mail comes
        // after, newest first: this week's bill before last year's.
        .sort((a, b) => {
          const ma = a.mail?.date;
          const mb = b.mail?.date;
          if (ma !== undefined || mb !== undefined) {
            return ma === undefined ? -1 : mb === undefined ? 1 : mb - ma;
          }
          return a.size - b.size;
        });
      if (candidates.length === 0) {
        return counts;
      }
      // Stop ends the file in hand too: the signal reaches the analyzer.
      const abort = new AbortController();
      let stopped = false;
      const stop = () => {
        stopped = true;
        abort.abort();
      };
      const halted = () => stopped || opts?.stop?.() === true;
      get().beginActivity({
        kind: "processing",
        title: "Filling in",
        done: 0,
        total: candidates.length,
        failed: 0,
        stop,
      });
      let done = 0;
      await boundedRun(candidates, analysisLanes(), async (file) => {
        if (halted()) {
          return;
        }
        get().updateActivity({ current: file.name });
        // A model reading spends the budget when it starts; once it is spent,
        // a file still gets everything else and stays owed the reading. Such
        // a file is not marked as tried, so a later pass, in this session or
        // the next open, takes it up.
        let deferred = false;
        if (owesModelReading(file)) {
          if (modelBudget > 0) {
            modelBudget--;
            counts.readingsStarted! += 1;
          } else {
            deferred = true;
            counts.readingsDeferred! += 1;
          }
        }
        if (!deferred) {
          opts?.skip?.add(file.id);
        }
        try {
          const outcome = await get().processFile(file.id, {
            signal: abort.signal,
            ...(deferred ? { force: { summary: false } } : {}),
          });
          if (outcome) {
            counts.files++;
            counts.previews += outcome.previews;
            counts.text += outcome.text;
            counts.meaning += outcome.meaning;
            counts.tagged += outcome.tagged;
            counts.facts += outcome.facts;
            counts.summaries += outcome.summaries;
            counts.summaryPaused += outcome.summaryPaused;
          }
          if (!deferred) {
            opts?.onOutcome?.(file.id, true);
          }
        } catch {
          if (abort.signal.aborted) {
            return;
          }
          // One unreadable file never stops the pass, but it is
          // remembered, so this device stops paying for it.
          counts.failed.push(file.name);
          opts?.onOutcome?.(file.id, false);
        } finally {
          done++;
          get().updateActivity({ done, failed: counts.failed.length });
        }
      });
      counts.stopped = halted();
      if (opts?.modelBudget === undefined) {
        spendModelReads(counts.readingsStarted!);
      }
      // Whatever did not finish, including files cut off mid-flight, is
      // still owed; the summary's total must match the running count.
      counts.remaining = candidates.length - counts.files - counts.failed.length;
      const said = describeProcessing(counts);
      get().finishActivity("processing", said.title, said.detail);
      return counts;
    },

    // The single-file actions are the pass over one file, told what to redo.
    recognizeFile: async (id) => {
      const outcome = await get().processFile(id, { force: { text: true } });
      return (outcome?.text ?? 0) > 0;
    },

    rereadText: async (id, bytes) => {
      const file = get().files.get(id);
      if (!file || !staleText(file) || rereadTried.has(id)) {
        return false;
      }
      try {
        const source = new File([bytes.slice().buffer as ArrayBuffer], file.name, { type: file.mime, lastModified: file.mtime });
        return await withAnalysisSlot(() => rereadStored(id, source));
      } catch {
        // Opening a file never fails for this. The file stays owed; it is
        // not tried again in this session, and the next session's opening
        // tries once more.
        rereadTried.add(id);
        return false;
      }
    },

    /**
     * Reads dates out of a library that was stored before this existed.
     *
     * Facts come from text the vault already holds, so nothing is downloaded
     * for anything indexed earlier: the sweep is arithmetic over decrypted
     * metadata and the per-file index blob. Without it the feature appears
     * broken on an existing library, because only new uploads would ever be
     * read, which is the whole reason it is not optional.
     */
    scanLibraryForFacts: async (opts) => {
      const candidates = [...get().files.values()].filter(
        (file) =>
          !file.trashed &&
          !opts?.skip?.has(file.id) &&
          // Untouched by a human: nothing confirmed, nothing dismissed. A
          // file whose facts are all unanswered is fair game for a rescan,
          // which is what lets a reader improvement reach documents that
          // were read badly the first time.
          file.facts.every((fact) => !ownerDecided(fact)) &&
          (file.hasText || file.text !== undefined),
      );
      let found = 0;
      if (candidates.length === 0) {
        return found;
      }
      // Narrates through the bell like the main pass; a pass that found
      // nothing leaves no entry, or every app open would say so.
      let stopAsked = false;
      get().beginActivity({
        kind: "processing",
        title: "Reading dates",
        done: 0,
        total: candidates.length,
        failed: 0,
        stop: () => {
          stopAsked = true;
        },
      });
      for (let i = 0; i < candidates.length; i++) {
        if (stopAsked || opts?.stop?.()) {
          break;
        }
        const file = candidates[i]!;
        get().updateActivity({ done: i, current: file.name });
        opts?.skip?.add(file.id);
        try {
          // Whatever is already in memory, else the file's own index blob.
          let text = get().files.get(file.id)?.text;
          if (text === undefined) {
            const bytes = await api.downloadBlob(file.id, "index", {
              timeoutMs: SWEEP_DOWNLOAD_MS,
            });
            text = decodeIndexPayload(decryptBytes(bytes, file.key)).text;
          }
          if (!text) {
            opts?.onOutcome?.(file.id, true);
            continue;
          }
          const scanned = await scanForFacts({
            name: file.name,
            mime: file.mime,
            text,
            ...(file.mail && file.mail.date > 0 ? { writtenAt: file.mail.date } : {}),
          });
          const current = get().files.get(file.id);
          if (!current) {
            opts?.onOutcome?.(file.id, true);
            continue;
          }
          // A stored line the rules no longer read (its label now means the
          // date needs no reminder) goes, and a day the rules counted on
          // their own word and no longer read asks again; everything else
          // is folded as before.
          const held = withoutStaleRuleWord(withoutUnreadLines(current.facts, scanned.facts), scanned.facts);
          if (scanned.facts.length === 0 && held.length === current.facts.length) {
            opts?.onOutcome?.(file.id, true);
            continue;
          }
          const merged = mergeFacts(
            held,
            scanned.facts.map((fact) => ({ ...fact, digest: current.digest })),
          );
          if (JSON.stringify(merged) === JSON.stringify(current.facts)) {
            // Nothing new: writing the same facts again would only sync a
            // change that is not one, and a sync is what schedules a pass.
            opts?.onOutcome?.(file.id, true);
            continue;
          }
          const known = new Set(current.facts.map((fact) => fact.id));
          if (!merged.some((fact) => !known.has(fact.id))) {
            // Only less than before: the file's evidence is untouched, and
            // nothing was found to announce.
            await patchFileMeta(file.id, { facts: merged });
            opts?.onOutcome?.(file.id, true);
            continue;
          }
          await uploadBlob(
            file.id,
            "index",
            encryptBytes(
              encodeIndexPayload({
                text,
                clip: current.clip,
                clips: current.clips,
                evidence: scanned.evidence,
              }),
              current.key,
            ),
          );
          // Merged rather than replaced: the sweep now revisits files whose
          // facts are all unanswered, and a rescan folding into what exists
          // is what lets a better reader supersede a worse reading without
          // duplicating what it merely re-found.
          await patchFileMeta(file.id, { facts: merged });
          found++;
          opts?.onOutcome?.(file.id, true);
        } catch {
          // One unreadable file never stops the sweep.
          opts?.onOutcome?.(file.id, false);
        }
      }
      if (found > 0) {
        get().finishActivity(
          "processing",
          `Found dates in ${found} file${found === 1 ? "" : "s"}`,
          "Confirm them from the file's details",
        );
      } else {
        set({ activity: { ...get().activity, job: null } });
      }
      return found;
    },

    embedFile: async (id) => {
      const file = get().files.get(id);
      if (!file || !(file.mime.startsWith("image/") || file.mime.startsWith("video/"))) {
        return false;
      }
      const outcome = await get().processFile(id, { force: { meaning: true } });
      return (outcome?.meaning ?? 0) > 0;
    },

    backfillThumbnail: async (id) => {
      const file = get().files.get(id);
      if (!file || file.hasThumb) {
        return false;
      }
      const outcome = await get().processFile(id, { force: { thumb: true } });
      return (outcome?.previews ?? 0) > 0;
    },

    /**
     * Brings a previous version's content back. The server swaps ciphertext
     * pointers; this client merges metadata so the file keeps its current
     * name and tags while size, times, and search text match the restored
     * bytes. The displaced content becomes a version, so this is undoable.
     */
    restoreVersion: async (id, generation) => {
      const file = get().files.get(id);
      if (!file) {
        throw new Error("file not found");
      }
      const { versions } = await api.listVersions(id);
      const target = versions.find((v) => v.generation === generation);
      if (!target) {
        throw new Error("version not found");
      }
      const versionMeta = decryptFileMetadata(target.encryptedMeta, file.key);
      const merged = mergeRestoredMeta(metadataOf(file), versionMeta);
      const dto = await api.restoreVersion(id, generation, encryptFileMetadata(merged, file.key));
      applyFile(dto);
      await get().refreshUsage();
    },

    /**
     * Warms the client-side search index: fetches and decrypts the index
     * blob of every file that advertises one, a few at a time, and then
     * quietly migrates legacy rows (inline text) to the split format so old
     * libraries converge on small sync rows.
     */
    warmSearchIndex: async () => {
      if (get().indexWarm) {
        return;
      }
      const candidates = [...get().files.values()].filter(
        (f) =>
          !f.trashed &&
          ((f.hasText && !f.inlineText && f.text === undefined) ||
            (f.hasClip && f.clip === undefined)),
      );
      if (candidates.length > 0) {
        const total = candidates.length;
        set({ indexWarm: { done: 0, total } });
        let pending: IndexReading[] = [];
        let done = 0;
        const read = (file: FileEntry, bytes: Uint8Array) => {
          const payload = decodeIndexPayload(decryptBytes(bytes, file.key));
          pending.push({ id: file.id, text: payload.text, clip: payload.clip, clips: payload.clips });
        };
        // Batched downloads first: one request per INDEX_APPLY_BATCH files.
        // Files a batch could not cover (an older server without the route,
        // a failed request, or files the answer left out) fall through to
        // per-file downloads.
        let perFile = candidates;
        if (get().indexBatch !== "unsupported") {
          const groups: FileEntry[][] = [];
          for (let i = 0; i < candidates.length; i += INDEX_APPLY_BATCH) {
            groups.push(candidates.slice(i, i + INDEX_APPLY_BATCH));
          }
          const leftover: FileEntry[] = [];
          await boundedRun(groups, 3, async (group) => {
            if (get().indexBatch === "unsupported") {
              leftover.push(...group);
              return;
            }
            try {
              const blobs = await api.downloadIndexBatch(group.map((file) => file.id));
              let answered = 0;
              for (const file of group) {
                const bytes = blobs.get(file.id);
                if (!bytes) {
                  // Left out: no index there, or past the server's byte
                  // budget for one answer. Its own download settles which.
                  leftover.push(file);
                  continue;
                }
                answered++;
                try {
                  read(file, bytes);
                } catch {
                  // An unreadable index never blocks the rest.
                }
              }
              done += answered;
              const batch = pending;
              pending = [];
              applyIndexReadings(batch, { done, total });
            } catch (error) {
              if (error instanceof ApiError && error.status === 404) {
                set({ indexBatch: "unsupported" });
              }
              leftover.push(...group);
            }
          });
          perFile = leftover;
        }
        await boundedRun(perFile, 3, async (file) => {
          try {
            read(file, await api.downloadBlob(file.id, "index"));
          } catch {
            // A missing index never blocks the rest; search simply skips it.
          }
          done++;
          if (pending.length >= INDEX_APPLY_BATCH) {
            const batch = pending;
            pending = [];
            applyIndexReadings(batch, { done, total });
          }
        });
        if (pending.length > 0) {
          applyIndexReadings(pending, null);
        } else {
          set({ indexWarm: null });
        }
      }

      // Legacy migration trickle, bounded per session.
      const legacy = [...get().files.values()]
        .filter((f) => !f.trashed && f.inlineText && f.text !== undefined)
        .slice(0, 150);
      await boundedRun(legacy, 2, async (file) => {
        try {
          await uploadBlob(
            file.id,
            "index",
            encryptBytes(
              encodeIndexPayload({ text: file.text!, clip: file.clip, clips: file.clips }),
              file.key,
            ),
          );
          const meta = { ...metadataOf({ ...file, inlineText: false }), hasText: true };
          const dto = await api.patchFile(file.id, {
            encryptedMeta: encryptFileMetadata(meta, file.key),
          });
          applyFile(dto);
          setEntryText(file.id, file.text, false);
        } catch {
          // Migration is best-effort; the legacy row keeps working as-is.
        }
      });
    },
  };

  // Every processing pass, whoever starts it, records the file it has in
  // hand and whether it failed, so the file's folder can show that work is
  // happening inside it (and where something went wrong).
  const process = state.processFile;
  const toggled = (set_: ReadonlySet<string>, id: string, on: boolean) => {
    const next = new Set(set_);
    if (on) {
      next.add(id);
    } else {
      next.delete(id);
    }
    return next;
  };
  state.processFile = async (id, opts) => {
    set({ working: toggled(get().working, id, true) });
    try {
      const outcome = await process(id, opts);
      if (get().workFailed.has(id)) {
        set({ workFailed: toggled(get().workFailed, id, false) });
      }
      return outcome;
    } catch (err) {
      if (!opts?.signal?.aborted) {
        set({ workFailed: toggled(get().workFailed, id, true) });
      }
      throw err;
    } finally {
      set({ working: toggled(get().working, id, false) });
    }
  };
  return state;
});
