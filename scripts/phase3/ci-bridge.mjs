import { createConnection, createServer, isIPv4 } from "node:net";

const [db, kong, redis] = process.argv.slice(2);
const privateIp = /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/u;
if (
  process.env.CI !== "true" ||
  process.env.PHASE3_ISOLATED !== "1" ||
  ![db, kong, redis].every((host) => host && isIPv4(host) && privateIp.test(host))
) {
  process.exit(1);
}

/** يوصل منفذًا حلقيًا بخدمة ثابتة على الشبكة الداخلية، دون وكيل عام أو تسجيل حركة المرور. */
function relay(localPort, host, port) {
  return createServer((client) => {
    const upstream = createConnection({ host, port });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  }).listen(localPort, "127.0.0.1");
}

relay(54322, db, 5432);
relay(54321, kong, 8000);
relay(56380, redis, 6379);

// منفذ وكيل PDF يرفض الاتصال نفسه ولا يقرأ الطلب أو يفتح أي اتصال آخر.
createServer((client) => client.destroy()).listen(18082, "127.0.0.1");
