#!/bin/sh
# Checks the built image in the two ways it is used: test/image.sh <image>
set -eu
image=$1
key=$(openssl genrsa 2048 2>/dev/null)
containers=""
trap 'for c in $containers; do docker rm -f "$c" >/dev/null 2>&1 || true; done' EXIT

# Action mode: the runner owns the GITHUB_OUTPUT file (uid 1001, mode 644), so
# the image's default user has to be root, as GitHub requires of Docker actions.
docker run --rm --entrypoint sh "$image" -c '
  mkdir /command-files && touch /command-files/output &&
  chown 1001:1001 /command-files/output && chmod 644 /command-files/output &&
  echo passed=true >> /command-files/output'
echo "ok: the default user can write the runner's output file"

# Server mode: started as root it must drop to an unprivileged user; started the
# way the Helm chart does it must work as is. Both must stop on SIGTERM.
check_server() {
  c=$(docker run -d "$@" -e APP_ID=1 -e WEBHOOK_SECRET=test -e PRIVATE_KEY="$key" "$image")
  containers="$containers $c"
  tries=0
  until docker exec "$c" wget -qO- http://127.0.0.1:3000/readyz >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { docker logs "$c"; echo "server never became ready"; exit 1; }
    sleep 1
  done
  # Real, effective, saved and filesystem ids, the extra groups, and no capabilities.
  ids=$(docker exec "$c" awk '/^(Uid|Gid|Groups|CapEff|CapPrm):/ { $1 = ""; print }' /proc/1/status | xargs)
  case "$ids" in
    "1000 1000 1000 1000 1000 1000 1000 1000 "*"1000 0000000000000000 0000000000000000") ;;
    *) echo "server is still privileged: $ids"; exit 1 ;;
  esac
  docker stop -t 15 "$c" >/dev/null
  code=$(docker inspect -f '{{.State.ExitCode}}' "$c")
  [ "$code" = 0 ] || { docker logs "$c"; echo "server exited $code on SIGTERM, expected 0"; exit 1; }
}

check_server
echo "ok: the server drops root and stops cleanly"
check_server --user 1000:1000 --read-only --cap-drop ALL
echo "ok: the server runs unprivileged on a read-only filesystem"
