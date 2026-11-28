#!/usr/bin/env bash
# Applies IJARY SQL migrations to the stack's Postgres container on the server.
#
# Usage, from the repository checkout on the server:
#   bash deploy/ijary/stack/apply-migrations.sh --fresh
#       Builds an empty database: every db/migrations/*.sql in numeric order
#       (sort -V, as db/README.md requires), then supabase/migrations/*.sql.
#       Refuses when public.companies already exists.
#   bash deploy/ijary/stack/apply-migrations.sh db/migrations/344_x.sql ...
#       Applies the named reviewed files, in the order given.
#
# Each file runs with ON_ERROR_STOP and no wrapping transaction, exactly as
# scripts/test-db.sh builds the test database: several migrations add enum
# values with ALTER TYPE ... ADD VALUE and then use them, which one wrapping
# transaction would reject. PostgREST reloads its schema cache at the end.
# GoTrue and Storage must have started once
# before --fresh, because the migrations reference the auth and storage
# schemas those services create. Take a pg_dump before applying to a database
# that holds data: schema changes are not reversible.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"

# يجد حاوية Postgres الخاصة بـ IJARY عبر وسم خدمة compose، ويتوقف إن لم توجد واحدة بالضبط.
find_db_container() {
  local ids
  ids="$(docker ps -q --filter label=com.docker.compose.service=ijary-db)"
  if [[ "$(printf '%s\n' "$ids" | grep -c .)" -ne 1 ]]; then
    echo "expected exactly one running ijary-db container, found: ${ids:-none}" >&2
    exit 1
  fi
  printf '%s' "$ids"
}

# ينفّذ psql داخل الحاوية بمستخدم postgres، ويمرر بقية الوسائط كما هي.
#
# PGPASSWORD is already in the container's environment (db.env), so no
# secret crosses this script.
db_psql() {
  docker exec -i -e PGOPTIONS="-c client_min_messages=warning" "$DB_CONTAINER" \
    psql -h localhost -U postgres -d postgres "$@"
}

# يطبّق ملف migration واحدًا ويتوقف عند أول خطأ، ثم يطبع اسمه.
apply_file() {
  local file="$1"
  db_psql -v ON_ERROR_STOP=1 -q < "$file" > /dev/null
  echo "applied $(basename "$file")"
}

# يسرد ملفات الـ migrations الكاملة بالترتيب الرقمي ثم ملفات supabase/migrations.
all_migrations() {
  ls "$REPO_ROOT"/db/migrations/*.sql | sort -V
  if compgen -G "$REPO_ROOT/supabase/migrations/*.sql" > /dev/null; then
    ls "$REPO_ROOT"/supabase/migrations/*.sql | sort -V
  fi
}

# يتوقف إذا كانت القاعدة مبنية مسبقًا، حتى لا يُعاد تشغيل migrations غير قابلة للتكرار.
refuse_if_built() {
  local exists
  exists="$(db_psql -Atc "select to_regclass('public.companies') is not null")"
  if [[ "$exists" == "t" ]]; then
    echo "refusing --fresh: public.companies already exists" >&2
    exit 1
  fi
}

# يقرأ الوسائط ويطبّق الملفات المطلوبة ثم يعيد تحميل مخطط PostgREST.
main() {
  DB_CONTAINER="$(find_db_container)"
  local files=()
  if [[ "${1:-}" == "--fresh" ]]; then
    refuse_if_built
    mapfile -t files < <(all_migrations)
  elif [[ $# -gt 0 ]]; then
    files=("$@")
  else
    echo "usage: $0 --fresh | <migration.sql>..." >&2
    exit 2
  fi
  for file in "${files[@]}"; do
    apply_file "$file"
  done
  db_psql -c "notify pgrst, 'reload schema';" > /dev/null
  echo "done: ${#files[@]} file(s); PostgREST schema reload sent"
}

main "$@"
