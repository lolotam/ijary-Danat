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
compose=(docker compose --ansi never --progress plain --env-file /dev/null -f dev-local/docker-compose.yml -f "$scratch/compose.yml")
services=(db auth rest storage realtime kong mailpit redis)
stage='فحص متطلبات العامل'
stack_started=0
bridge_pid=
app_pid=

# يحصر التنظيف في العمليات والمكدس اللذين أنشأتهما هذه المهمة.
cleanup() {
  local status=$? cleanup_status=0
  trap - EXIT
  if [[ -n $app_pid ]]; then kill "$app_pid" || true; fi
  if [[ -n $bridge_pid ]]; then kill "$bridge_pid" || true; fi
  if (( stack_started )); then
    compose_step down 45s down --volumes || cleanup_status=$?
    if (( status == 0 && cleanup_status != 0 )); then
      stage='تنظيف مكدس المهمة المؤقت'
      status=$cleanup_status
    fi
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

# يصنّف فشل Compose من المخرجات المحجوبة؛ لا يطبع منها أي نص أو قيمة.
compose_step() {
  local mode=$1 limit=$2 output status line category service candidate
  shift 2
  if output=$(timeout -k 5s "$limit" "${compose[@]}" "$@" 2>&1); then
    return 0
  else
    status=$?
  fi
  case $mode in
    config) category=CONFIG_REJECTED ;;
    up) category=SERVICE_START_FAILED ;;
    down) category=CLEANUP_FAILED ;;
  esac
  service=unknown
  while IFS= read -r line; do
    line=${line,,}
    line=${line#"${line%%[![:space:]]*}"}
    case $line in
      *'context canceled'*) continue ;;
      *'no space left on device'*) category=DISK_FULL ;;
      *'cannot connect to the docker daemon'*|*'docker daemon socket'*) category=DOCKER_DAEMON_UNAVAILABLE ;;
      *'too many requests'*|*'toomanyrequests'*) category=REGISTRY_RATE_LIMIT ;;
      *'pull access denied'*|*'unauthorized:'*|*'authentication required'*|*'denied: requested access'*) category=REGISTRY_ACCESS_DENIED ;;
      *'manifest unknown'*|*'no matching manifest'*|*'no such image'*) category=IMAGE_UNAVAILABLE ;;
      *'no such host'*|*'temporary failure in name resolution'*) category=DNS_LOOKUP_FAILED ;;
      *'i/o timeout'*|*'tls handshake timeout'*|*'context deadline exceeded'*) category=REQUEST_TIMEOUT ;;
      *'connection refused'*|*'connection reset by peer'*) category=CONNECTION_FAILED ;;
      *'unhealthy'*) category=SERVICE_UNHEALTHY ;;
      *'port is already allocated'*|*'address already in use'*) category=ADDRESS_IN_USE ;;
      *'invalid mount config'*|*'failed to mount'*) category=MOUNT_FAILED ;;
      *'invalid interpolation format'*|*'required variable'*) category=CONFIG_INTERPOLATION_FAILED ;;
      *'yaml:'*|*'validating '*|*'invalid compose project'*) category=CONFIG_INVALID ;;
      *'unknown flag:'*|*'unknown shorthand flag:'*) category=COMPOSE_OPTION_UNSUPPORTED ;;
      *' error '*|*' error'|*'error:'*|*'failed'*|*' exited'*) ;;
      *) continue ;;
    esac
    for candidate in "${services[@]}"; do
      case $line in
        "$candidate error"|"$candidate error "*|*"service \"$candidate\""*|*"container ${COMPOSE_PROJECT_NAME}-${candidate}-1 "*)
          service=$candidate
          break
          ;;
      esac
    done
  done <<< "$output"
  case $status in
    124) category=STAGE_TIMEOUT ;;
    137) category=STAGE_KILLED ;;
    126|127) category=COMMAND_UNAVAILABLE ;;
  esac
  printf 'P3 FAIL COMPOSE stage=%s service=%s category=%s exit=%d\n' "$mode" "$service" "$category" "$status" >&3
  return "$status"
}

