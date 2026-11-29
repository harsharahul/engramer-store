import { useEffect, useState, type FormEvent } from "react";
import type { MailState } from "../mail/live";
import {
  gmailPreset,
  icloudPreset,
  imapPreset,
  loadMail,
  MAIL_EVENT,
  MAIL_WINDOW_DAYS,
  mailboxOf,
  mailEvents,
  type Mailbox,
  type MailboxKind,
} from "../mail/mailbox";
import {
  asksForPassword,
  canStop,
  connectSentence,
  NOT_CHECKED,
  skippedSentence,
  stateSentence,
  WHO_FETCHES,
} from "../mail/states";
import { nativeMailAvailable } from "../native";
import { useStore } from "../store";
import { Button } from "./ui/button";

type Said = { ok: true } | { ok: false; state: MailState; record?: boolean; account?: boolean };

const PROVIDERS: { kind: MailboxKind; name: string }[] = [
  { kind: "gmail", name: "Gmail" },
  { kind: "icloud", name: "iCloud" },
  { kind: "imap", name: "Other" },
];

/** A password as it goes to the Keychain. Google writes an app password in groups: the spaces are not part of it. */
function typedPassword(kind: MailboxKind, typed: string): string {
  return kind === "gmail" ? typed.replace(/\s+/g, "") : typed;
}

/**
 * Connects a mailbox. The password is held only while it is typed: it
 * leaves this form's state as it is handed over, and is never shown back.
 */
function ConnectForm(props: { connect: (draft: Mailbox, secret: string) => Promise<Said> }) {
  const [kind, setKind] = useState<MailboxKind>("gmail");
  const [address, setAddress] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("993");
  const [user, setUser] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const portNumber = Number(port);
  const ready =
    address.includes("@") &&
    secret.length > 0 &&
    (kind !== "imap" || (host.trim() !== "" && Number.isInteger(portNumber) && portNumber > 0 && portNumber < 65_536));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) {
      return;
    }
    const now = Date.now();
    const draft =
      kind === "gmail"
        ? gmailPreset(address, now)
        : kind === "icloud"
          ? icloudPreset(address, now)
          : imapPreset(address, host, portNumber, user.trim() || address.trim(), now);
    const typed = typedPassword(kind, secret);
    setSecret("");
    setBusy(true);
    setRefusal(null);
    const said = await props
      .connect(draft, typed)
      .catch((): Said => ({ ok: false, state: { kind: "waiting", reason: "offline" } }));
    setBusy(false);
    if (!said.ok) {
      setRefusal(connectSentence(said));
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)}>
      <div className="profile-row-sub">
        Mail from a connected mailbox is fetched by this Mac and kept in your vault, where its dates and bookings
        join the Timeline. The mailbox itself is only read: nothing in it is changed.
      </div>
      <label className="field">
        <span>Provider</span>
        <select name="mail-kind" value={kind} onChange={(event) => setKind(event.target.value as MailboxKind)}>
          {PROVIDERS.map((provider) => (
            <option key={provider.kind} value={provider.kind}>
              {provider.name}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Email address</span>
        <input
          type="email"
          name="mail-address"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      {kind === "imap" && (
        <>
          <label className="field">
            <span>IMAP server</span>
            <input
              type="text"
              name="mail-host"
              value={host}
              onChange={(event) => setHost(event.target.value)}
              placeholder="imap.example.com"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>Port</span>
            <input
              type="text"
              inputMode="numeric"
              name="mail-port"
              value={port}
              onChange={(event) => setPort(event.target.value)}
              autoComplete="off"
            />
          </label>
          <label className="field">
            <span>User name (the address, when left empty)</span>
            <input
              type="text"
              name="mail-user"
              value={user}
              onChange={(event) => setUser(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        </>
      )}
      <label className="field">
        <span>{kind === "imap" ? "Password" : "App password"}</span>
        <input
          type="password"
          name="mail-password"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          autoComplete="off"
        />
      </label>
      {kind === "gmail" && (
        <div className="profile-row-sub">
          Gmail takes an app password, not the password of the Google account. An app password needs 2-Step
          Verification.{" "}
          <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">
            Make an app password
          </a>
        </div>
      )}
      {kind === "icloud" && (
        <div className="profile-row-sub">
          iCloud Mail takes an app-specific password.{" "}
          <a href="https://account.apple.com/" target="_blank" rel="noreferrer">
            Make one in your Apple Account
          </a>
        </div>
      )}
      <div className="profile-row-sub">
        The password is sealed with your account's key and kept with the account, so your other Macs fetch mail
        without asking for it. The vault's server cannot read it, and never sees your mail.
        {kind !== "imap" && " An app password opens the whole mailbox; you can revoke it at any time where you made it."}
      </div>
      {refusal && <div className="error-text">{refusal}</div>}
      <div className="tw:mt-3">
        <Button type="submit" disabled={!ready || busy}>
          {busy ? "Connecting…" : "Connect"}
        </Button>
      </div>
    </form>
  );
}

/** The step for a fetch that waits for the mailbox's password. */
function PasswordAgain(props: { kind: MailboxKind; retype: (secret: string) => Promise<Said> }) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!secret || busy) {
      return;
    }
    const typed = typedPassword(props.kind, secret);
    setSecret("");
    setBusy(true);
    setRefusal(null);
    const said = await props.retype(typed).catch((): Said => ({ ok: false, state: { kind: "waiting", reason: "offline" } }));
    setBusy(false);
    if (!said.ok) {
      setRefusal(connectSentence(said));
    }
  };
  return (
    // The rows' rhythm, as the Connect form keeps it: the button sits clear of the next row's divider.
    <form className="tw:pb-3" onSubmit={(event) => void submit(event)}>
      <label className="field">
        <span>Password for this mailbox</span>
        <input
          type="password"
          name="mail-password"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          autoComplete="off"
        />
      </label>
      {refusal && <div className="error-text">{refusal}</div>}
      <div className="tw:mt-3">
        <Button type="submit" variant="secondary" disabled={!secret || busy}>
          {busy ? "Checking…" : "Save password"}
        </Button>
      </div>
    </form>
  );
}

