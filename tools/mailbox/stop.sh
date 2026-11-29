#!/bin/sh
# Stops the synthetic mailbox's server and removes what the run wrote.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
docker rm -f engram-mailbox >/dev/null 2>&1 || true
rm -rf "$here/.run"
echo "the mail server is stopped, and its password and certificate are removed"
if security find-certificate -c "Engram mailbox check" >/dev/null 2>&1; then
  echo "the certificate \"Engram mailbox check\" is still in a keychain of this Mac; remove it:"
  echo "  security delete-certificate -c \"Engram mailbox check\" ~/Library/Keychains/login.keychain-db"
fi
