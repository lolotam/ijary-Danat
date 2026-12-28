import { createHmac, randomBytes } from "node:crypto";

if (process.env.RUNNER_ENVIRONMENT !== "github-hosted" || process.env.CI !== "true") {
  process.exit(1);
}

const jwtSecret = randomBytes(32).toString("hex");
const now = Math.floor(Date.now() / 1000);
const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

/** يوقّع دورًا محليًا صالحًا لمدة المهمة دون استعمال أي اعتماد مخزّن. */
function localJwt(role) {
  const claims = { iss: "supabase", role, iat: now, exp: now + 3600 };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const body = `${header}.${payload}`;
  return `${body}.${createHmac("sha256", jwtSecret).update(body).digest("base64url")}`;
}

// قناة خاصة إلى configure_environment؛ لا يُشغّل هذا الملف مباشرةً من خطوة CI.
process.stdout.write(
  [
    randomBytes(24).toString("hex"),
    jwtSecret,
    localJwt("anon"),
    localJwt("service_role"),
    randomBytes(64).toString("hex"),
    randomBytes(32).toString("base64"),
    randomBytes(32).toString("hex"),
    randomBytes(32).toString("hex"),
    `re_phase3_${randomBytes(24).toString("hex")}`,
    `phase3_${randomBytes(24).toString("hex")}`,
  ].join("\n") + "\n",
);
