# Apps and platforms

## What exists today

| Platform | Status |
|---|---|
| Web | Full client at your server's URL |
| Mac app | Tauri 2 shell around the hosted client, shipped as a notarized DMG. Adds a Finder drive (the vault under Locations, beside iCloud Drive), watch folders, a connected mailbox that is fetched by itself, Touch ID unlock, share links from Finder's context menu, and a menu-bar tray |
| iPhone app | Native app (TestFlight). Adds the vault as a drive in the Files app and every app's file picker, saving into the vault from any share sheet, automatic photo backup, Face ID unlock, and a native photo picker that keeps HEIC/HEVC originals |
| iPhone / iPad without the app | Installable web app (PWA): Share, then "Add to Home Screen". Opens standalone with its own icon; on iOS 26 home-screen sites open as apps by default |
| Mac without the app | Installable web app: Safari File menu, "Add to Dock", or Chrome "Install Engram Store" |
| Android | Installable PWA with install prompt |

The native shells reuse the web client as-is, so the cryptographic path stays
identical and audited once. Binaries are around 8 MB rather than the roughly
165 MB an equivalent Electron app would need.

## The Mac app is a Finder drive

Turning on "Extensions on this device" in Profile puts the vault under
Locations in Finder's sidebar. Files download and decrypt as they are opened;
new and edited files encrypt and upload in place; a delete goes to the vault's
trash, so it is recoverable; a conflicting save becomes a "(conflicted copy)"
rather than lost work. Finder's own "Download Now" and "Remove Download"
work on drive files. Changes made on other devices reach the drive live:
the app holds the server's change feed (`GET /api/events`, a server-sent
event stream carrying only the account's sync sequence) and refreshes the
drive within seconds of another device's upload, whether the window is
visible, hidden, or parked in the tray. Servers without the feed, or
deployments that set `ENGRAMER_EVENTS=off`, fall back to the app's
foreground sync cycle. Right-clicking a drive file offers "Copy Share
Link", which puts a working share link on the clipboard, reusing an existing
open share when one exists; links stay revocable from the web app's Shared
view. The app can leave the Dock and park in the menu-bar tray.

Deployments that host a DMG can advertise it by setting
`ENGRAMER_MAC_DMG_URL`; the Profile page then shows a "Get the Mac app" row
to signed-in desktop users. Deployments that offer none show nothing.

## Download the Mac app

The [releases page](https://github.com/harsharahul/engramer-store/releases)
carries a generic, notarized DMG: no server is baked in, and the first
launch asks for your deployment's address instead. Once connected it
behaves exactly like a build made for that server, and the sign-in screen's
server control switches deployments later; switching confirms first, then
removes the previous server's drive and unlock enrollment from the device.

The generic app reaches servers over https (plain http is supported for
localhost only). A deployment on a plain-http LAN address builds its own
app instead, per the section below, or uses the web client. Deployments
can also point `ENGRAMER_MAC_DMG_URL` at the release asset, so their own
Profile page offers the same download.

A generic build is produced by the release script with no baked address:

```bash
APPLE_SIGNING_IDENTITY="Developer ID Application: Name (TEAMID)" \
ENGRAM_MAC_APP_PROFILE=~/secrets/engram-mac/engram-mac-app.provisionprofile \
pnpm --filter @engramer/desktop mac:release -- --generic
```

## A vault on this device

The generic Mac and iPhone apps also work without any server. The first
launch offers "Keep it on this device": the app starts its own backend on
a loopback address chosen once and remembered, serves the bundled web
client from it, and the vault lives in the app's data directory as the
same SQLite database and encrypted blob files a server would hold. The
client does not change: every cryptographic step stays in the web client,
and the on-device backend sees ciphertext and locked keys only, exactly
as a server does. The passphrase is the only way in; the recovery key is
shown at creation and becomes useful once the vault is connected to a
server.

The vault is part of the device's backups (Time Machine, iCloud Backup):
it is the only copy, and it is ciphertext. Two feature packs are optional
downloads from the release page, offered the first time a feature needs
them and listed in Profile under "This device": the office editor (about
90 MB) and the on-device intelligence models (about 206 MB). Downloaded
packs are excluded from backups because they can be fetched again. Each
archive is checked against the hash the app ships with before a single
file of it is served.

Features that need a server stay visible and say so: sharing, file
requests, two-factor sign-in and rotating the recovery key. The Finder
drive and the Files provider work while the app is open.

Profile > "Connect a server" moves the vault to a server later. The app's
backend copies the vault there through the server's public API, as it is
stored: folders, files with their locked keys, previews and search
indexes, the settings and the account's name. The account on the server is
created with the vault's own keys, so the same passphrase opens it and
every copied file still opens. Before anything changes, the server reads
every copied file back and its listing is compared with the device's;
then one button switches the app to the server, and the person signs in
there with the same passphrase. The vault stays on the device until it is
removed from Profile. A server account that already holds files is
refused with the reason; the first version connects empty accounts only.

## The iPhone app

With extensions turned on, the vault appears as a drive in the Files app and
in any app's file picker: browse it, open from it, save into it, and edit
documents in place. Renames, moves, and deletes update the vault, with
deletes going to the trash. If a file changed elsewhere while you were
editing, your version is kept as a conflicted copy rather than overwriting
the newer one.

The vault also appears in the share sheet from Photos, Safari, Mail, or any
other app; the item is encrypted on-device and uploaded in the background,
with a destination picker offering Smart classify, the vault root, or a
chosen folder. Files, images and movies arrive as they are. A web page
shared from a browser is rendered to a PDF inside the extension, so the
article is stored and searchable; when the page will not render within a
few seconds (a login wall, no network), a small link file with the page's
title is saved instead, and the app opens it in the browser. Shared text
becomes a text file named after its first line. Automatic photo backup is opt-in: originals are never
recompressed, and the choices cover Wi-Fi only, videos, screenshots, and how
far back to reach. Face ID unlocks the vault at app open. The sign-in screen
has a visible server picker, so one app serves any deployment, self-hosted
included. The vault key is stored behind the device passcode, on this device
only, never in iCloud, and removed at sign-out.

### iOS notes

The installed web app (without the native app) works offline for the app
shell, but iOS applies tighter storage limits than other platforms and can
evict site storage after long disuse. Nothing stored on the device can
open the vault by itself (the device-unlock record and the tab's reload
record hold keys only in sealed form), so eviction never risks data loss;
you sign back in and the vault resyncs. In
the EU, Apple opens home-screen web apps in the browser instead of
standalone mode.

## Pointing a build at your vault

The shells are native windows around the hosted client, so a build has to be
told which deployment it belongs to. That address belongs to whoever builds
the app rather than to this source tree, so the committed configuration names
only `http://localhost:3080` and the real one is given at build time:

```bash
ENGRAM_APP_URL=https://vault.example.com pnpm --filter @engramer/desktop bundle
```

Two things need it: the window's address, and the capability that lets that
origin call the shell's unlock commands, which is what makes Touch ID work.
Both are written into files that git ignores, so a build can never leave the
builder's own address in a tracked file. The iOS bundle script refuses to run
without `ENGRAM_APP_URL` for the same reason, and the signed, notarized,
stapled DMG comes from `apps/desktop/scripts/mac-release.mjs`, which takes
the signing identity, team, and provisioning profiles entirely from the
environment.