# يقبل مرجعًا ثابتًا موسومًا من تعريف الخدمة نفسه، دون تحميل إعداد Compose أو بيئته.
service_image() {
  local service=$1 line in_services=0 in_service=0
  local literal='^    image:[[:blank:]]+([a-z0-9][a-z0-9./_-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]*)[[:blank:]]*$'
  while IFS= read -r line; do
    if (( ! in_services )); then
      if [[ $line == services: ]]; then in_services=1; fi
    elif [[ $line == [![:space:]#]* ]]; then
      break
    elif [[ $line == "  $service:" ]]; then
      in_service=1
    elif (( in_service )); then
      if [[ $line == '  '[![:space:]#]* ]]; then break; fi
      if [[ $line =~ $literal ]]; then
        printf '%s\n' "${BASH_REMATCH[1]}"
        return 0
      fi
    fi
  done < dev-local/docker-compose.yml
  return 1
}

# يحصر تشخيص السجل في فئات ثابتة ورمز HTTP مأخوذ من صيغة حالة صريحة.
report_image_pull_failure() {
  local service=$1 status=$2 output=${3,,} category=IMAGE_PULL_FAILED http=
  local http_status='(http/[0-9.]+|http|http status|status code|unexpected status|unexpected status from [[:alpha:]]+ request to [[:graph:]]+:)[:=]?[[:blank:]]+([1-5][0-9]{2})([^[:alnum:]]|$)'
  if [[ $output =~ $http_status ]]; then http=${BASH_REMATCH[2]}; fi
  case $http in
    429) category=REGISTRY_RATE_LIMIT ;;
    401|403) category=REGISTRY_ACCESS_DENIED ;;
    404) category=REGISTRY_NOT_FOUND ;;
    5??) category=REGISTRY_SERVER_ERROR ;;
    ?*) category=REGISTRY_HTTP_ERROR ;;
    '')
      case $output in
        *'no space left on device'*) category=DISK_FULL ;;
        *'cannot connect to the docker daemon'*|*'docker daemon socket'*) category=DOCKER_DAEMON_UNAVAILABLE ;;
        *'too many requests'*|*'toomanyrequests'*) category=REGISTRY_RATE_LIMIT ;;
        *'pull access denied'*|*'unauthorized:'*|*'authentication required'*|*'denied: requested access'*) category=REGISTRY_ACCESS_DENIED ;;
        *'manifest unknown'*|*'no matching manifest'*|*'no such image'*) category=IMAGE_UNAVAILABLE ;;
        *'no such host'*|*'temporary failure in name resolution'*|*'lookup '*'server misbehaving'*) category=DNS_LOOKUP_FAILED ;;
        *'tls:'*|*'tls handshake'*|*'x509:'*|*'certificate verify failed'*) category=TLS_FAILED ;;
        *'i/o timeout'*|*'context deadline exceeded'*) category=REQUEST_TIMEOUT ;;
        *'connection refused'*|*'connection reset by peer'*) category=CONNECTION_FAILED ;;
      esac
      ;;
  esac
  case $status in
    124) category=STAGE_TIMEOUT ;;
    137) category=STAGE_KILLED ;;
    126|127) category=COMMAND_UNAVAILABLE ;;
  esac
  printf 'P3 FAIL IMAGE_PULL service=%s category=%s%s exit=%d\n' \
    "$service" "$category" "${http:+ http=$http}" "$status" >&3
}

