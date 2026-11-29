#!/bin/sh
# Stops the synthetic mailbox's server and removes what the run wrote.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
docker rm -f engram-mailbox >/dev/null 2>&1 || true
rm -rf "$here/.run"
echo "the mail server is stopped, and its password and certificate are removed"
