#!/usr/bin/env bash
# Writes the IJARY stack's nine secrets to one file on the server, once, for
# pasting into the compose's Environment tab in Dokploy.
#
# Run it as root on any host with openssl, before the first deploy. It
# generates every secret and prints none of them: only the path it wrote. It
# refuses to overwrite an existing file. Once the stack is deployed, never run
# it to "refresh" the values: a new JWT secret or master key would lock out
# every session and every encrypted company_secrets row. To rotate one value,
# edit it in Dokploy and redeploy.
#
# Output (mode 600, owner root), one KEY=VALUE per line:
#   POSTGRES_PASSWORD, JWT_SECRET, ANON_KEY, SERVICE_ROLE_KEY, REDIS_PASSWORD,
#   INTEGRATIONS_MASTER_KEY, MFA_RECOVERY_CODE_PEPPER, CRON_SECRET,
#   EVOLUTION_API_KEY
# deploy/ijary/stack.compose.yml hands each service the ones it uses.
# Delete the file once its content is saved in Dokploy.
set -euo pipefail
umask 077

OUT_FILE="${IJARY_DOKPLOY_ENV:-/root/ijary-dokploy.env}"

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

# يتوقف إذا كان ملف الأسرار موجودًا مسبقًا، حتى لا تُستبدل أسرار قيد الاستخدام.
refuse_if_present() {
  if [ -e "$OUT_FILE" ]; then
    echo "refusing: $OUT_FILE already exists" >&2
    exit 1
  fi
}

# ينشئ الأسرار التسعة ويكتبها في ملف واحد جاهز للصق في Dokploy.
main() {
  refuse_if_present

  local jwt_secret
  jwt_secret="$(random_alnum 48)"

  printf '%s
'     "POSTGRES_PASSWORD=$(random_alnum 40)"     "JWT_SECRET=$jwt_secret"     "ANON_KEY=$(sign_role_jwt anon "$jwt_secret")"     "SERVICE_ROLE_KEY=$(sign_role_jwt service_role "$jwt_secret")"     "REDIS_PASSWORD=$(random_alnum 40)"     "INTEGRATIONS_MASTER_KEY=$(openssl rand -base64 32)"     "MFA_RECOVERY_CODE_PEPPER=$(openssl rand -base64 32)"     "CRON_SECRET=$(random_alnum 48)"     "EVOLUTION_API_KEY=$(random_alnum 48)"     > "$OUT_FILE"
  chmod 600 "$OUT_FILE"
  echo "wrote $OUT_FILE"
}

main "$@"
