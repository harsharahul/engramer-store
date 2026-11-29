#!/usr/bin/env node
/**
 * Writes the messages of a synthetic mailbox, one .eml file each, for the
 * local mail server that start.sh runs. About 200 messages:
 *
 * - the Timeline's fixture (bookings with schema.org data, bills,
 *   deliveries, an invite), moved in time so that its trip is under way on
 *   the day of the check;
 * - ordinary mail spread over the last 400 days, so some of it lies before
 *   the 12 months a first fetch takes;
 * - a few messages with an attachment, and one of about 9 MB, which is
 *   fetched in more than one range.
 *
 * Every name, number and address is invented.
 *
 * Usage: node tools/mailbox/fill.mjs <out-dir>
 * A file is named <seconds since 1970>-<number>.eml: the first part is the
 * time the server is told the message arrived, and the names sort oldest
 * first, so the server numbers the messages in the order of their days.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const out = process.argv[2];
if (!out) {
  console.error("usage: node tools/mailbox/fill.mjs <out-dir>");
  process.exit(1);
}
const here = dirname(fileURLToPath(import.meta.url));
const DAY = 86_400_000;
const now = Date.now();
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

let count = 0;
function write(raw, arrivedMs) {
  const arrived = Math.floor(Math.min(arrivedMs, now - 60_000) / 1000);
  count++;
  writeFileSync(join(out, `${String(arrived).padStart(10, "0")}-${String(count).padStart(4, "0")}.eml`), raw);
}

// The Timeline's fixture, with the second night of its Lisbon stay today.
const mbox = join(out, "fixture.mbox");
const shift = Math.round((now - Date.UTC(2026, 10, 14)) / DAY);
execFileSync(process.execPath, [join(here, "../../apps/web/scripts/timeline-fixture.mjs"), mbox, "--shift-days", String(shift)], {
  stdio: "ignore",
});
for (const piece of readFileSync(mbox, "utf8").split(/^From fixture@example\.com .*\n/m)) {
  const raw = piece.replace(/^>From /gm, "From ").trimEnd();
  if (!raw) {
    continue;
  }
  const date = Date.parse(/^Date: (.*)$/m.exec(raw)?.[1] ?? "");
  write(`${raw}\r\n`, Number.isFinite(date) ? date : now - DAY);
}
rmSync(mbox);
const fromFixture = count;

const SENDERS = [
  ["Harbour Books Example", "orders@harbourbooks.example.com"],
  ["Northside Gym Example", "members@northsidegym.example.com"],
  ["City Library Example", "notices@citylibrary.example.com"],
  ["Greenway Market Example", "hello@greenwaymarket.example.com"],
  ["Riverside Clinic Example", "desk@riversideclinic.example.com"],
  ["Morgan Family", "jamie.morgan@example.com"],
];
const TOPICS = ["Your weekly digest", "Receipt", "A note about your account", "Opening hours", "Thank you", "Reminder"];

function ordinary(index, arrived, attachment) {
  const [name, address] = SENDERS[index % SENDERS.length];
  const subject = `${TOPICS[index % TOPICS.length]} ${1000 + index}`;
  const head = [
    `From: ${name} <${address}>`,
    "To: Alex Morgan <alex@example.com>",
    `Subject: ${subject}`,
    `Date: ${new Date(arrived).toUTCString()}`,
    `Message-ID: <mailbox-${index}@mailbox.example>`,
    "MIME-Version: 1.0",
  ];
  const text = `${subject}.\r\n\r\nThis message is part of a synthetic mailbox. Line ${index}.\r\n`;
  if (!attachment) {
    return [...head, "Content-Type: text/plain; charset=utf-8", "", text].join("\r\n");
  }
  const boundary = `mailbox-${index}`;
  const encoded = attachment.bytes.toString("base64").replace(/(.{76})/g, "$1\r\n");
  return [
    ...head,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
    `--${boundary}`,
    `Content-Type: ${attachment.type}; name="${attachment.name}"`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${attachment.name}"`,
    "",
    encoded,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

/** Bytes that no two places of which look alike, so a range fetched from the wrong place shows. */
function pattern(length) {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = (i * 31) ^ (i >>> 8) ^ (i >>> 16);
  }
  return bytes;
}

const ORDINARY = 175;
for (let index = 0; index < ORDINARY; index++) {
  const arrived = now - 400 * DAY + Math.floor((index / ORDINARY) * 399 * DAY);
  const attachment =
    index % 30 === 7 ? { name: `notes-${index}.txt`, type: "text/plain", bytes: Buffer.from(`Notes ${index}\n`.repeat(40)) } : undefined;
  write(ordinary(index, arrived, attachment), arrived);
}
// One message that does not fit one range of a fetch.
write(
  ordinary(900, now - 20 * DAY, { name: "scan-900.bin", type: "application/octet-stream", bytes: pattern(9 * 1024 * 1024) }),
  now - 20 * DAY,
);

console.log(`wrote ${count} messages to ${out} (${fromFixture} from the Timeline's fixture)`);
