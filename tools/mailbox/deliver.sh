#!/bin/sh
# Delivers one new message to the synthetic mailbox, as if it arrived now.
# Usage: tools/mailbox/deliver.sh ["A subject"]
set -eu

here=$(cd "$(dirname "$0")" && pwd)
user=$(cat "$here/.run/user")
subject=${1:-A new message}
id=$(openssl rand -hex 8)

printf 'From: Greenway Market Example <hello@greenwaymarket.example.com>\r\nTo: Alex Morgan <alex@example.com>\r\nSubject: %s\r\nDate: %s\r\nMessage-ID: <delivered-%s@mailbox.example>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s.\r\n' \
  "$subject" "$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')" "$id" "$subject" |
  docker exec -i engram-mailbox doveadm save -u "$user" -m INBOX
echo "delivered: <delivered-$id@mailbox.example>"
