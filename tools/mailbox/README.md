# A synthetic mailbox on a real mail server

For checking the mail reader, and the Mac app's fetching, against a real
IMAP server without anybody's real mail. `start.sh` runs Dovecot in a
container on this computer and fills one mailbox with about 200 invented
messages:

- the Timeline's fixture (`apps/web/scripts/timeline-fixture.mjs`): flights,
  a hotel, bills, deliveries and an invite, with booking data as senders
  include it, moved in time so that its trip is under way today;
- ordinary mail spread over the last 400 days, so some of it lies before the
  12 months a first fetch takes;
- a few messages with an attachment, and one of about 9 MB, which is fetched
  in more than one range.

The server listens on `127.0.0.1` only. Every name, number and address is
invented.

## Use

```sh
tools/mailbox/start.sh                 # needs Docker, Node and openssl
tools/mailbox/deliver.sh "A subject"   # one new message, as if it arrived now
tools/mailbox/stop.sh                  # stops the server, removes the run's files
```

`start.sh` prints the server's address and the mailbox's user. The run's
password and its certificate are written to `tools/mailbox/.run/`, which
git ignores. The password is made for the run and is never printed; the
certificate is made for `localhost` and lasts 30 days.

## The reader against the server

The Mac shell holds a test that reads this mailbox over TLS with the reader
its commands use: a wrong password, the listing of the last 12 months, the
large message in ranges of two sizes, a range past the end, new mail
announced to a waiting connection and then listed.

```sh
tools/mailbox/start.sh
ENGRAM_MAILBOX_RUN=$PWD/tools/mailbox/.run \
  cargo test -p engram-store-desktop --lib live_mailbox -- --ignored --nocapture
```

The test trusts the run's certificate and no other, and checks the server's
name against it as the app does.

## The Mac app against the server

The app checks a mail server's certificate against the system's trust store,
and the run's certificate is not in it. To point the app at this mailbox,
trust that one certificate for the time of the check:

```sh
security add-trusted-cert -r trustRoot -p ssl \
  -k ~/Library/Keychains/login.keychain-db tools/mailbox/.run/cert.pem
```

The certificate signs itself, so it is trusted as a root (`trustRoot`;
macOS refuses `trustAsRoot` for a self-signed certificate). It is named
"Engram mailbox check", it is good for `localhost` only, and it is not a
certificate authority, so it cannot vouch for any other server. To check:
`security verify-cert -c tools/mailbox/.run/cert.pem -p ssl -n localhost -L -v`
shows `TrustResultValue = 1` for `localhost` and `5` for any other name.
Remove it when the check is done, before `stop.sh` deletes the file:

```sh
security remove-trusted-cert tools/mailbox/.run/cert.pem
security delete-certificate -c "Engram mailbox check" ~/Library/Keychains/login.keychain-db
```

Then, in Profile, under Mail:

1. Choose Other. Address `alex@example.com`, server `localhost`, the port
   `start.sh` printed, and the password from `tools/mailbox/.run/password`.
   Connect.
2. The bell shows "Fetching mail" with a count and Stop. Press Stop, then
   "Fetch mail now": the fetch goes on, and nothing is stored twice.
3. When it is up to date, run `deliver.sh "Hello"`: the message is in the
   vault within a minute, with the window open and with it closed to the
   menu bar.
4. The Timeline shows the fixture's trip.
5. Lock the app during a fetch, and unlock it: the fetch goes on from where
   it stopped.
6. Sign out and sign in again: the fetch goes on, and nothing asks for the
   password (the account keeps it sealed; the Keychain had lost its copy).
7. Disconnect: the mail stays, the password is gone from the Keychain
   (item `com.harsharahul.engramstore.mail`), and the account holds no
   password any more (`GET /api/secrets` lists no `mail-` item).
8. Connect again with a wrong password: Profile says that the server
   refused it, once, and nothing is tried again by itself.
