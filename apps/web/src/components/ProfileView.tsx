import { useEffect, useRef, useState } from "react";
import {
  disableHandoff,
  enableHandoff,
  handoffEnabled,
  handoffSupported,
  reconnectHandoff,
} from "../handoff";
import {
  backupAvailable,
  forgetBackupFailures,
  loadPolicy,
  requestBackupAccess,
  runBackup,
  savePolicy,
  type BackupPolicy,
  type BackupProgress,
  type BackupWindow,
} from "../backup";
import { resetBackupLedger } from "../backupledger";
import { assistantState, describeAssistantState, type AssistantState } from "../intel/assistant";
import {
  NEEDS_SERVER,
  PACK_TITLES,
  connectSentence,
  defaultDeviceLabel,
  downloadPack,
  followConnect,
  loginKeyFor,
  packDisplayName,
  packReadySentence,
  type ConnectJobHooks,
} from "../local";
import { notificationsEnabled, setNotificationsEnabled } from "../notifications";
import { settingsEvents, SETTINGS_APPLIED_EVENT } from "../settingsync";
import { IntegrityError, downloadAndDecrypt } from "../transfer";
import {
  checkStoredFiles,
  describeStorageCheck,
  describeVerify,
  smallestFirst,
  verifyFiles,
  type FileVerdict,
  type VerifyProgress,
  type VerifyResult,
} from "../verify";
import { pendingDerivatives, useStore } from "../store";
import {
  autoBackfillEnabled,
  runBackfill,
  scheduleBackfill,
  setAutoBackfillEnabled,
  stopBackfill,
} from "../backfill";
import { CLIP_MODEL_VERSION } from "../intel/semantic";
import { SCENES_VERSION } from "../intel/scenes";
import { describeProcessing } from "../activity";
import { SweepMemory, type SweepKind } from "../sweepmemory";
import { publicKeyFingerprint } from "@engramer/crypto";
import { api, type ConnectStatus, type PackName, type PackStatus } from "../api";
import { changePassword } from "../changepassword";
import { IDLE_LOCK_CHOICES, idleLockMinutes, setIdleLockMinutes } from "../idlelock";
import { emailsOutsideWindow, readingWindowMonths, setReadingWindowMonths } from "../intel/reading";
import { useSyncedSetting } from "../usesyncedsetting";
import { homeCity, openOn, setHomeCity, setOpenOn } from "../timelineprefs";
import { homeCityGuess } from "../intel/agenda";
import { revealRecoveryKey, rotateRecoveryKey } from "../recoverykey";
import { RecoveryKeyModal } from "./RecoveryKeyModal";
import { formatBytes } from "../format";
import { ACCENTS, type ThemeMode } from "../theme";
import {
  clearNativeUnlock,
  deviceUnlockSupported,
  enrollDeviceUnlock,
  enrollNativeUnlock,
  hasDeviceUnlock,
} from "../unlock";
import {
  nativeShell,
  nativeFilesProviderAvailable,
  nativeNotificationPermission,
  nativeServerUrlSet,
  nativeUnlockAvailable,
  pickFolder,
  watchedAdd,
  watchedFolders,
  watchedRemove,
} from "../native";
import { isHandheld } from "../analysisslot";
import {
  folderName,
  setWatchMode,
  syncWatchedNow,
  watchMode,
  type WatchMode,
} from "../watchfolders";
import { diagEntries, diagText, onDiag } from "../diag";
import { AdminBody } from "./AdminPanel";
import { Button, buttonVariants } from "./ui/button";
import { ProfileMail } from "./ProfileMail";
import {
  ClockGlyph,
  KeyGlyph,
  LockGlyph,
  MoonGlyph,
  PlaneGlyph,
  ScanTextGlyph,
  SparkGlyph,
  SunGlyph,
} from "./Icon";

type UnlockState = "checking" | "on" | "available" | "native" | "unsupported";

/**
 * One page for the whole account: identity, storage, security, preferences,
 * this device, and (for operators) server administration. Everything here
 * reuses the same state the sidebar controls use, so the two never disagree.
 */
