#!/usr/bin/env bash
# Checks that a new Postgres image starts on the data of the old image, the way a
# deployment does it: same volume, mounted at /var/lib/postgresql (as in .deploy/).
#
# Usage: scripts/check-postgres-upgrade.sh <old-image> <new-image>
# Example: scripts/check-postgres-upgrade.sh postgres:18.7-alpine postgres:19.0-alpine
set -euo pipefail

OLD_IMAGE="${1:?old image}"
NEW_IMAGE="${2:?new image}"
NAME="pg-upgrade-check-$$"
VOLUME="${NAME}-data"

cleanup() {
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    docker volume rm -f "$VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Waits until Postgres answers a query. Fails when the container stops or restarts.
wait_ready() {
    for _ in $(seq 1 60); do
        if [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$NAME")" != 'true 0' ]; then
            break
        fi

        # TCP, not the socket: the first start runs a temporary server on the socket only.
        if docker exec "$NAME" psql -h 127.0.0.1 -U check -d check -tAc 'SELECT 1' >/dev/null 2>&1; then
            return 0
        fi

        sleep 1
    done

    echo "FAIL: '$1' did not start on the data of '$OLD_IMAGE'. Container log:"
    docker logs --tail 40 "$NAME" || true

    return 1
}

run() {
    docker run -d --name "$NAME" \
        -e POSTGRES_USER=check -e POSTGRES_PASSWORD=check -e POSTGRES_DB=check \
        -v "$VOLUME:/var/lib/postgresql" \
        "$1" >/dev/null
}

echo "Old image: $OLD_IMAGE"
echo "New image: $NEW_IMAGE"

run "$OLD_IMAGE"
wait_ready "$OLD_IMAGE"
docker exec "$NAME" psql -h 127.0.0.1 -U check -d check -qc "CREATE TABLE kept (v text); INSERT INTO kept VALUES ('row from the old image');"
docker stop "$NAME" >/dev/null
docker rm "$NAME" >/dev/null

run "$NEW_IMAGE"
wait_ready "$NEW_IMAGE"

if [ "$(docker exec "$NAME" psql -h 127.0.0.1 -U check -d check -tAc 'SELECT v FROM kept')" != 'row from the old image' ]; then
    echo "FAIL: '$NEW_IMAGE' started, but the data of '$OLD_IMAGE' is missing."
    exit 1
fi

echo "OK: '$NEW_IMAGE' starts on the data of '$OLD_IMAGE', and the data is kept."
