#!/usr/bin/env bash
set +x
set -euo pipefail

if [[ ${CI:-} != true || ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ||
      ${RUNNER_OS:-} != Linux || ${RUNNER_TEMP:-} != /* ]]; then
  printf 'P3 FAIL: التشغيل مخصص لعامل GitHub المستضاف والمؤقت.\n' >&2
  exit 1
fi

# لا ترث العمليات مفاتيح أو إعدادات الوكيل أو Docker من بيئة المهمة.
if [[ ${1:-} != isolated ]]; then
  exec env -i PATH="$PATH" LANG=C.UTF-8 CI=true GITHUB_ACTIONS=true \
    RUNNER_ENVIRONMENT=github-hosted RUNNER_OS=Linux RUNNER_TEMP="$RUNNER_TEMP" \
    bash "$0" isolated
fi

umask 077
exec 3>&1
exec >/dev/null 2>&1
cd -- "$(dirname -- "$0")/../.."
scratch=$(mktemp -d "$RUNNER_TEMP/ijary-p3.XXXXXXXX")
export HOME="$scratch/home" TMPDIR="$scratch/tmp"
export COMPOSE_PROJECT_NAME="ijary-p3-${scratch##*.}"
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME,,}
export COMPOSE_DISABLE_ENV_FILE=1 DOCKER_HOST=unix:///var/run/docker.sock
compose=(docker compose --env-file /dev/null -f dev-local/docker-compose.yml -f "$scratch/compose.yml")
stage='فحص متطلبات العامل'
stack_started=0
bridge_pid=
app_pid=

# يحصر التنظيف في العمليات والمكدس اللذين أنشأتهما هذه المهمة.
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n $app_pid ]]; then kill "$app_pid" || true; fi
  if [[ -n $bridge_pid ]]; then kill "$bridge_pid" || true; fi
  if (( stack_started )) && ! timeout -k 5s 45s "${compose[@]}" down --volumes; then
    printf 'P3 FAIL: تعذّر تنظيف مكدس المهمة المؤقت.\n' >&3
    status=1
  fi
  rm -rf -- "$scratch"
  if (( status != 0 )); then printf 'P3 FAIL: %s (%d)\n' "$stage" "$status" >&3; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# يعزل الاعتماديات عن ملفات إعداد المشروع ويرفض ملفات البيئة قبل أي بناء أو تشغيل.
prepare_tools() {
  mkdir -p -- "$HOME" "$TMPDIR" "$scratch/playwright"
  local file
  for file in .env .env.* dev-local/.env dev-local/.env.*; do
    [[ $file == .env.example ]] && continue
    if [[ -e $file || -L $file ]]; then return 1; fi
  done
  [[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]]
  CHROME_BIN="$PWD/scripts/phase3/ci-chrome.sh"
  "$CHROME_BIN" --version
  export CHROME_BIN CHROMIUM_PATH="$CHROME_BIN" PHASE3_MODULES="$scratch/playwright"
  export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
  # يملك كل فحص المنافذ الثابتة وحده؛ لا نحاول تحرير منفذ تشغله خدمة أخرى.
  local listeners
  listeners=$(ss -H -ltn '( sport = :8080 or sport = :54321 or sport = :54322 or sport = :56380 or sport = :18081 or sport = :18082 )')
  [[ -z $listeners ]]
}

# يعلن اسم المرحلة ومدتها من دون تمرير سجلات الأوامر الفرعية.
phase() {
  stage=$1
  shift
  local start=$SECONDS
  printf 'P3 START: %s\n' "$stage" >&3
  "$@"
  printf 'P3 OK: %s (%ds)\n' "$stage" "$((SECONDS - start))" >&3
}

# يولّد مفاتيح المكدس ويصدّرها بعد تنزيل الاعتماديات، دون كتابتها على القرص.
configure_environment() {
  local generated
  local -a keys
  generated=$(node scripts/phase3/ci-keys.mjs)
  mapfile -t keys <<< "$generated"
  [[ ${#keys[@]} -eq 10 ]]
  export POSTGRES_PASSWORD=${keys[0]} JWT_SECRET=${keys[1]}
  export ANON_KEY=${keys[2]} SERVICE_ROLE_KEY=${keys[3]} SECRET_KEY_BASE=${keys[4]}
  export INTEGRATIONS_MASTER_KEY=${keys[5]} MFA_RECOVERY_CODE_PEPPER=${keys[6]} CRON_SECRET=${keys[7]}
  export RESEND_API_KEY=${keys[8]} EVOLUTION_API_KEY=${keys[9]}
  export PHASE3_DB_URL="postgres://postgres:$POSTGRES_PASSWORD@127.0.0.1:54322/postgres"
  export PHASE3_ISOLATED=1 SUPABASE_URL=http://127.0.0.1:54321 REDIS_URL=redis://127.0.0.1:56380
  export SUPABASE_JWT_SECRET="$JWT_SECRET" SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY"
  export SUPABASE_PUBLISHABLE_KEY="$ANON_KEY"
  export VITE_SUPABASE_URL="$SUPABASE_URL" VITE_SUPABASE_PUBLISHABLE_KEY="$ANON_KEY"
  export PLATFORM_ROOT_HOST=localhost PLATFORM_ADMIN_HOST=admin.localhost TRUST_FORWARDED_HOST=false
  export APP_BASE_URL=http://localhost:8080 PLATFORM_EMAIL_PROVIDER=resend
  export PLATFORM_EMAIL_FROM=notify@example.invalid EVOLUTION_API_URL=http://127.0.0.1:18081
}

# يمنع خروج الحاويات ويستبدل المنافذ المنشورة بجسر حلقي، مع إبقاء اسم DNS الذي يحتاجه Kong.
configure_compose() {
  local service
  printf 'x-quiet: &quiet\n  logging: {driver: "none"}\nservices:\n'
  for service in db auth rest storage realtime kong mailpit redis; do
    printf '  %s:\n    <<: *quiet\n    ports: !reset []\n' "$service"
    if [[ $service == realtime ]]; then
      printf '    container_name: !reset null\n    networks:\n      default:\n        aliases: [realtime-dev.supabase-realtime]\n'
    fi
  done
  printf 'networks:\n  default:\n    internal: true\n'
}

# يتأكد من نجاح الاستجابة الفعلية قبل الانتقال، دون اتباع التحويلات أو قراءة جسم الرد.
ready_http() {
  local status
  last_http_status=000
  status=$(curl --silent --max-time 3 --noproxy '*' --output /dev/null --write-out '%{http_code}' "$@") || return
  [[ $status =~ ^[0-9]{3}$ ]] || return 1
  last_http_status=$status
  [[ $status == 200 ]]
}

# يمنح بدء الخدمات مهلة محدودة حتى لو ظلت الحاوية قيد التشغيل وهي غير جاهزة.
wait_ready() {
  local deadline=$((SECONDS + 100))
  until "$@"; do
    if (( SECONDS >= deadline )); then return 1; fi
    sleep 2
  done
}

# يقرأ العنوان من شبكة Compose الخاصة بالمهمة فقط.
compose_ip() {
  local container
  container=$(timeout 10s "${compose[@]}" ps -q "$1")
  [[ $container =~ ^[0-9a-f]{12,64}$ ]] || return 1
  timeout 10s docker inspect --format \
    "{{(index .NetworkSettings.Networks \"${COMPOSE_PROJECT_NAME}_default\").IPAddress}}" "$container"
}

# لا يمرّر أخطاء SQL؛ يظهر مسار الترحيل المسموح وحده إذا أبلغ سكربت المشروع عن فشله.
report_migration() {
  local line
  local failed='^✗ failed: ((db|supabase)/migrations/[0-9]+[a-zA-Z0-9_.-]*\.sql)$'
  while IFS= read -r line; do
    if [[ $line =~ $failed ]]; then printf 'P3 FAIL: %s\n' "${BASH_REMATCH[1]}" >&3; fi
  done
}

# يشترط جواب Redis الإيجابي؛ نجاح تشغيل redis-cli وحده لا يثبت الجاهزية.
redis_ready() {
  local pong
  pong=$(timeout 5s "${compose[@]}" exec -T redis redis-cli ping) || return
  [[ $pong == PONG ]]
}

# يحافظ على خروج الترحيل غير الصفري مع حجب كل سجلاته الخام.
apply_migrations() {
  timeout -k 5s 6m bash dev-local/migrate.sh 2>&1 | report_migration
}

# يشغّل الرحلة بمهلتها المستقلة ويحافظ على فشلها حتى إن نجح مرشّح المخرجات.
journey() {
  local name=$1 limit=$2 start=$SECONDS status=0
  printf 'P3 START: %s\n' "$name" >&3
  timeout -k 10s "$limit" node "scripts/phase3/$name.mjs" 2>&1 \
    | node scripts/phase3/ci-report.mjs >&3 || status=$?
  if (( status != 0 )); then
    printf 'P3 FAIL: %s (%d؛ %ds)\n' "$name" "$status" "$((SECONDS - start))" >&3
    return 1
  fi
  printf 'P3 OK: %s (%ds)\n' "$name" "$((SECONDS - start))" >&3
}

phase 'فحص متطلبات العامل والمنافذ' prepare_tools
phase 'تثبيت اعتماديات المشروع' timeout -k 5s 3m bun install --frozen-lockfile
phase 'تثبيت playwright-core المؤقت' timeout -k 5s 2m npm install --prefix "$PHASE3_MODULES" \
  --registry https://registry.npmjs.org --ignore-scripts --no-audit --no-fund --save-exact playwright-core@1.58.2
phase 'تهيئة مفاتيح الاختبار المصطنعة' configure_environment
configure_compose > "$scratch/compose.yml"
stack_started=1
phase 'تشغيل خدمات Compose المعزولة' timeout -k 5s 5m "${compose[@]}" up -d \
  db auth rest storage realtime kong mailpit redis

stage='فتح الجسر الحلقي للمكدس'
db_ip=$(compose_ip db)
kong_ip=$(compose_ip kong)
redis_ip=$(compose_ip redis)
node scripts/phase3/ci-bridge.mjs "$db_ip" "$kong_ip" "$redis_ip" &
bridge_pid=$!
phase 'جاهزية Postgres عبر loopback' wait_ready timeout 5s node --input-type=module -e '
  import pg from "pg";
  const client = new pg.Client({ connectionString: process.env.PHASE3_DB_URL, ssl: false });
  await client.connect();
  try { await client.query("select 1"); } finally { await client.end(); }
'
phase 'جاهزية GoTrue عبر Kong' wait_ready ready_http \
  -H "apikey: $ANON_KEY" "$SUPABASE_URL/auth/v1/health"
phase 'جاهزية Storage عبر Kong' wait_ready ready_http \
  -H "apikey: $ANON_KEY" "$SUPABASE_URL/storage/v1/status"
phase 'جاهزية Redis' wait_ready redis_ready

phase 'ترحيل قاعدة الاختبار' apply_migrations
phase 'جاهزية مخطط PostgREST' wait_ready ready_http \
  -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  "$SUPABASE_URL/rest/v1/companies?select=id&limit=1"

phase 'بناء تطبيق Nitro' timeout -k 5s 5m env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" \
  CI=true NITRO_PRESET=bun VITE_SUPABASE_URL="$VITE_SUPABASE_URL" \
  VITE_SUPABASE_PUBLISHABLE_KEY="$VITE_SUPABASE_PUBLISHABLE_KEY" bun run build
stage='تشغيل Nitro على loopback'
HOST=127.0.0.1 PORT=8080 NODE_ENV=production \
  bun --preload ./scripts/phase3/ci-app-network.mjs .output/server/index.mjs &
app_pid=$!
stage='جاهزية تطبيق المنصة'
printf 'P3 START: %s\n' "$stage" >&3
if ! wait_ready ready_http \
  --resolve admin.localhost:8080:127.0.0.1 http://admin.localhost:8080/platform/login; then
  printf 'P3 FAIL: آخر رمز HTTP لجاهزية المنصة: %s (000 يعني عدم الحصول على استجابة)\n' \
    "$last_http_status" >&3
  exit 1
fi
printf 'P3 OK: %s\n' "$stage" >&3

stage='نتيجة رحلتي القبول'
failed=0
journey auth 8m || failed=1
journey worker 12m || failed=1
exit "$failed"