# يفحص كل صورة على حدة حتى لا يحجب فشل خدمة نتيجة خدمة أخرى.
pull_images() {
  local service image output status failed=0
  for service in "${services[@]}"; do
    if ! image=$(service_image "$service"); then
      printf 'P3 FAIL IMAGE_PULL service=%s category=IMAGE_REFERENCE_INVALID exit=1\n' "$service" >&3
      failed=1
    elif output=$(timeout -k 5s 5m docker image pull "$image" 2>&1); then
      continue
    else
      status=$?
      report_image_pull_failure "$service" "$status" "$output"
      failed=1
    fi
  done
  return "$failed"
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
  for service in "${services[@]}"; do
    printf '  %s:\n    <<: *quiet\n    ports: !reset []\n' "$service"
    if [[ $service == db ]]; then
      printf '    command: ["postgres", "-c", "config_file=/etc/postgresql/postgresql.conf", "-c", "log_min_messages=fatal", "-c", "track_functions=pl", "-c", "pg_stat_statements.track=all"]\n'
    elif [[ $service == realtime ]]; then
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

# يبلّغ عن حالة HTTP المقيّدة رقميًا بدل طباعة عنوان الطلب أو ردّه.
wait_http() {
  if wait_ready ready_http "$@"; then return 0; fi
  printf 'P3 FAIL HTTP_READINESS status=%s\n' "$last_http_status" >&3
  return 1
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
  local name=$1 limit=$2 start=$SECONDS status
  local -a codes=(0 0)
  printf 'P3 START: %s\n' "$name" >&3
  timeout -k 10s "$limit" node "scripts/phase3/$name.mjs" 2>&1 \
    | node scripts/phase3/ci-report.mjs "$name" >&3 || codes=("${PIPESTATUS[@]}")
  status=${codes[0]}
  if (( status == 0 )); then status=${codes[1]}; fi
  if (( status != 0 )); then
    printf 'P3 FAIL: %s (journey=%d; evidence=%d; %ds)\n' "$name" "${codes[@]}" "$((SECONDS - start))" >&3
    return "$status"
  fi
  printf 'P3 OK: %s (%ds)\n' "$name" "$((SECONDS - start))" >&3
}

phase 'فحص متطلبات العامل والمنافذ' prepare_tools
phase 'سحب صور خدمات الاختبار' pull_images
phase 'تثبيت اعتماديات المشروع' timeout -k 5s 3m bun install --frozen-lockfile
phase 'تثبيت playwright-core المؤقت' timeout -k 5s 2m npm install --prefix "$PHASE3_MODULES" \
  --registry https://registry.npmjs.org --ignore-scripts --no-audit --no-fund --save-exact playwright-core@1.58.2
phase 'تهيئة مفاتيح الاختبار المصطنعة' configure_environment
stage='تهيئة عزل Compose'
configure_compose > "$scratch/compose.yml"
phase 'فحص إعداد Compose' compose_step config 30s config -q
stack_started=1
phase 'تشغيل خدمات Compose المعزولة' compose_step up 5m up -d --pull never "${services[@]}"

stage='عنوان خدمة db في شبكة الاختبار'
db_ip=$(compose_ip db)
stage='عنوان خدمة kong في شبكة الاختبار'
kong_ip=$(compose_ip kong)
stage='عنوان خدمة redis في شبكة الاختبار'
redis_ip=$(compose_ip redis)
stage='فتح الجسر الحلقي للمكدس'
node scripts/phase3/ci-bridge.mjs "$db_ip" "$kong_ip" "$redis_ip" &
bridge_pid=$!
phase 'جاهزية Postgres عبر loopback' wait_ready timeout 5s node --input-type=module -e '
  import pg from "pg";
  const client = new pg.Client({ connectionString: process.env.PHASE3_DB_URL, ssl: false });
  await client.connect();
  try { await client.query("select 1"); } finally { await client.end(); }
'
phase 'جاهزية GoTrue عبر Kong' wait_http \
  -H "apikey: $ANON_KEY" "$SUPABASE_URL/auth/v1/health"
phase 'جاهزية Storage عبر Kong' wait_http \
  -H "apikey: $ANON_KEY" "$SUPABASE_URL/storage/v1/status"
phase 'جاهزية Redis' wait_ready redis_ready

phase 'ترحيل قاعدة الاختبار' apply_migrations
phase 'جاهزية مخطط PostgREST' wait_http \
  -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  "$SUPABASE_URL/rest/v1/companies?select=id&limit=1"

phase 'بناء تطبيق Nitro' timeout -k 5s 5m env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" \
  CI=true NITRO_PRESET=bun VITE_SUPABASE_URL="$VITE_SUPABASE_URL" \
  VITE_SUPABASE_PUBLISHABLE_KEY="$VITE_SUPABASE_PUBLISHABLE_KEY" bun run build
stage='تشغيل Nitro على loopback'
HOST=127.0.0.1 PORT=8080 NODE_ENV=production \
  bun --preload ./scripts/phase3/ci-app-network.mjs .output/server/index.mjs &
app_pid=$!
phase 'جاهزية تطبيق المنصة' wait_http \
  --resolve admin.localhost:8080:127.0.0.1 http://admin.localhost:8080/platform/login

stage='نتيجة رحلتي القبول'
failed=0
worker_status=0
journey auth 8m || failed=$?
PHASE3_SC006_TIMEOUT=45s journey worker 12m || worker_status=$?
if (( failed == 0 )); then failed=$worker_status; fi
exit "$failed"
