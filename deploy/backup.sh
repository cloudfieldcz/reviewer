#!/usr/bin/env bash
# Copies Reviewer's data (a dump of the Postgres database and the uploaded sites) from a Docker host
# to a local tar.gz, or puts such an archive back. Together with deploy/.env this is everything a
# move to another host needs: deploy there, restore, point DNS at it.
#
#   SSH_TARGET=azureuser@reviewer.example.com deploy/backup.sh                   # → reviewer-data-<date>.tar.gz
#   SSH_TARGET=admin@nas.example.com deploy/backup.sh restore reviewer-data-….tar.gz
#
# The app is stopped for the few seconds the copy takes, so the database and the sites match.
# Restore replaces the whole database and whatever the volume holds.
set -euo pipefail

: "${SSH_TARGET:?Set SSH_TARGET, e.g. azureuser@reviewer.example.com}"
VOLUME=${VOLUME:-reviewer_reviewer-data}   # compose project "reviewer" (the ~/reviewer folder) + volume name
HELPER=${HELPER_IMAGE:-redis:7-alpine}     # any image with tar that the host already has
DB=${DB_CONTAINER:-reviewer-postgres}
DUMP=reviewer.sql                          # the archive holds this file and data/, the volume

case ${1:-backup} in
  backup)
    out=${2:-reviewer-data-$(date +%Y%m%d-%H%M%S).tar.gz}
    ssh "$SSH_TARGET" "tmp=\$(mktemp -d) && docker stop reviewer >/dev/null && trap 'docker start reviewer >/dev/null; rm -rf \"\$tmp\"' EXIT && \
      docker exec $DB pg_dump -U reviewer --clean --if-exists --create reviewer > \"\$tmp/$DUMP\" && \
      docker run --rm -i -v $VOLUME:/b/data:ro --entrypoint sh $HELPER -c 'cat > /b/$DUMP && tar -C /b -czf - .' < \"\$tmp/$DUMP\"" > "$out"
    echo "Saved $out ($(du -h "$out" | cut -f1))"
    ;;
  restore)
    in=${2:?Usage: backup.sh restore <archive.tar.gz>}
    # Checked before anything is deleted: archives from the SQLite versions hold no dump.
    tar -tzf "$in" | grep -x "./$DUMP" >/dev/null || { echo "$in holds no $DUMP – not a backup of this version" >&2; exit 1; }
    ssh "$SSH_TARGET" "tmp=\$(mktemp -d) && docker stop reviewer >/dev/null && trap 'docker start reviewer >/dev/null; rm -rf \"\$tmp\"' EXIT && \
      docker run --rm -i -v $VOLUME:/b/data --entrypoint sh $HELPER -c 'find /b/data -mindepth 1 -delete && tar -C /b -xzf - && cat /b/$DUMP' > \"\$tmp/$DUMP\" && \
      docker exec -i $DB psql -q -v ON_ERROR_STOP=1 -U reviewer -d postgres < \"\$tmp/$DUMP\" >/dev/null" < "$in"
    echo "Restored $in into $DB and $VOLUME on $SSH_TARGET"
    ;;
  *)
    echo "Usage: backup.sh [backup [file] | restore <file>]" >&2
    exit 1
    ;;
esac