function Connected(props: { mailbox: Mailbox; state: MailState; canFetch: boolean }) {
  const store = useStore();
  const { mailbox, state, canFetch } = props;
  // The question is asked in place: the shell shows no confirm dialog.
  const [armed, setArmed] = useState(false);
  const skipped = skippedSentence(mailbox.skipped);
  const years = Math.max(1, Math.round(mailbox.windowDays / MAIL_WINDOW_DAYS));
  const sentence = !canFetch ? WHO_FETCHES : state.kind === "off" ? NOT_CHECKED : stateSentence(state);
  return (
    <>
      <div className="profile-row">
        <div className="profile-row-main">
          <b>{mailbox.address}</b>
          <div className="profile-row-sub" role="status">
            {sentence}
          </div>
        </div>
        {canFetch && (
          <div className="profile-head-actions">
            {canStop(state) ? (
              <Button variant="secondary" onClick={() => store.stopMailFetch()}>
                Stop
              </Button>
            ) : (
              <Button variant="secondary" onClick={() => store.fetchMailNow()}>
                Fetch mail now
              </Button>
            )}
          </div>
        )}
      </div>
      {canFetch && asksForPassword(state) && <PasswordAgain kind={mailbox.kind} retype={(secret) => store.retypeMailPassword(secret)} />}
      {skipped && (
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Not fetched</b>
            <div className="profile-row-sub">{skipped}</div>
          </div>
          <div className="profile-head-actions">
            {canFetch && (
              <Button variant="secondary" onClick={() => store.retrySkippedMail()}>
                Try again
              </Button>
            )}
            <Button variant="ghost" onClick={() => store.dismissSkippedMail()}>
              Dismiss
            </Button>
          </div>
        </div>
      )}
      {canFetch && (
        <div className="profile-row">
          <div className="profile-row-main">
            <b>Older mail</b>
            <div className="profile-row-sub">
              Mail of the last {years === 1 ? "year" : `${years} years`} is fetched.
            </div>
          </div>
          <div className="profile-head-actions">
            <Button variant="secondary" onClick={() => store.fetchOlderMail()}>
              Fetch a year more
            </Button>
          </div>
        </div>
      )}
      <div className="profile-row">
        <div className="profile-row-main">
          <b>Disconnect</b>
          <div className="profile-row-sub">
            Mail is no longer fetched. Disconnecting keeps the mail already stored, and removes the password from the
            account and from every device.
          </div>
        </div>
        <div className="profile-head-actions">
          {armed ? (
            <>
              <Button
                variant="destructive"
                onClick={() => {
                  setArmed(false);
                  void store.disconnectMailbox();
                }}
              >
                Disconnect
              </Button>
              <Button variant="ghost" onClick={() => setArmed(false)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button variant="secondary" onClick={() => setArmed(true)}>
              Disconnect
            </Button>
          )}
        </div>
      </div>
    </>
  );
}

/**
 * The Mail section of Profile. Reading a mailbox is the Mac app's: there
 * a mailbox is connected, and the fetch says what it is doing and takes
 * its orders. Every other device says who fetches, and shows the same mail.
 */
export function ProfileMail() {
  const store = useStore();
  const account = store.session?.email;
  const [canFetch, setCanFetch] = useState<boolean | null>(null);
  const [mailbox, setMailbox] = useState<Mailbox | undefined>(() =>
    account ? mailboxOf(loadMail(account)) : undefined,
  );

  useEffect(() => {
    let shown = true;
    void nativeMailAvailable().then((can) => {
      if (shown) {
        setCanFetch(can);
      }
    });
    return () => {
      shown = false;
    };
  }, []);

  // The record changes on this device and with the account's settings.
  useEffect(() => {
    const read = () => setMailbox(account ? mailboxOf(loadMail(account)) : undefined);
    read();
    mailEvents.addEventListener(MAIL_EVENT, read);
    return () => mailEvents.removeEventListener(MAIL_EVENT, read);
  }, [account]);

  if (canFetch === null) {
    return null;
  }
  return (
    <section className="profile-card">
      <h3>Mail</h3>
      {mailbox ? (
        <Connected mailbox={mailbox} state={store.mailLive} canFetch={canFetch} />
      ) : canFetch ? (
        <ConnectForm connect={(draft, secret) => store.connectMailbox(draft, secret)} />
      ) : (
        <div className="profile-row-sub">{WHO_FETCHES}</div>
      )}
    </section>
  );
}
