#!/bin/sh
# Starts a mail server (Dovecot) in a container on this computer, with one
# synthetic mailbox of about 200 messages, for checking the mail reader and
# the Mac app against a real IMAP server. It listens on 127.0.0.1 only.
#
# Usage: tools/mailbox/start.sh
# Then:  tools/mailbox/deliver.sh "A subject"   (one new message, now)
#        tools/mailbox/stop.sh
#
# The run's password and its certificate are written to tools/mailbox/.run
# (ignored by git). The password is never printed.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
run="$here/.run"
name=engram-mailbox
port=${MAILBOX_PORT:-3993}
user=${MAILBOX_USER:-alex@example.com}

mkdir -p "$run"
chmod 700 "$run"
if [ ! -f "$run/password" ]; then
  (umask 077 && openssl rand -hex 12 >"$run/password")
fi
if [ ! -f "$run/cert.pem" ]; then
  # A certificate for this server on localhost, 30 days, and for nothing
  # else: it is not a certificate authority, so trusting it cannot vouch
  # for any other name. Its name says what it is, so it is found again.
  # The key is read in the container by the server's own user; the
  # directory that holds it is closed to other users of this computer.
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
    -subj "/CN=Engram mailbox check" \
    -addext "basicConstraints=critical,CA:FALSE" \
    -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
    -addext "extendedKeyUsage=serverAuth" \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
    -keyout "$run/key.pem" -out "$run/cert.pem" 2>/dev/null
  chmod 644 "$run/key.pem" "$run/cert.pem"
fi
# The server takes the mailbox's password from its environment.
(umask 077 && printf 'USER_PASSWORD=%s\n' "$(cat "$run/password")" >"$run/env")
printf '%s\n' "$user" >"$run/user"
printf '%s\n' "$port" >"$run/port"

docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --name "$name" -p "127.0.0.1:$port:31993" --env-file "$run/env" \
  -v "$run/cert.pem:/etc/dovecot/ssl/tls.crt:ro" \
  -v "$run/key.pem:/etc/dovecot/ssl/tls.key:ro" \
  dovecot/dovecot:latest >/dev/null

tries=0
until docker exec "$name" doveadm user "$user" >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -gt 40 ]; then
    echo "the mail server did not start; see: docker logs $name" >&2
    exit 1
  fi
  sleep 0.5
done

node "$here/fill.mjs" "$run/mail"
docker cp "$run/mail" "$name:/tmp/mail" >/dev/null
# Oldest first, each with the time it arrived, so UIDs follow the days.
# The container has a shell and the server's own tools, and little else.
docker exec "$name" sh -c '
  for file in /tmp/mail/*.eml; do
    base=${file##*/}
    arrived=${base%%-*}
    while [ "${arrived#0}" != "$arrived" ]; do arrived=${arrived#0}; done
    doveadm save -u "$0" -m INBOX -r "$arrived" "$file" || exit 1
  done' "$user"
rm -rf "$run/mail"

held=$(docker exec "$name" doveadm -f flow mailbox status -u "$user" messages INBOX)
echo "mail server: localhost:$port (IMAP over TLS), user $user, ${held}"
echo "password:    in $run/password"
echo "certificate: $run/cert.pem (made for this check, valid 30 days)"