export function ProfileView(props: {
  ocrOn: boolean;
  onToggleOcr: () => void;
  semanticOn: boolean;
  onToggleSemantic: () => void;
  factsOn: boolean;
  onToggleFacts: () => void;
  assembleTripsOn: boolean;
  onToggleAssembleTrips: () => void;
  entitiesOn: boolean;
  onToggleEntities: () => void;
  assistantOn: boolean;
  onToggleAssistant: () => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
  accent: string;
  onAccent: (id: string) => void;
  onOpenTwoFactor: () => void;
  onLock: () => void;
  onSignOut: () => void;
  onToast: (message: string) => void;
}) {
  const store = useStore();
  // The vault lives on this device: the backend's word on its packs and size.
  const local = store.local;
  const [unlockState, setUnlockState] = useState<UnlockState>("checking");
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [enrolling, setEnrolling] = useState(false);
  const [shell] = useState(() => nativeShell());
  // null hides the row entirely (no shared keychain on this platform).
  const [handoffOn, setHandoffOn] = useState<boolean | null>(null);
  // Which system drive this shell registers, named the way its Finder
  // or Files app names it; null while unknown or unavailable.
  const [driveWord, setDriveWord] = useState<"files" | "finder" | null>(null);
  // Where this deployment hosts its Mac app; the row shows only in a
  // plain desktop browser, where getting the app is a sensible ask.
  const [macAppUrl, setMacAppUrl] = useState<string | null>(null);
  // Probed fresh on every open: a downloading model becomes ready without
  // any event, and the row must say what is true now.
  const [assistant, setAssistant] = useState<AssistantState | null>(null);
  const [notifyOn, setNotifyOn] = useState(() => notificationsEnabled());
  const [notifyPermission, setNotifyPermission] = useState<"granted" | "denied" | "prompt" | null>(null);
  useEffect(() => {
    let live = true;
    void nativeNotificationPermission().then((state) => {
      if (live) {
        setNotifyPermission(state);
      }
    });
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    void assistantState({ refresh: true }).then((state) => {
      if (live) {
        setAssistant(state);
      }
    });
    return () => {
      live = false;
    };
  }, []);
  const [reconnectNote, setReconnectNote] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [backupOk, setBackupOk] = useState(false);
  const [policy, setPolicy] = useState<BackupPolicy>(() => loadPolicy());
  const [backupRun, setBackupRun] = useState<BackupProgress | null>(null);
  const [changingPassword, setChangingPassword] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [delConfirm, setDelConfirm] = useState("");
  const [delPassword, setDelPassword] = useState("");
  const [delCode, setDelCode] = useState("");
  const [delBusy, setDelBusy] = useState(false);
  const [delError, setDelError] = useState<string | null>(null);
  const [pwCurrent, setPwCurrent] = useState("");
  const [pwNext, setPwNext] = useState("");
  const [pwConfirm, setPwConfirm] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);
  // Recovery-key view/rotate: a password check, then a one-time display.
  const [recoveryAction, setRecoveryAction] = useState<"view" | "rotate" | null>(null);
  const [rkPassword, setRkPassword] = useState("");
  const [rkBusy, setRkBusy] = useState(false);
  const [rkError, setRkError] = useState<string | null>(null);
  const [shownRecoveryKey, setShownRecoveryKey] = useState<{ key: string; rotated: boolean } | null>(
    null,
  );
  useEffect(() => {
    void handoffSupported().then((supported) => {
      if (supported) {
        setHandoffOn(handoffEnabled(store.session?.email ?? ""));
      }
    });
    void backupAvailable().then(setBackupOk);
    void nativeFilesProviderAvailable().then((ok) => {
      if (ok) {
        setDriveWord(isHandheld() ? "files" : "finder");
      }
    });
    if (!nativeShell() && !isHandheld()) {
      void api
        .registration()
        .then((info) => setMacAppUrl(info.macAppUrl ?? null))
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const updatePolicy = (patch: Partial<BackupPolicy>) => {
    const next = { ...policy, ...patch };
    setPolicy(next);
    savePolicy(next);
    return next;
  };

  const backupAbort = useRef<{ aborted: boolean } | null>(null);
  // The reset question is asked in place: the iOS shell never renders
  // window.confirm.
  const [resetArmed, setResetArmed] = useState(false);

  // Settings applied from another device change the knobs this view holds
  // in state; re-read them so what is shown is what is true.
  useEffect(() => {
    const refresh = () => {
      setPolicy(loadPolicy());
      setAutoFill(autoBackfillEnabled());
    };
    settingsEvents.addEventListener(SETTINGS_APPLIED_EVENT, refresh);
    return () => settingsEvents.removeEventListener(SETTINGS_APPLIED_EVENT, refresh);
  }, []);

  const startBackup = async (next: BackupPolicy) => {
    const status = await requestBackupAccess();
    if (status !== "authorized") {
      props.onToast(
        status === "limited"
          ? "Full library access is needed for automatic backup. Grant it in Settings."
          : "Photo access was declined. You can grant it in Settings.",
      );
      updatePolicy({ enabled: false });
      return;
    }
    props.onToast("Backing up your photos…");
    // Asking by hand means "try everything": exports this device had
    // given up on get their budget back.
    forgetBackupFailures(store.session?.email ?? "");
    backupAbort.current = { aborted: false };
    const result = await runBackup(next, setBackupRun, backupAbort.current);
    backupAbort.current = null;
    setBackupRun(null);
    if (!result) {
      props.onToast("A backup pass is already running.");
      return;
    }
    props.onToast(
      result.failed > 0
        ? `Backed up ${result.done}; ${result.failed} could not be read.`
        : result.done > 0
          ? `Backed up ${result.done} ${result.done === 1 ? "item" : "items"}.`
          : "Everything is already backed up.",
    );
    // Backup ships photos with their heavy scanners deferred; catch up
    // now, while the app is open and the uploads are done.
    void runBackfill();
  };
  // The same shell crate runs on Macs and iPhones; the words should say
  // which device is talking. WKWebView reports iPhone/iPad in the agent.
  const [phoneShell] = useState(() => nativeShell() && /iPhone|iPad/i.test(navigator.userAgent));

  useEffect(() => {
    void api
      .user()
      .then((account) => setNameDraft(account.displayName ?? ""))
      .catch(() => {});
  }, []);
  // The feature packs of a vault on this device, as the backend reports
  // them; refreshed after every download or removal.
  const [packs, setPacks] = useState<Record<string, PackStatus> | null>(null);
  const [packBusy, setPackBusy] = useState<PackName | null>(null);
  const refreshPacks = () => {
    void api
      .localPacks()
      .then((answer) => setPacks(answer.packs))
      .catch(() => {});
  };
  useEffect(() => {
    if (local) {
      refreshPacks();
    }
  }, [local]);
  const packHooks = {
    begin: (job: Parameters<typeof store.beginActivity>[0]) => store.beginActivity(job),
    update: (patch: Parameters<typeof store.updateActivity>[0]) => store.updateActivity(patch),
    end: (entry: { kind: "downloading"; title: string; detail?: string }) =>
      store.finishActivity(entry.kind, entry.title, entry.detail),
  };
  const installPack = async (name: PackName) => {
    setPackBusy(name);
    try {
      await downloadPack(name, packHooks);
      props.onToast(packReadySentence(name));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "The download did not finish.");
    } finally {
      setPackBusy(null);
      refreshPacks();
      void store.refreshUsage();
    }
  };
  const removePack = async (name: PackName) => {
    setPackBusy(name);
    try {
      await api.localPackRemove(name);
      props.onToast(`Removed ${PACK_TITLES[name]} from this device.`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "Could not remove the pack.");
    } finally {
      setPackBusy(null);
      refreshPacks();
      void store.refreshUsage();
    }
  };
  // Connecting this vault to a server: the backend copies it there and
  // reports each step; the card follows and offers the switch once the
  // copy is verified. The passphrase is checked here and turned into the
  // login key a sign-in there would send; it never leaves this device.
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectStatus, setConnectStatus] = useState<ConnectStatus | null>(null);
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connectForm, setConnectForm] = useState({
    server: "",
    email: "",
    passphrase: "",
    create: true,
    invite: "",
  });
  const refreshConnect = () => {
    void api
      .localConnect()
      .then(setConnectStatus)
      .catch(() => {});
  };
  useEffect(() => {
    if (local) {
      refreshConnect();
    }
  }, [local]);
  // A copy started elsewhere (another tab, an earlier visit to Profile)
  // is followed from here too, so Stop and the sentence stay live.
  useEffect(() => {
    if (!connectStatus?.running) {
      return;
    }
    const timer = setInterval(refreshConnect, 1500);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectStatus?.running]);
  const connectHooks: ConnectJobHooks = {
    begin: (job) => store.beginActivity(job),
    update: (patch) => store.updateActivity(patch),
    end: (entry) => store.finishActivity(entry.kind, entry.title, entry.detail),
    status: setConnectStatus,
  };
  const forgetConnect = async () => {
    try {
      setConnectStatus(await api.localConnectForget());
      setConnectOpen(true);
    } catch {
      props.onToast("Could not forget the copy.");
    }
  };
  // The dialog opens with the server and address of the copy it would
  // continue, so a return visit to Profile does not start from blank fields.
  const openConnect = () => {
    setConnectForm((form) => ({
      ...form,
      server: form.server || connectStatus?.server || "",
      email: form.email || connectStatus?.email || "",
    }));
    setConnectOpen(true);
  };
  const startConnect = async () => {
    setConnectError(null);
    setConnectBusy(true);
    let loginKey: string;
    try {
      const { keyAttributes } = await api.keyAttributes();
      loginKey = loginKeyFor(connectForm.passphrase, keyAttributes);
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : "Could not check the passphrase.");
      setConnectBusy(false);
      return;
    }
    setConnectOpen(false);
    // The passphrase served its one purpose; the field does not keep it.
    setConnectForm((form) => ({ ...form, passphrase: "" }));
    const invite = connectForm.invite.trim();
    try {
      const status = await followConnect(
        {
          server: connectForm.server.trim(),
          email: connectForm.email.trim(),
          loginKey,
          create: connectForm.create,
          ...(connectForm.create && invite ? { inviteToken: invite } : {}),
        },
        connectHooks,
      );
      setConnectStatus(status);
      props.onToast(`Verified on ${status.host ?? "the server"}. Switch when you are ready.`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "The copy did not finish.");
      refreshConnect();
    } finally {
      setConnectBusy(false);
    }
  };
  const stopConnect = async () => {
    try {
      setConnectStatus(await api.localConnectCancel());
    } catch {
      props.onToast("Could not stop the copy.");
    }
  };
  const switchToServer = async () => {
    const server = connectStatus?.server;
    if (!server) {
      return;
    }
    try {
      // The shell confirms, turns off the drive for this vault and opens
      // the server; the vault stays on disk until it is removed.
      await nativeServerUrlSet(server);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "Could not switch to the server.");
    }
  };
  const [watched, setWatched] = useState<string[]>([]);
  const [modes, setModes] = useState<Record<string, WatchMode>>({});
  const [verifying, setVerifying] = useState(false);
  const [verifyProgress, setVerifyProgress] = useState<VerifyProgress | null>(null);
  const [verifySummary, setVerifySummary] = useState<string | null>(null);
  const [verifyProblems, setVerifyProblems] = useState<VerifyResult["problems"]>([]);
  const verifyAbort = useRef<AbortController | null>(null);
  // Named on the button, because the cost is the thing worth knowing first.
  const totalToCheck = [...store.files.values()]
    .filter((file) => !file.trashed)
    .reduce((sum, file) => sum + file.size, 0);

  const runStorageCheck = async () => {
    const controller = new AbortController();
    verifyAbort.current = controller;
    setVerifying(true);
    setVerifySummary(null);
    setVerifyProblems([]);
    const files = smallestFirst(
      [...store.files.values()]
        .filter((file) => !file.trashed)
        .map((file) => ({ id: file.id, name: file.name, size: file.size, digest: file.digest })),
    );
    try {
      const result = await checkStoredFiles(files, {
        signal: controller.signal,
        onProgress: setVerifyProgress,
      });
      setVerifyProblems(
        result.problems.map((p) => ({ ...p, verdict: p.verdict as unknown as FileVerdict })),
      );
      setVerifySummary(describeStorageCheck(result, controller.signal.aborted));
    } catch {
      setVerifySummary("The check could not finish; try again on a steadier connection.");
    } finally {
      setVerifying(false);
      setVerifyProgress(null);
      verifyAbort.current = null;
    }
  };

  // What each derivative sweep still has to do, by the sweeps' own
  // predicates, so these numbers are exactly the remaining work. The
  // second count excludes kinds whose switch is off: that is what the
  // automatic sweeps will actually take up, and it is what the summary
  // line answers for.
  const pending = pendingDerivatives(store.files, CLIP_MODEL_VERSION, {
    scenesVersion: SCENES_VERSION,
    readings: { factsWanted: props.factsOn, now: Date.now(), windowMonths: readingWindowMonths() },
  });
  const autoPending = pendingDerivatives(store.files, CLIP_MODEL_VERSION, {
    ocr: props.ocrOn,
    semantic: props.semanticOn,
    scenesVersion: SCENES_VERSION,
  });
  // The pass in hand, as the bell shows it: one object, one truth.
  const processing = store.activity.job?.kind === "processing" ? store.activity.job : null;
  const [autoFill, setAutoFill] = useState(autoBackfillEnabled);
  /**
   * Asking for a pass by hand means "try again", including the files
   * this device gave up on: the persisted record is what keeps the
   * automatic passes quiet, and it must never trap a file forever.
   */
  const retryEverything = (kind: SweepKind) => {
    const email = store.session?.email;
    if (email) {
      new SweepMemory(email, kind).forgetAll();
    }
  };
  // One stop covers a hand-run pass and the automatic one alike: the
  // button that started the work is the button that ends it, and the
  // job's own Stop (the bell's) ends the file in hand too.
  const indexStop = useRef(false);
  const stopIndexing = () => {
    indexStop.current = true;
    stopBackfill();
    store.activity.job?.stop?.();
  };
  const indexStopProbe = () => indexStop.current;

  // Files with nothing to check against: stored before digests existed, or
  // renamed while a metadata patch still dropped the digest.
  const digestless = (() => {
    const files = [...store.files.values()].filter((f) => !f.trashed && !f.digest);
    return { count: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0) };
  })();

  /**
   * Reads each digest-less file back and records a checksum for what it
   * holds now. Deliberately named recording rather than verifying: it gives
   * every later check something to compare against, and it cannot know what
   * these files held before today. That honesty is why it is a button and
   * not something that happens quietly.
   */
  const runBackfill = async () => {
    const controller = new AbortController();
    verifyAbort.current = controller;
    setVerifying(true);
    setVerifySummary(null);
    setVerifyProblems([]);
    const files = smallestFirst(
      [...store.files.values()]
        .filter((file) => !file.trashed && !file.digest)
        .map((file) => ({ id: file.id, name: file.name, size: file.size })),
    );
    let recorded = 0;
    let failed = 0;
    const bytesTotal = files.reduce((sum, file) => sum + file.size, 0);
    let bytesDone = 0;
    try {
      for (let i = 0; i < files.length; i++) {
        if (controller.signal.aborted) {
          break;
        }
        const file = files[i]!;
        setVerifyProgress({
          done: i,
          total: files.length,
          current: file.name,
          currentBytes: file.size,
          bytesDone,
          bytesTotal,
        });
        try {
          const entry = store.files.get(file.id)!;
          const bytes = await downloadAndDecrypt(entry.id, entry.key);
          await store.recordDigest(file.id, bytes);
          recorded++;
        } catch {
          failed++;
        }
        bytesDone += file.size;
      }
      setVerifySummary(
        `${controller.signal.aborted ? "Stopped. " : ""}Recorded checksums for ${recorded} file${
          recorded === 1 ? "" : "s"
        }${failed > 0 ? `; ${failed} could not be read` : ""}. Future checks can now verify them.`,
      );
    } finally {
      setVerifying(false);
      setVerifyProgress(null);
      verifyAbort.current = null;
    }
  };

  const runVerify = async () => {
    const controller = new AbortController();
    verifyAbort.current = controller;
    setVerifying(true);
    setVerifySummary(null);
    setVerifyProblems([]);
    const files = smallestFirst(
      [...store.files.values()]
        .filter((file) => !file.trashed)
        .map((file) => ({ id: file.id, name: file.name, size: file.size, digest: file.digest })),
    );
    try {
      const result = await verifyFiles(
        files,
        async (file) => {
          const entry = store.files.get(file.id)!;
          try {
            return await downloadAndDecrypt(entry.id, entry.key, entry.digest);
          } catch (err) {
            // The bytes came back; it is the digest that disagreed. Judge it
            // here rather than counting it as unreadable.
            if (err instanceof IntegrityError) {
              return err.bytes;
            }
            throw err;
          }
        },
        {
          signal: controller.signal,
          onProgress: setVerifyProgress,
          onVerdict: (file, verdict) => {
            if (verdict === "damaged") {
              store.markCorrupt(file.id);
            } else if (verdict === "ok") {
              store.markVerified(file.id);
            }
          },
        },
      );
      setVerifyProblems(result.problems);
      setVerifySummary(describeVerify(result, controller.signal.aborted));
    } catch {
      setVerifySummary("The check could not finish; try again on a steadier connection.");
    } finally {
      setVerifying(false);
      setVerifyProgress(null);
      verifyAbort.current = null;
    }
  };
  const [showDiag, setShowDiag] = useState(false);
  const [diagLines, setDiagLines] = useState(() => [...diagEntries()]);

  useEffect(() => {
    if (!showDiag) {
      return;
    }
    setDiagLines([...diagEntries()]);
    return onDiag(() => setDiagLines([...diagEntries()]));
  }, [showDiag]);

  useEffect(() => {
    if (shell) {
      void watchedFolders().then((paths) => {
        setWatched(paths);
        setModes(Object.fromEntries(paths.map((path) => [path, watchMode(path)])));
      });
    }
  }, [shell]);

  const addWatchedFolder = async () => {
    const path = await pickFolder();
    if (!path) {
      return;
    }
    try {
      setWatched(await watchedAdd(path));
      props.onToast("Folder is being watched. New files there upload automatically.");
      void syncWatchedNow();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "could not watch that folder");
    }
  };

  useEffect(() => {
    if (hasDeviceUnlock()) {
      setUnlockState("on");
      return;
    }
    void (async () => {
      if (await nativeUnlockAvailable()) {
        setUnlockState("native");
      } else {
        setUnlockState((await deviceUnlockSupported()) ? "available" : "unsupported");
      }
    })();
  }, []);

  const email = store.session?.email ?? "";
  const usage = store.usage;
  const usagePercent = usage ? Math.min(100, (usage.usedBytes / usage.quotaBytes) * 100) : 0;

  const setUpUnlock = async () => {
    const session = store.session;
    if (!session) {
      return;
    }
    setEnrolling(true);
    const viaShell = unlockState === "native";
    const result = viaShell ? await enrollNativeUnlock(session) : await enrollDeviceUnlock(session);
    setEnrolling(false);
    if (result === "enrolled") {
      setUnlockState("on");
      props.onToast("Device unlock is on. Next launch, one touch opens the vault.");
    } else if (result === "cancelled") {
      props.onToast("Setup cancelled. You can try again any time.");
    } else {
      setUnlockState("unsupported");
      props.onToast(
        viaShell ? "The Keychain refused to store the unlock secret." : "This device could not create a vault passkey.",
      );
    }
  };

  const turnOffUnlock = () => {
    clearNativeUnlock();
    void (async () =>
      setUnlockState(
        (await nativeUnlockAvailable())
          ? "native"
          : (await deviceUnlockSupported())
            ? "available"
            : "unsupported",
      ))();
    props.onToast("Device unlock is off. Your password unlocks the vault from now on.");
  };

  const submitRecoveryAction = async () => {
    if (!recoveryAction) {
      return;
    }
    setRkError(null);
    setRkBusy(true);
    try {
      const key =
        recoveryAction === "view"
          ? await revealRecoveryKey(rkPassword, { api })
          : await rotateRecoveryKey(rkPassword, { api });
      setShownRecoveryKey({ key, rotated: recoveryAction === "rotate" });
      setRecoveryAction(null);
      setRkPassword("");
    } catch {
      // A wrong password fails locally at the master-key open.
      setRkError("That password is not correct.");
    } finally {
      setRkBusy(false);
    }
  };

  const [idleMinutes, setIdleMinutes] = useState(() => idleLockMinutes());
  const [windowMonths, refreshWindowMonths] = useSyncedSetting(readingWindowMonths);
  const [home, refreshHome] = useSyncedSetting(homeCity);
  const [opensOn, refreshOpensOn] = useSyncedSetting(openOn);
  // What the Timeline uses when no home city is set, shown as the field's hint.
  const [homeGuess, setHomeGuess] = useState<string | undefined>();
  useEffect(() => {
    let stale = false;
    void homeCityGuess([...store.files.values()]).then((city) => {
      if (!stale) {
        setHomeGuess(city);
      }
    });
    return () => {
      stale = true;
    };
  }, [store.files]);
  useEffect(() => {
    // Another device's choice arrives through the synced settings.
    const refresh = () => setIdleMinutes(idleLockMinutes());
    settingsEvents.addEventListener(SETTINGS_APPLIED_EVENT, refresh);
    return () => settingsEvents.removeEventListener(SETTINGS_APPLIED_EVENT, refresh);
  }, []);

  const [signingOutEverywhere, setSigningOutEverywhere] = useState(false);
  const signOutEverywhere = async () => {
    setSigningOutEverywhere(true);
    try {
      await store.signOutEverywhere();
      props.onToast("Every other device has been signed out. This one stays in.");
    } catch {
      props.onToast("Could not reach the server to sign other devices out. Try again.");
    } finally {
      setSigningOutEverywhere(false);
    }
  };

  const submitPasswordChange = async () => {
    if (pwNext.length < 10) {
      setPwError("Use at least 10 characters; this password protects your keys.");
      return;
    }
    if (pwNext !== pwConfirm) {
      setPwError("The new passwords do not match.");
      return;
    }
    setPwError(null);
    setPwBusy(true);
    try {
      // The renewed token goes everywhere a sign-in would put it, so this
      // tab's reload record and its unlock record survive the epoch bump.
      await changePassword(pwCurrent, pwNext, { api, setAuthToken: store.adoptToken });
      setChangingPassword(false);
      setPwCurrent("");
      setPwNext("");
      setPwConfirm("");
      props.onToast("Password changed. Your other devices have been signed out.");
    } catch (err) {
      // A wrong current password fails locally at the master-key open, or
      // the server rejects the digest; both surface here.
      setPwError(
        err instanceof Error && /password/i.test(err.message)
          ? "That current password is not correct."
          : "Could not change the password. Check your current password and try again.",
      );
    } finally {
      setPwBusy(false);
    }
  };

  // On this device the header shows the saved label, not the draft being
  // typed below it; the store refreshes the label after a save.
  const shownName = local ? store.displayName?.trim() || defaultDeviceLabel() : email;

  return (
    <div className="profile">
      <section className="profile-card profile-head">
        <div className="profile-avatar">{(shownName[0] ?? "?").toUpperCase()}</div>
        <div className="profile-id">
          <h2>{shownName}</h2>
          <div className="profile-sub">
            {store.isAdmin ? "Administrator · " : ""}
            {local ? `Vault on this device · ${formatBytes(local.vault.bytes)} on disk` : "End-to-end encrypted vault"}
          </div>
          {local && !phoneShell && (
            <div className="profile-sub">{local.vault.directory.replace(/^\/Users\/[^/]+\//, "~/")}</div>
          )}
          {shell && !local && (
            <div className="profile-sub">
              Server: <b>{location.host}</b> · sign out to switch
            </div>
          )}
        </div>
        <div className="profile-head-actions">
          {unlockState === "on" && (
            <Button variant="secondary" title="Touch ID or your passkey reopens the vault" onClick={props.onLock}>
              <LockGlyph size={14} /> Lock
            </Button>
          )}
          <Button
            variant="secondary"
            title={`Full sign-out: removes device unlock; ${local ? "passphrase" : "password"} required next time`}
            onClick={props.onSignOut}
          >
            Sign out
          </Button>
          {!local && (
            <Button
              variant="secondary"
              title="Every other device and browser is signed out now; this one stays in"
              disabled={signingOutEverywhere}
              onClick={() => void signOutEverywhere()}
            >
              {signingOutEverywhere ? <span className="spinner" /> : null}
              Sign out everywhere
            </Button>
          )}
        </div>
      </section>

      <section className="profile-card">
        <h3>Your name</h3>
        <p className="profile-note">
          {local
            ? "The name this device shows for its vault. It becomes the name people you share documents with see once the vault is connected to a server."
            : "Shown to people you share a document with while you edit it together. Leave it empty and they see your email address instead. Only people invited to a document you are both in can see this."}
        </p>
        <div className="profile-row">
          <input
            type="text"
            maxLength={64}
            placeholder="Your name"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
          />
          <Button
            variant="secondary"
            disabled={savingName}
            onClick={() => {
              setSavingName(true);
              void api
                .setDisplayName(nameDraft.trim() || null)
                .then(() => {
                  props.onToast(local ? "Saved. This is the name this device shows." : "Saved. This is what collaborators will see.");
                  // The header and the sidebar read the store's copy.
                  return store.refreshUsage();
                })
                .catch(() => props.onToast("Could not save that name."))
                .finally(() => setSavingName(false));
            }}
          >
            Save
          </Button>
        </div>
      </section>

      {usage && (
        <section className="profile-card">
          <h3>Storage</h3>
          <div className="profile-row">
            <div className="profile-row-main">
              <b>
                {local
                  ? `Used on this device: ${formatBytes(usage.usedBytes)}`
                  : `${formatBytes(usage.usedBytes)} of ${formatBytes(usage.quotaBytes)}`}
              </b>
              <div className="profile-row-sub">
                {local
                  ? "Everything is encrypted before it is written to this device."
                  : "Everything is encrypted before it leaves a device."}
              </div>
            </div>
          </div>
          {!local && (
            <div className="meter profile-meter">
              <div style={{ width: `${usagePercent}%` }} />
            </div>
          )}
          {shell && (
            <div className="profile-row">
              <div className="profile-row-main">
                <b>
                  Offline files: {store.offline.filter((e) => e.pinned).length} · Cache:{" "}
                  {formatBytes(store.offline.filter((e) => !e.pinned).reduce((sum, e) => sum + e.bytes, 0))}
                </b>
                <div className="profile-row-sub">
                  Files kept offline stay until you remove them; the cache is what opens and
                  playback left behind, reclaimed on its own when space is needed.
                </div>
              </div>
              <Button
                variant="secondary"
                onClick={() => {
                  void store.clearOfflineCache().then((freed) =>
                    props.onToast(
                      freed > 0 ? `Cleared ${formatBytes(freed)} of cached files.` : "The cache is already empty.",
                    ),
                  );
                }}
              >
                Clear cache
              </Button>
            </div>
          )}
        </section>
      )}

      <section className="profile-card">
        <h3>Security</h3>
        {!local && (
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Password</b>
            <div className="profile-row-sub">
              Changing it re-wraps your keys on this device and signs your other devices out. Your
              files and recovery key stay the same.
            </div>
          </div>
          <Button variant="secondary" onClick={() => setChangingPassword(true)}>
            <KeyGlyph size={13} /> Change
          </Button>
        </div>
        )}
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Two-factor authentication</b>
            <div className="profile-row-sub">
              {local
                ? `Time-based codes protect sign-in on a server; here the passphrase alone opens the vault (${NEEDS_SERVER}).`
                : "Time-based codes protect sign-in; your vault keys never depend on them."}
            </div>
          </div>
          <Button variant="secondary" disabled={local !== null} onClick={props.onOpenTwoFactor}>
            <KeyGlyph size={13} /> Manage
          </Button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>{local ? "Delete this vault" : "Delete account"}</b>
            <div className="profile-row-sub">
              {local
                ? "Removes the vault from this device, for good: the database, every file and the keys. Download anything you want to keep first."
                : "Removes your account and every file in it from the server, for good. Download anything you want to keep first."}
            </div>
          </div>
          <Button variant="destructive" onClick={() => setDeletingAccount(true)}>
            Delete…
          </Button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Device unlock</b>
            <div className="profile-row-sub">
              {unlockState === "on"
                ? phoneShell
                  ? "On for this device: Face ID opens the vault."
                  : "On for this device: Touch ID or a passkey opens the vault."
                : unlockState === "native"
                  ? phoneShell
                    ? "Skip typing the password: Face ID guards the vault through this device's keychain."
                    : "Skip typing the password: Touch ID guards the vault through the Mac's Keychain."
                  : unlockState === "available"
                    ? "Skip typing the password: unlock with Touch ID or a passkey."
                    : unlockState === "unsupported"
                      ? shell
                        ? "Not available on this device yet."
                        : "Not available in this browser. Safari, Chrome, and the apps support it."
                      : "Checking this device…"}
            </div>
          </div>
          {unlockState === "on" ? (
            <Button variant="secondary" onClick={turnOffUnlock}>
              Turn off
            </Button>
          ) : unlockState === "available" || unlockState === "native" ? (
            <Button disabled={enrolling} onClick={() => void setUpUnlock()}>
              {enrolling ? "Waiting…" : "Set up"}
            </Button>
          ) : null}
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Lock after inactivity</b>
            <div className="profile-row-sub">
              A quiet spell locks the vault the way the Lock button does; device unlock or the
              {local ? " passphrase" : " password"} reopens it.{" "}
              {local ? "The choice is kept with this vault." : "The choice follows your account to every device."}
            </div>
          </div>
          <select
            aria-label="Lock after inactivity"
            value={idleMinutes}
            onChange={(e) => {
              const minutes = Number(e.target.value);
              setIdleLockMinutes(minutes);
              setIdleMinutes(minutes);
            }}
          >
            {IDLE_LOCK_CHOICES.map((choice) => (
              <option key={choice.minutes} value={choice.minutes}>
                {choice.label}
              </option>
            ))}
          </select>
        </div>
        {store.session && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Your key fingerprint</b>
              <div className="profile-row-sub">
                {local
                  ? "Once this vault is connected to a server, this is shown beside your address when someone releases a document to you. Read it to them over a call or in person: if it matches what they see, the key they were given is yours."
                  : "When someone releases a document to you, this is shown beside your address. Read it to them over a call or in person: if it matches what they see, the key the server gave them is yours."}
              </div>
              <div className="profile-row-sub mono">{publicKeyFingerprint(store.session.publicKey)}</div>
            </div>
          </div>
        )}
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Recovery key</b>
            <div className="profile-row-sub">
              {local
                ? `Kept with this vault for the day it is connected to a server; on this device the passphrase is the only way in. Show it again after a passphrase check (rotating ${NEEDS_SERVER}).`
                : "The way back into this account if the password is lost. Show it again after a password check, or rotate it: rotating invalidates the old key at once."}
            </div>
          </div>
          <div className="profile-row-actions">
            <Button
              variant="secondary"
              onClick={() => {
                setRkError(null);
                setRkPassword("");
                setRecoveryAction("view");
              }}
            >
              Show
            </Button>
            <Button
              variant="secondary"
              disabled={local !== null}
              onClick={() => {
                setRkError(null);
                setRkPassword("");
                setRecoveryAction("rotate");
              }}
            >
              Rotate
            </Button>
          </div>
        </div>
      </section>

      <section className="profile-card">
        <h3>Preferences</h3>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Appearance</b>
            <div className="profile-row-sub">Theme and accent apply to this device.</div>
          </div>
          <div className="profile-appearance">
            <Button variant="secondary" onClick={props.onToggleTheme}>
              {props.theme === "dark" ? <MoonGlyph size={13} /> : <SunGlyph size={13} />}
              {props.theme === "dark" ? " Night" : " Day"}
            </Button>
            <div className="profile-accents">
              {ACCENTS.map((a) => (
                <button
                  key={a.id}
                  className={`accent-dot${props.accent === a.id ? " on" : ""}`}
                  title={`${a.label} theme`}
                  style={{ background: `linear-gradient(135deg, ${a.from}, ${a.to})` }}
                  onClick={() => props.onAccent(a.id)}
                />
              ))}
            </div>
          </div>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>
              <ScanTextGlyph size={13} /> Read text in images
            </b>
            <div className="profile-row-sub">
              On-device text recognition makes screenshots and scans searchable.
            </div>
          </div>
          <button
            className="profile-switch"
            role="switch"
            aria-checked={props.ocrOn}
            onClick={props.onToggleOcr}
          >
            <span className={`switch${props.ocrOn ? " on" : ""}`} />
          </button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>
              <SparkGlyph size={13} /> Find media by meaning
            </b>
            <div className="profile-row-sub">
              A small on-device model makes photos and videos findable by what is in them; nothing
              leaves this device.
            </div>
          </div>
          <button
            className="profile-switch"
            role="switch"
            aria-checked={props.semanticOn}
            onClick={props.onToggleSemantic}
          >
            <span className={`switch${props.semanticOn ? " on" : ""}`} />
          </button>
        </div>

        <div className="profile-row">
          <div className="profile-row-main">
            <b>
              <ClockGlyph size={13} /> Read dates in documents
            </b>
            <div className="profile-row-sub">
              Finds expiry dates, amounts due and reference numbers in what you store, and tells
              you before they matter. Everything is read on this device. Dates stated as data
              (booking emails, barcodes, invites, a passport's code lines) count at once; anything
              else waits for your yes. Reference numbers are kept as their last four digits.
            </div>
          </div>
          <button
            className="profile-switch"
            role="switch"
            aria-checked={props.factsOn}
            onClick={props.onToggleFacts}
          >
            <span className={`switch${props.factsOn ? " on" : ""}`} />
          </button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>
              <PlaneGlyph size={13} /> Assemble trips automatically
            </b>
            <div className="profile-row-sub">
              When booking data shows a journey, its flights, stays and bookings are grouped as a
              trip on their own. Anything less certain is offered for a yes, and every trip can be
              undone with Not a trip.
            </div>
          </div>
          <button
            className="profile-switch"
            role="switch"
            aria-checked={props.assembleTripsOn}
            onClick={props.onToggleAssembleTrips}
          >
            <span className={`switch${props.assembleTripsOn ? " on" : ""}`} />
          </button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Home city</b>
            <div className="profile-row-sub">
              Used for the Timeline's sky, the time on the poster and the now line. Read from your
              flights unless you set it.
            </div>
          </div>
          <input
            key={home ?? ""}
            aria-label="Home city"
            defaultValue={home ?? ""}
            placeholder={homeGuess ?? ""}
            onBlur={(e) => {
              setHomeCity(e.target.value);
              refreshHome();
            }}
          />
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Open on</b>
            <div className="profile-row-sub">Where the app opens.</div>
          </div>
          <select
            aria-label="Where the app opens"
            value={opensOn}
            onChange={(e) => {
              setOpenOn(e.target.value === "files" ? "files" : "timeline");
              refreshOpensOn();
            }}
          >
            <option value="timeline">Timeline</option>
            <option value="files">Files</option>
          </select>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Mail the assistant reads</b>
            <div className="profile-row-sub">
              The on-device assistant reads email from the last {windowMonths} months for summaries
              and dates. Older mail stays kept and searchable, and the booking data in it is still
              read.
              {(() => {
                const outside = emailsOutsideWindow(store.files.values(), windowMonths, Date.now());
                return outside > 0
                  ? ` ${outside} older email${outside === 1 ? " is" : "s are"} kept, not read by the assistant.`
                  : "";
              })()}
            </div>
          </div>
          <select
            aria-label="Months of mail the assistant reads"
            value={windowMonths}
            onChange={(e) => {
              const months = Number(e.target.value);
              setReadingWindowMonths(months);
              refreshWindowMonths();
            }}
          >
            {[3, 6, 9, 12].map((months) => (
              <option key={months} value={months}>
                {months} months
              </option>
            ))}
          </select>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>
              <SparkGlyph size={13} /> Find connections
            </b>
            <div className="profile-row-sub">
              Lets a small on-device model find the names and places your documents mention, so
              files that share no printed reference can still be offered together, a booking and
              its hotel as one trip. Runs only when you ask,{" "}
              {local
                ? "uses the on-device intelligence pack,"
                : "downloads about 180MB from this server the first time,"}{" "}
              and nothing it finds is stored or sent anywhere.
            </div>
          </div>
          <button
            className="profile-switch"
            role="switch"
            aria-checked={props.entitiesOn}
            onClick={props.onToggleEntities}
          >
            <span className={`switch${props.entitiesOn ? " on" : ""}`} />
          </button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>
              <SparkGlyph size={13} /> On-device assistant
            </b>
            <div className="profile-row-sub">
              Reads a search written in plain words, such as receipts from last december, and
              turns it into the filters search already understands; the words as typed stay one
              click away. Uses Apple's model on this device, in the Mac and iPhone apps on macOS
              26 and iOS 26; nothing leaves the device.
            </div>
          </div>
          <button
            className="profile-switch"
            role="switch"
            aria-checked={props.assistantOn}
            onClick={props.onToggleAssistant}
          >
            <span className={`switch${props.assistantOn ? " on" : ""}`} />
          </button>
        </div>
      </section>

      {shell && (
        <section className="profile-card">
          <h3>Watched folders</h3>
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Automatic uploads</b>
              <div className="profile-row-sub">
                New files in these folders upload themselves, encrypted, with subfolders
                preserved. One-way: nothing is ever deleted, and a file whose name and size
                already exist in the vault is skipped.
              </div>
            </div>
            <Button onClick={() => void addWatchedFolder()}>
              Add folder
            </Button>
          </div>
          {watched.map((path) => (
            <div key={path} className="profile-row">
              <div className="profile-row-main">
                <b className="watched-path">{path}</b>
                <div className="watch-modes">
                  <button
                    className={`sheet-tab${modes[path] !== "mirrored" ? " active" : ""}`}
                    onClick={() => {
                      setWatchMode(path, "sorted");
                      setModes({ ...modes, [path]: "sorted" });
                      props.onToast("New arrivals will be sorted by kind and tagged with the folder name.");
                    }}
                  >
                    Sort by kind
                  </button>
                  <button
                    className={`sheet-tab${modes[path] === "mirrored" ? " active" : ""}`}
                    onClick={() => {
                      setWatchMode(path, "mirrored");
                      setModes({ ...modes, [path]: "mirrored" });
                      props.onToast(`New arrivals will go into a "${folderName(path)}" folder.`);
                    }}
                  >
                    Keep the folder
                  </button>
                </div>
                <div className="profile-note">
                  {modes[path] === "mirrored"
                    ? `Files land in a "${folderName(path)}" folder, subfolders and all.`
                    : `Files are filed by what they are, tagged "${folderName(path)}" so you can find them.`}
                </div>
              </div>
              <Button
                variant="secondary"
                onClick={() =>
                  void watchedRemove(path).then((rest) => {
                    setWatched(rest);
                    props.onToast("Folder is no longer watched; nothing was deleted.");
                  })
                }
              >
                Stop watching
              </Button>
            </div>
          ))}
        </section>
      )}

      {/* Beside the watched folders: both bring files in by themselves. */}
      <ProfileMail />

      <section className="profile-card">
        <h3>This device</h3>
        {!local && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Office editor and intelligence</b>
              <div className="profile-row-sub">
                The office editor and on-device intelligence run on this device. The app fetches
                them from your server the first time you use them and keeps a copy here.
              </div>
            </div>
          </div>
        )}
        {local &&
          (["office", "intelligence"] as PackName[]).map((name) => {
            const status = packs?.[name];
            const title = packDisplayName(name);
            const busy = packBusy === name || status?.state === "downloading";
            return (
              <div className="profile-row" key={name}>
                <div className="profile-row-main">
                  <b>{title}</b>
                  <div className="profile-row-sub">
                    {!status
                      ? "Checking…"
                      : status.state === "installed"
                        ? `Installed: ${formatBytes(status.installedBytes)} on this device.`
                        : status.state === "downloading"
                          ? `Downloading: ${formatBytes(status.downloadedBytes)} of ${formatBytes(status.archiveBytes)}. The bell shows its progress.`
                          : `${formatBytes(status.archiveBytes)} to download, ${formatBytes(status.installedBytes)} once installed. One download from the release host; nothing about your vault leaves this device.${status.error ? ` Last attempt: ${status.error}.` : ""}`}
                  </div>
                </div>
                {status && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void (status.state === "installed" ? removePack(name) : installPack(name))}
                  >
                    {status.state === "installed" ? "Remove" : busy ? "Downloading…" : "Download"}
                  </Button>
                )}
              </div>
            );
          })}
        {local && packs && Object.values(packs).some((status) => status.state === "missing") && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Download everything now</b>
              <div className="profile-row-sub">
                Every pack this device is missing, one after the other, so it is complete before you
                go offline.
              </div>
            </div>
            <Button
              variant="secondary"
              disabled={packBusy !== null}
              onClick={() =>
                void (async () => {
                  for (const name of ["office", "intelligence"] as PackName[]) {
                    if (packs[name]?.state === "missing") {
                      await installPack(name);
                    }
                  }
                })()
              }
            >
              Download all
            </Button>
          </div>
        )}
        {local && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Connect a server</b>
              <div className="profile-row-sub">
                {connectStatus?.step
                  ? connectSentence(connectStatus)
                  : "Copies this vault to a server as it is stored here: encrypted, with its keys wrapped. The server never sees your passphrase. Once the server has read every file back, one button switches this app to it; the vault stays on this device until you remove it."}
              </div>
            </div>
            {connectStatus?.running ? (
              <Button variant="secondary" onClick={() => void stopConnect()}>
                Stop
              </Button>
            ) : connectStatus?.step === "done" && !connectStatus.stale ? (
              <Button onClick={() => void switchToServer()}>Switch to {connectStatus.host ?? "the server"}</Button>
            ) : (
              <div className="profile-row-actions">
                {connectStatus?.step === "failed" && (
                  <Button variant="ghost" disabled={connectBusy} onClick={() => void forgetConnect()}>
                    Start over
                  </Button>
                )}
                <Button variant="secondary" disabled={connectBusy} onClick={openConnect}>
                  {connectBusy
                    ? "Checking…"
                    : connectStatus?.step === "failed" || connectStatus?.step === "done"
                      ? "Connect again…"
                      : "Connect…"}
                </Button>
              </div>
            )}
          </div>
        )}
        {shell && !local && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Server</b>
              <div className="profile-row-sub">
                This app is connected to <b>{location.host}</b>. To use a different server, sign
                out and choose Change under the sign-in form.
              </div>
            </div>
          </div>
        )}
        <div className="profile-row">
          <div className="profile-row-main">
            <b>
              <SparkGlyph size={13} /> On-device assistant
            </b>
            <div className="profile-row-sub">
              {assistant ? describeAssistantState(assistant) : "Checking…"}
            </div>
          </div>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Notifications</b>
            <div className="profile-row-sub">
              A date approaching or past reaches you here even when the app is not in front,
              once per document; the bell in the toolbar holds everything that needs attention.
              {notifyPermission === "granted"
                ? " This device allows them."
                : notifyPermission === "denied"
                  ? " This device has them turned off in its system settings."
                  : notifyPermission === "prompt"
                    ? " This device will be asked the first time there is something to say."
                    : ""}
            </div>
          </div>
          <button
            className="profile-switch"
            role="switch"
            aria-checked={notifyOn}
            onClick={() => {
              const next = !notifyOn;
              setNotificationsEnabled(next);
              setNotifyOn(next);
            }}
          >
            <span className={`switch${notifyOn ? " on" : ""}`} />
          </button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Resync library</b>
            <div className="profile-row-sub">
              {local
                ? "Rebuilds the listing from the vault on this device; fixes a listing that looks stale."
                : "Rebuilds this device's encrypted cache from the server; fixes a listing that looks stale."}
            </div>
          </div>
          <Button
            variant="secondary"
            onClick={() => {
              props.onToast("Resyncing your library…");
              void store
                .resyncLibrary()
                .then(() => props.onToast("Library resynced."))
                .catch(() => props.onToast("Resync failed; check the connection."));
            }}
          >
            Resync
          </Button>
        </div>
        {macAppUrl !== null && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Get the Mac app</b>
              <div className="profile-row-sub">
                Your vault as a drive in Finder's sidebar: files fetched as you open them,
                shared straight from a right-click, everything encrypted on your devices as
                always. A notarized app; download, drag to Applications, done.
              </div>
            </div>
            <a className={buttonVariants({ variant: "secondary" })} href={macAppUrl}>
              Download
            </a>
          </div>
        )}
        {handoffOn !== null && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Extensions on this device</b>
              <div className="profile-row-sub">
                {local ? "The drive works while Engram Store is open. " : ""}
                {driveWord === "finder"
                  ? "Shows your vault as a drive in Finder's sidebar, with files fetched as " +
                    "you open them. "
                  : "Turns on sharing into the vault from any app, and shows your vault in " +
                    "the Files app as a drive. "}
                Your vault key is stored behind the device passcode, on this device only, never
                in iCloud. It stays through a lock; signing out removes it.
              </div>
            </div>
            <Button
              variant="secondary"
              onClick={() => {
                const session = store.session;
                if (!session) {
                  return;
                }
                if (handoffOn) {
                  void disableHandoff(session.email).then(() => {
                    setHandoffOn(false);
                    props.onToast("Extensions are off. The stored key was removed.");
                  });
                } else {
                  void enableHandoff(session)
                    .then(() => {
                      setHandoffOn(true);
                      props.onToast("Extensions can use this vault now.");
                    })
                    .catch(() => props.onToast("The Keychain refused to store the record."));
                }
              }}
            >
              {handoffOn ? "Turn off" : "Turn on"}
            </Button>
          </div>
        )}
        {handoffOn === true && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Extension connection</b>
              <div className="profile-row-sub">
                {reconnectNote ??
                  (driveWord === "finder"
                    ? "Rewrites the stored key and checks it reads back the way the Finder " +
                      "drive asks for it."
                    : "Rewrites the stored key and checks it reads back the way the Share " +
                      "sheet and the Files app ask for it.")}
              </div>
            </div>
            <Button
              variant="secondary"
              disabled={reconnecting}
              onClick={() => {
                const session = store.session;
                if (!session) {
                  return;
                }
                setReconnecting(true);
                setReconnectNote(null);
                void reconnectHandoff(session)
                  .then((probe) => {
                    if (probe.state === "found") {
                      setReconnectNote(
                        "Connected. If the Files app still asks you to connect, pull down to refresh there.",
                      );
                    } else if (probe.state === "missing") {
                      setReconnectNote(
                        "The key was stored but did not read back. Turn Extensions off and on, then reconnect.",
                      );
                    } else {
                      setReconnectNote(`The Keychain refused the lookup (${probe.detail}).`);
                    }
                  })
                  .catch(() => setReconnectNote("The Keychain refused to store the record."))
                  .finally(() => setReconnecting(false));
              }}
            >
              {reconnecting ? "Checking…" : "Reconnect"}
            </Button>
          </div>
        )}
        {store.liveFeed !== "off" && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Live updates</b>
              <div className="profile-row-sub">
                {store.liveFeed === "live"
                  ? local
                    ? "Connected. The drive learns about changes within seconds while the app is open."
                    : "Connected. Changes from your other devices reach the drive within " +
                      "seconds, even while this window is closed. Turning Extensions off " +
                      "ends it."
                  : store.liveFeed === "connecting"
                    ? "Reaching the server's change feed. Until it connects, the drive " +
                      "refreshes on the regular sync cycle."
                    : "This server does not offer the change feed, so the drive refreshes " +
                      "on the regular sync cycle instead."}
              </div>
            </div>
          </div>
        )}
        {backupOk && (
          <div className="profile-row profile-row-stack">
            <div className="profile-row-main">
              <b>Automatic photo backup</b>
              <div className="profile-row-sub">
                Backs up your photos and videos to the vault, each one encrypted on this device
                before it leaves. Turning this on asks for access to your whole photo library.
                Backup runs while the app is open; iOS decides when it may also run in the
                background, so keep the app open now and then to catch up.
              </div>
              {policy.enabled && (
                <div className="backup-knobs">
                  <label>
                    Back up
                    <select
                      value={policy.window}
                      onChange={(e) => {
                        const window = e.target.value as BackupWindow;
                        updatePolicy(
                          window === "today"
                            ? { window, windowAnchorMs: new Date().setHours(0, 0, 0, 0) }
                            : { window },
                        );
                      }}
                    >
                      <option value="all">All photos</option>
                      <option value="today">From today on</option>
                      <option value="30d">Last 30 days</option>
                      <option value="90d">Last 90 days</option>
                    </select>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={policy.wifiOnly}
                      onChange={(e) => updatePolicy({ wifiOnly: e.target.checked })}
                    />
                    Wi-Fi only
                  </label>
                  {policy.wifiOnly && store.backupHold === "wifi" && (
                    <div className="profile-row-sub">Waiting for Wi-Fi to back up.</div>
                  )}
                  {store.backupHold === "shell-videos" && (
                    <div className="profile-row-sub">
                      Videos wait for an updated app to back up safely; photos continue.
                    </div>
                  )}
                  <label>
                    <input
                      type="checkbox"
                      checked={policy.includeVideos}
                      onChange={(e) => updatePolicy({ includeVideos: e.target.checked })}
                    />
                    Include videos
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={policy.includeScreenshots}
                      onChange={(e) => updatePolicy({ includeScreenshots: e.target.checked })}
                    />
                    Include screenshots
                  </label>
                  {resetArmed ? (
                    <div className="profile-row-sub">
                      Backup remembers every photo it ever uploaded, even ones you later deleted.
                      Clearing that history makes photos you deleted forever upload again on the
                      next pass; anything in the Trash can simply be restored instead.
                      <div className="profile-head-actions">
                        <Button
                          variant="secondary"
                          onClick={() => {
                            resetBackupLedger(store.session?.email ?? "");
                            forgetBackupFailures(store.session?.email ?? "");
                            setResetArmed(false);
                            props.onToast("Backup history cleared.");
                          }}
                        >
                          Clear history
                        </Button>
                        <Button variant="ghost" onClick={() => setResetArmed(false)}>
                          Keep it
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button variant="ghost" onClick={() => setResetArmed(true)}>
                      Reset backup history
                    </Button>
                  )}
                </div>
              )}
              {backupRun && (
                <div className="profile-row-sub">
                  Backing up {backupRun.done} of {backupRun.total}
                  {backupRun.failed > 0 ? ` (${backupRun.failed} failed)` : ""}
                  {backupRun.skipped > 0 ? ` (${backupRun.skipped} set aside)` : ""}…
                </div>
              )}
            </div>
            <div className="profile-head-actions">
              {policy.enabled ? (
                <>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      if (backupRun) {
                        if (backupAbort.current) {
                          backupAbort.current.aborted = true;
                        }
                        return;
                      }
                      void startBackup(policy);
                    }}
                  >
                    {backupRun ? "Stop" : "Back up now"}
                  </Button>
                  <Button variant="ghost" onClick={() => updatePolicy({ enabled: false })}>
                    Turn off
                  </Button>
                </>
              ) : (
                <Button onClick={() => void startBackup(updatePolicy({ enabled: true }))}>
                  Turn on
                </Button>
              )}
            </div>
          </div>
        )}
      </section>

      <section className="profile-card">
        <h3>Integrity</h3>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Check stored files</b>
            <div className="profile-row-sub">
              {local
                ? "Checks that the vault on this device still holds what it was given. Nothing is copied, so a vault of any size is checked in seconds. This catches what happens to data at rest: a truncated write, a replaced file, bit rot."
                : "Asks the server whether what it holds is still what it was given. Nothing is downloaded, so a vault of any size is checked in seconds. This catches what happens to data at rest: a truncated write, a replaced object, bit rot."}
            </div>
            {verifying && (
              <div className="profile-row-sub">
                {verifyProgress ? (
                  <>
                    Checked {verifyProgress.done} of {verifyProgress.total},{" "}
                    {formatBytes(verifyProgress.bytesDone)} of {formatBytes(verifyProgress.bytesTotal)}
                    <br />
                    Reading {verifyProgress.current} ({formatBytes(verifyProgress.currentBytes)})
                    {verifyProgress.currentBytes > 50 * 1024 * 1024 &&
                      ", which takes a while to fetch"}
                  </>
                ) : (
                  "Starting…"
                )}
              </div>
            )}
            {verifySummary && <div className="profile-row-sub"><b>{verifySummary}</b></div>}
            {verifyProblems.length > 0 && (
              <ul className="verify-problems">
                {verifyProblems.slice(0, 20).map((problem) => (
                  <li key={problem.id}>
                    <span className={`verify-verdict ${problem.verdict}`}>{problem.verdict}</span>
                    {problem.name}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <Button
            variant="secondary"
            onClick={() => {
              if (verifying) {
                verifyAbort.current?.abort();
                return;
              }
              void runStorageCheck();
            }}
          >
            {verifying ? "Stop" : "Check stored files"}
          </Button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Deep check</b>
            <div className="profile-row-sub">
              Reads every file back and compares it against the digest taken on your device
              before it was encrypted. It proves the contents, not just the storage, and it
              is the only thing that can.{" "}
              {local
                ? `It reads everything back from the vault on this device: ${formatBytes(totalToCheck)}.`
                : `It downloads everything: ${formatBytes(totalToCheck)}, so it is worth doing on a connection you do not pay by the megabyte.`}
            </div>
          </div>
          <Button
            variant="secondary"
            disabled={verifying}
            onClick={() => void runVerify()}
          >
            Deep check
          </Button>
        </div>
        {digestless.count > 0 && (
          <div className="profile-row">
            <div className="profile-row-main">
              <b>Record missing checksums</b>
              <div className="profile-row-sub">
                {digestless.count} file{digestless.count === 1 ? " carries" : "s carry"} no checksum:
                stored before checksums existed, or renamed while an old bug dropped them.
                This reads each one back ({formatBytes(digestless.bytes)}) and records a
                checksum for what it holds today, so every later check has something to
                compare against. It is a baseline, not a verification: it cannot know what
                these files held before now.
              </div>
            </div>
            <Button
              variant="secondary"
              disabled={verifying}
              onClick={() => void runBackfill()}
            >
              Record
            </Button>
          </div>
        )}
      </section>

      <section className="profile-card">
        <h3>Library index</h3>
        <div className="profile-row">
          <div className="profile-row-main">
            <div className="profile-row-sub">
              {local
                ? "Thumbnails, search text, and meaning vectors are made on this device. Anything not produced at upload fills in automatically while the vault is open; these numbers are what is left right now."
                : "Thumbnails, search text, and meaning vectors are made on your devices, never on the server. Anything a device could not produce at upload fills in automatically while a vault is open somewhere; these numbers are what is left right now."}
              {autoPending.thumbs === 0 &&
                autoPending.text === 0 &&
                autoPending.meaning === 0 &&
                autoPending.tags === 0 &&
                autoPending.scenes === 0 && (
                <>
                  {" "}
                  <b>
                    {pending.text > 0 || pending.meaning > 0
                      ? "Everything set to index is done."
                      : "Everything is indexed."}
                  </b>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Fill in automatically</b>
            <div className="profile-row-sub">
              {local
                ? "Filling in reads a file's contents back from the vault to work on them; the buttons below always work by hand."
                : "Filling in downloads a file's contents to this device to work on them. Turn this off on a connection you pay by the megabyte; the buttons below always work by hand."}
            </div>
          </div>
          <Button
            variant="secondary"
            onClick={() => {
              const next = !autoFill;
              setAutoBackfillEnabled(next);
              setAutoFill(next);
              if (next) {
                // Turning it on means "go": the next pass starts after
                // the device's usual delay, not at some later sync.
                scheduleBackfill();
              }
              props.onToast(
                next
                  ? "Missing items will fill in automatically while the app is open."
                  : "Automatic filling is off on this device. Nothing downloads without you.",
              );
            }}
          >
            {autoFill ? "Turn off" : "Turn on"}
          </Button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Fill in now</b>
            <div className="profile-row-sub">
              One pass over every file below: its contents come down once and every missing
              piece is made from that one read.
            </div>
            {processing && (
              <div className="profile-row-sub">
                {processing.title}
                {processing.current ? ` · ${processing.current}` : ""} · {processing.done} of{" "}
                {processing.total}
              </div>
            )}
          </div>
          <Button
            variant="secondary"
            disabled={
              !processing &&
              autoPending.thumbs === 0 &&
              autoPending.text === 0 &&
              autoPending.meaning === 0 &&
              autoPending.tags === 0 &&
              autoPending.scenes === 0
            }
            onClick={() => {
              if (processing) {
                stopIndexing();
                return;
              }
              indexStop.current = false;
              retryEverything("process");
              void store.processLibrary({ stop: indexStopProbe }).then((counts) => {
                const said = describeProcessing(counts);
                props.onToast(said.detail ? `${said.title} · ${said.detail}` : said.title);
              });
            }}
          >
            {processing ? "Stop" : "Fill in now"}
          </Button>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Previews</b>
            <div className="profile-row-sub">
              {pending.thumbs === 0
                ? "Every image and video has a thumbnail."
                : `${pending.thumbs} media file${pending.thumbs === 1 ? "" : "s"} without a thumbnail, usually added from outside this app.`}
            </div>
          </div>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Category and tags</b>
            <div className="profile-row-sub">
              {pending.tags === 0
                ? "Every file has a category and its basic tags."
                : `${pending.tags} file${pending.tags === 1 ? "" : "s"} stored without a category or tags, usually added from the Files app.`}
            </div>
          </div>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Summaries</b>
            <div className="profile-row-sub">
              {!props.assistantOn
                ? pending.summaries === 0
                  ? "The on-device assistant is off (the switch under Preferences)."
                  : `The on-device assistant is off (the switch under Preferences), so ${pending.summaries} document${pending.summaries === 1 ? "" : "s"} will not be summarized.`
                : pending.summaries === 0
                  ? "Every document has been summarized, or judged too short to need it."
                  : assistant?.state === "available"
                    ? `${pending.summaries} document${pending.summaries === 1 ? "" : "s"} not yet summarized, on this device.`
                    : `${pending.summaries} document${pending.summaries === 1 ? " waits" : "s wait"} for a device that can summarize (a Mac or iPhone on macOS 26 or iOS 26).`}
              {pending.failedReadings > 0 &&
                ` ${pending.failedReadings} could not be read after three tries and wait${pending.failedReadings === 1 ? "s" : ""} for Retry.`}
            </div>
          </div>
          {pending.failedReadings > 0 && (
            <Button
              variant="secondary"
              onClick={() => {
                void store.retryFailedReadings().then((count) => {
                  props.onToast(`Trying ${count} document${count === 1 ? "" : "s"} again.`);
                  scheduleBackfill();
                });
              }}
            >
              Retry
            </Button>
          )}
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Search text</b>
            <div className="profile-row-sub">
              {!props.ocrOn
                ? pending.text === 0
                  ? "Reading is off on this device."
                  : `Reading is off on this device (the switch above), so ${pending.text} image${pending.text === 1 ? "" : "s"} will only be read by hand.`
                : pending.text === 0
                  ? "Every image and scan has been read, or judged to hold no text."
                  : `${pending.text} image${pending.text === 1 ? "" : "s"} and scan${pending.text === 1 ? "" : "s"} not yet read for search, on-device.`}
            </div>
          </div>
        </div>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Meaning and scene labels</b>
            <div className="profile-row-sub">
              {!props.semanticOn
                ? pending.meaning + pending.scenes === 0
                  ? "Meaning search is off on this device."
                  : `Meaning search is off on this device (the switch above), so ${pending.meaning + pending.scenes} file${pending.meaning + pending.scenes === 1 ? "" : "s"} will only be indexed by hand.`
                : pending.meaning + pending.scenes === 0
                  ? "Every photo and video is searchable by meaning and labeled by what is in it."
                  : `${pending.meaning} file${pending.meaning === 1 ? "" : "s"} not yet searchable by meaning${pending.scenes > 0 ? `, ${pending.scenes} not yet labeled` : ""}.`}
            </div>
          </div>
        </div>
      </section>

      <section className="profile-card">
        <h3>Diagnostics</h3>
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Activity log</b>
            <div className="profile-row-sub">
              What this device did recently: upload retries, playback stalls, watched-folder
              activity. Kept only in this tab's memory; never sent anywhere.
            </div>
          </div>
          <div className="profile-head-actions">
            <Button
              variant="secondary"
              onClick={() => {
                void navigator.clipboard.writeText(diagText()).then(
                  () => props.onToast("Activity log copied."),
                  () => props.onToast("Could not copy the log."),
                );
              }}
            >
              Copy
            </Button>
            <Button variant="secondary" onClick={() => setShowDiag((v) => !v)}>
              {showDiag ? "Hide" : "Show"}
            </Button>
          </div>
        </div>
        {showDiag && (
          <pre className="diag-log">
            {diagLines.length > 0
              ? diagLines
                  .map(
                    (e) =>
                      `${new Date(e.at).toLocaleTimeString()} [${e.tag}] ${e.message}`,
                  )
                  .join("\n")
              : "Nothing logged yet in this session."}
          </pre>
        )}
      </section>

      {store.isAdmin && (
        <section className="profile-card">
          <h3>Server administration</h3>
          <AdminBody onToast={props.onToast} />
        </section>
      )}

      {deletingAccount && local && (
        <div
          className="overlay"
          onClick={() => {
            if (!delBusy) {
              setDeletingAccount(false);
            }
          }}
        >
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Delete this vault</h2>
            <p className="modal-sub">
              The database, every file and the keys on this device go, for good. Nothing can be
              recovered afterwards, not with the recovery key either. Download anything you want to
              keep first.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setDelBusy(true);
                setDelError(null);
                void store
                  .localVaultDelete(delPassword)
                  .catch((err: unknown) => {
                    setDelError(err instanceof Error ? err.message : "Could not remove the vault.");
                    setDelBusy(false);
                  });
              }}
            >
              <label className="field">
                <span>Your passphrase</span>
                <input
                  type="password"
                  value={delPassword}
                  onChange={(e) => setDelPassword(e.target.value)}
                  autoComplete="current-password"
                  autoFocus
                />
              </label>
              {delError && <div className="error-text">{delError}</div>}
              <div className="modal-actions">
                <Button type="button" variant="ghost" disabled={delBusy} onClick={() => setDeletingAccount(false)}>
                  Cancel
                </Button>
                <Button type="submit" variant="destructive" disabled={delBusy || !delPassword}>
                  {delBusy ? "Removing…" : "Delete this vault"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
      {connectOpen && local && (
        <div
          className="overlay"
          onClick={() => {
            if (!connectBusy) {
              setConnectOpen(false);
            }
          }}
        >
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Connect a server</h2>
            <p className="modal-sub">
              Your folders and files go to the server as they are stored here: encrypted. The
              account there opens with this vault's passphrase; the server never sees it. Nothing
              changes on this device until the copy has been read back and checked.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void startConnect();
              }}
            >
              <label className="field">
                <span>Server</span>
                <input
                  type="text"
                  value={connectForm.server}
                  onChange={(e) => setConnectForm({ ...connectForm, server: e.target.value })}
                  placeholder="vault.example.com"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus
                />
              </label>
              <label className="field">
                <span>Account on the server</span>
                <select
                  value={connectForm.create ? "create" : "signin"}
                  onChange={(e) => setConnectForm({ ...connectForm, create: e.target.value === "create" })}
                >
                  <option value="create">Create a new account there</option>
                  <option value="signin">Sign in to the account this vault made there earlier</option>
                </select>
              </label>
              <label className="field">
                <span>Email for the account</span>
                <input
                  type="email"
                  value={connectForm.email}
                  onChange={(e) => setConnectForm({ ...connectForm, email: e.target.value })}
                  placeholder="you@example.com"
                  autoComplete="email"
                />
              </label>
              {connectForm.create && (
                <label className="field">
                  <span>Invite code, if the server asks for one</span>
                  <input
                    type="text"
                    value={connectForm.invite}
                    onChange={(e) => setConnectForm({ ...connectForm, invite: e.target.value })}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </label>
              )}
              <label className="field">
                <span>Your passphrase</span>
                <input
                  type="password"
                  value={connectForm.passphrase}
                  onChange={(e) => setConnectForm({ ...connectForm, passphrase: e.target.value })}
                  autoComplete="current-password"
                />
              </label>
              {connectError && <div className="error-text">{connectError}</div>}
              <div className="modal-actions">
                <Button type="button" variant="ghost" disabled={connectBusy} onClick={() => setConnectOpen(false)}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={
                    connectBusy ||
                    !connectForm.server.trim() ||
                    !connectForm.email.trim() ||
                    !connectForm.passphrase
                  }
                >
                  {connectBusy ? "Checking the passphrase…" : "Copy and check"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
      {deletingAccount && !local && (
        <div
          className="overlay"
          onClick={() => {
            if (!delBusy) {
              setDeletingAccount(false);
            }
          }}
        >
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Delete your account</h2>
            <p className="modal-sub">
              Every file, folder, share and setting on the server goes, along with the account
              itself. Nothing can be recovered afterwards, not with the recovery key either. Your
              other devices are signed out. Files you shared with others disappear for them too.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (delConfirm.trim().toLowerCase() !== (store.session?.email ?? "").toLowerCase()) {
                  setDelError("Type your email address exactly to confirm.");
                  return;
                }
                setDelBusy(true);
                setDelError(null);
                void store
                  .deleteAccount(delPassword, delCode.trim() || undefined)
                  .then(() => props.onToast("Your account has been deleted."))
                  .catch((err: unknown) => {
                    const message = err instanceof Error ? err.message : "Could not delete the account.";
                    setDelError(/two-factor/i.test(message) ? "Enter the current two-factor code." : message);
                  })
                  .finally(() => setDelBusy(false));
              }}
            >
              <label className="field">
                <span>Type your email address to confirm</span>
                <input
                  value={delConfirm}
                  onChange={(e) => setDelConfirm(e.target.value)}
                  placeholder={store.session?.email ?? ""}
                  autoComplete="off"
                  autoFocus
                />
              </label>
              <label className="field">
                <span>Your password</span>
                <input
                  type="password"
                  value={delPassword}
                  onChange={(e) => setDelPassword(e.target.value)}
                  autoComplete="current-password"
                />
              </label>
              <label className="field">
                <span>Two-factor code, if you have it on</span>
                <input
                  value={delCode}
                  onChange={(e) => setDelCode(e.target.value)}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                />
              </label>
              {delError && <div className="error-text">{delError}</div>}
              <div className="modal-actions">
                <Button type="button" variant="secondary" onClick={() => setDeletingAccount(false)} disabled={delBusy}>
                  Keep my account
                </Button>
                <Button
                  type="submit"
                  variant="destructive"
                  disabled={delBusy || !delPassword || !delConfirm}
                >
                  {delBusy ? "Deleting…" : "Delete everything"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
      {changingPassword && (
        <div
          className="overlay"
          onClick={() => {
            if (!pwBusy) {
              setChangingPassword(false);
            }
          }}
        >
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Change password</h2>
            <p className="modal-sub">
              Your other signed-in devices will be signed out. Your files and recovery key are not
              affected.
            </p>
            <form
              className="auth-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submitPasswordChange();
              }}
            >
              <label htmlFor="pw-current">Current password</label>
              <input
                id="pw-current"
                type="password"
                autoComplete="current-password"
                value={pwCurrent}
                onChange={(e) => setPwCurrent(e.target.value)}
              />
              <label htmlFor="pw-next">New password</label>
              <input
                id="pw-next"
                type="password"
                autoComplete="new-password"
                value={pwNext}
                onChange={(e) => setPwNext(e.target.value)}
              />
              <label htmlFor="pw-confirm">Confirm new password</label>
              <input
                id="pw-confirm"
                type="password"
                autoComplete="new-password"
                value={pwConfirm}
                onChange={(e) => setPwConfirm(e.target.value)}
              />
              {pwError && <div className="error-text">{pwError}</div>}
              <div className="modal-actions">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={pwBusy}
                  onClick={() => setChangingPassword(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={pwBusy || !pwCurrent || !pwNext}
                >
                  {pwBusy ? <span className="spinner" /> : null}
                  {pwBusy ? "Changing" : "Change password"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {recoveryAction && (
        <div
          className="overlay"
          onClick={() => {
            if (!rkBusy) {
              setRecoveryAction(null);
            }
          }}
        >
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>{recoveryAction === "view" ? "Show your recovery key" : "Rotate your recovery key"}</h2>
            <p className="modal-sub">
              {recoveryAction === "view"
                ? "Enter your password to see your recovery key again."
                : "Enter your password to generate a new recovery key. The old one stops working immediately."}
            </p>
            <form
              className="auth-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submitRecoveryAction();
              }}
            >
              <label htmlFor="rk-password">Password</label>
              <input
                id="rk-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={rkPassword}
                onChange={(e) => setRkPassword(e.target.value)}
              />
              {rkError && <div className="error-text">{rkError}</div>}
              <div className="modal-actions">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={rkBusy}
                  onClick={() => setRecoveryAction(null)}
                >
                  Cancel
                </Button>
                <Button type="submit" disabled={rkBusy || !rkPassword}>
                  {rkBusy ? <span className="spinner" /> : null}
                  {rkBusy
                    ? recoveryAction === "view"
                      ? "Checking"
                      : "Rotating"
                    : recoveryAction === "view"
                      ? "Show recovery key"
                      : "Rotate recovery key"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {shownRecoveryKey && (
        <RecoveryKeyModal
          recoveryKeyHex={shownRecoveryKey.key}
          title={shownRecoveryKey.rotated ? "Your new recovery key" : "Your recovery key"}
          sub={
            shownRecoveryKey.rotated
              ? "Store this somewhere safe and offline. Your previous recovery key no longer works."
              : "Store this somewhere safe and offline. This is the only way back into your vault if you forget your password."
          }
          confirmLabel="I saved it"
          onClose={() => setShownRecoveryKey(null)}
        />
      )}
    </div>
  );
}
