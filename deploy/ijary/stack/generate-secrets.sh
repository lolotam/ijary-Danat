#!/usr/bin/env bash
# Writes the IJARY stack's secrets to /etc/dokploy/ijary-env/*.env on the server, once.
#
# Run it as root on the host that runs deploy/ijary/stack.compose.yml, before
# the first deploy. It generates every secret on the server and prints none of
# them: only the names of the files it wrote. It refuses to run when
# /etc/dokploy/ijary-env/ already holds env files, because regenerating the JWT secret or
# the master key would lock out every session and every encrypted
# company_secrets row. To rotate one value, edit its file by hand.
#
# Files (mode 600, owner root):
#   db.env       POSTGRES_PASSWORD, PGPASSWORD, JWT_SECRET
#   auth.env     GOTRUE_DB_DATABASE_URL, GOTRUE_JWT_SECRET
#   rest.env     PGRST_DB_URI, PGRST_JWT_SECRET, PGRST_APP_SETTINGS_JWT_SECRET
#   storage.env  ANON_KEY, SERVICE_KEY, PGRST_JWT_SECRET, AUTH_JWT_SECRET, DATABASE_URL
#   kong.env     SUPABASE_ANON_KEY, SUPABASE_SERVICE_KEY
#   redis.env    REDIS_PASSWORD
#   app.env      the web app's and worker's server-only names (see README)
set -euo pipefail
umask 077

OUT_DIR="${IJARY_ENV_DIR:-/etc/dokploy/ijary-env}"
DB_HOST="ijary-db"

# يولّد سلسلة عشوائية آمنة للاستخدام في كلمات المرور (حروف وأرقام فقط).
#
# Letters and digits only, so the value is safe inside a postgres:// URL and
# a redis:// URL without percent-encoding.
random_alnum() {
  openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "$1"
}

# يحوّل المدخل القياسي إلى base64url بدون حشو، كما يطلبه توقيع JWT.
b64url() {
  openssl base64 -A | tr '+/' '-_' | tr -d '='
}

# يوقّع JWT من نوع HS256 لدور Supabase المعطى (anon أو service_role) بالسر المعطى.
#
# Ten-year expiry, as the Supabase self-hosting guide issues its two API keys.
sign_role_jwt() {
  local role="$1" secret="$2" now exp header payload signature
  now="$(date +%s)"
  exp="$((now + 10 * 365 * 24 * 3600))"
  header="$(printf '%s' '{"alg":"HS256","typ":"JWT"}' | b64url)"
  payload="$(printf '{"role":"%s","iss":"supabase","iat":%s,"exp":%s}' "$role" "$now" "$exp" | b64url)"
  signature="$(printf '%s' "$header.$payload" | openssl dgst -sha256 -hmac "$secret" -binary | b64url)"
  printf '%s.%s.%s' "$header" "$payload" "$signature"
}

# يكتب ملف env واحد من أسطر KEY=VALUE الممررة، بصلاحية 600.
write_env_file() {
  local name="$1"
  shift
  printf '%s\n' "$@" > "$OUT_DIR/$name"
  chmod 600 "$OUT_DIR/$name"
  echo "wrote $OUT_DIR/$name"
}

# يتوقف إذا كانت ملفات الأسرار موجودة مسبقًا، حتى لا تُستبدل أسرار قيد الاستخدام.
refuse_if_present() {
  if compgen -G "$OUT_DIR/*.env" > /dev/null; then
    echo "refusing: $OUT_DIR already has env files; edit them by hand instead" >&2
    exit 1
  fi
}

# ينشئ كل الأسرار ويكتب ملفات env للخدمات السبع.
main() {
  mkdir -p "$OUT_DIR"
  chmod 700 "$OUT_DIR"
  refuse_if_present

  local pg_pass jwt_secret anon_key service_key redis_pass
  pg_pass="$(random_alnum 40)"
  jwt_secret="$(random_alnum 48)"
  anon_key="$(sign_role_jwt anon "$jwt_secret")"
  service_key="$(sign_role_jwt service_role "$jwt_secret")"
  redis_pass="$(random_alnum 40)"

  write_env_file db.env \
    "POSTGRES_PASSWORD=$pg_pass" \
    "PGPASSWORD=$pg_pass" \
    "JWT_SECRET=$jwt_secret"

  write_env_file auth.env \
    "GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:$pg_pass@$DB_HOST:5432/postgres" \
    "GOTRUE_JWT_SECRET=$jwt_secret"

  write_env_file rest.env \
    "PGRST_DB_URI=postgres://authenticator:$pg_pass@$DB_HOST:5432/postgres" \
    "PGRST_JWT_SECRET=$jwt_secret" \
    "PGRST_APP_SETTINGS_JWT_SECRET=$jwt_secret"

  write_env_file storage.env \
    "ANON_KEY=$anon_key" \
    "SERVICE_KEY=$service_key" \
    "PGRST_JWT_SECRET=$jwt_secret" \
    "AUTH_JWT_SECRET=$jwt_secret" \
    "DATABASE_URL=postgres://supabase_storage_admin:$pg_pass@$DB_HOST:5432/postgres"

  write_env_file kong.env \
    "SUPABASE_ANON_KEY=$anon_key" \
    "SUPABASE_SERVICE_KEY=$service_key"

  write_env_file redis.env \
    "REDIS_PASSWORD=$redis_pass"

  write_env_file app.env \
    "SUPABASE_PUBLISHABLE_KEY=$anon_key" \
    "SUPABASE_ANON_KEY=$anon_key" \
    "SUPABASE_SERVICE_ROLE_KEY=$service_key" \
    "SUPABASE_JWT_SECRET=$jwt_secret" \
    "INTEGRATIONS_MASTER_KEY=$(openssl rand -base64 32)" \
    "MFA_RECOVERY_CODE_PEPPER=$(openssl rand -base64 32)" \
    "CRON_SECRET=$(random_alnum 48)" \
    "REDIS_URL=redis://:$redis_pass@ijary-redis:6379"
}

main "$@"
