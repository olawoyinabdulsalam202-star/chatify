import "dotenv/config";

const configuredBotName = process.env.BOT_NAME?.trim();
const botName = configuredBotName && !/^havn(?:\s+ai)?$/i.test(configuredBotName)
  ? configuredBotName
  : "Kairos";

export const ENV = {
  PORT: process.env.PORT || 3000,
  MONGO_URI: process.env.MONGO_URI,
  JWT_SECRET: process.env.JWT_SECRET,
  // Cookie Domain attribute. Set to ".kairos-va.com" once frontend, admin, and
  // API share that root, so the session cookie is first-party across every
  // subdomain. Leave UNSET when they don't share a root (e.g. *.vercel.app +
  // *.onrender.com) — a Domain that doesn't match silently drops the cookie
  // instead of just failing to help.
  COOKIE_DOMAIN: process.env.COOKIE_DOMAIN,
  NODE_ENV: process.env.NODE_ENV,
  CLIENT_URL: process.env.CLIENT_URL,
  // Every browser origin allowed to call the API and open a socket. CLIENT_URL
  // is the primary one; CLIENT_URLS can add more (a custom domain, a preview
  // deployment) as a comma-separated list. Trailing slashes are stripped
  // because the browser's Origin header never has one, and a single stray "/"
  // in a dashboard env var is enough to fail every CORS preflight and socket
  // handshake with a misleading error.
  //
  // CRITICAL: An empty array here rejects *every* browser origin — CORS and
  // Socket.IO will answer "No 'Access-Control-Allow-Origin'" and close the
  // handshake, which is why when CLIENT_URL is unset in production everyone
  // sees themselves alone online (their own socket connects, but nobody else's
  // does). The localhost fallback below is what makes `npm run dev` work
  // out-of-the-box without setting an env var first.
  ALLOWED_ORIGINS: [
    ...(process.env.CLIENT_URL || process.env.CLIENT_URLS
      ? [process.env.CLIENT_URL, ...(process.env.CLIENT_URLS || "").split(",")]
      : ["http://localhost:5173"]),
    // The standalone admin console runs on its own origin (5174 in dev); allow
    // it here when ADMIN_URL is set, on top of the frontend origins above.
    ...(process.env.ADMIN_URL ? [process.env.ADMIN_URL] : []),
  ]
    .map((url) => (url || "").trim().replace(/\/+$/, ""))
    .filter(Boolean),

  BREVO_API_KEY: process.env.BREVO_API_KEY,
  EMAIL_FROM: process.env.EMAIL_FROM,
  EMAIL_FROM_NAME: process.env.EMAIL_FROM_NAME,
  CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
  CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
  CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
  ARCJET_KEY: process.env.ARCJET_KEY,
  ARCJET_ENV: process.env.ARCJET_ENV,
  // Web Push (device notifications while the app is closed). Generate a pair
  // with `npx web-push generate-vapid-keys`. The PUBLIC key must also be given
  // to the frontend as VITE_VAPID_PUBLIC_KEY — they have to match, or the
  // browser's subscription can't be decrypted by this server. Leave unset to
  // disable push entirely; nothing else breaks.
  VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
  VAPID_SUBJECT: process.env.VAPID_SUBJECT,
  // Group chatbot (Groq). Leave GROQ_API_KEY unset to disable the bot
  // entirely — it will simply never reply.
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  BOT_MODEL: process.env.BOT_MODEL || "openai/gpt-oss-120b",
  BOT_NAME: botName,
  BOT_EMAIL: process.env.BOT_EMAIL || "kairos.bot@internal.chatify",
  ASSISTANT_RATE_PER_MIN: Number.parseInt(process.env.ASSISTANT_RATE_PER_MIN || "10", 10),
  ASSISTANT_DAILY_LIMIT: Number.parseInt(process.env.ASSISTANT_DAILY_LIMIT || "100", 10),
  // Base64 encoded Firebase service-account JSON; unset disables Android FCM.
  FIREBASE_SERVICE_ACCOUNT_BASE64: process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 || "",
  // Maximum app-upload size in bytes; clients must enforce this before upload.
  MAX_UPLOAD_FILE_SIZE: Number.parseInt(process.env.MAX_UPLOAD_FILE_SIZE || `${50 * 1024 * 1024}`, 10),
  // Public Android release metadata.
  APP_LATEST_VERSION: process.env.APP_LATEST_VERSION || "1.0.0",
  APP_MIN_VERSION: process.env.APP_MIN_VERSION || "1.0.0",
  APP_APK_URL: process.env.APP_APK_URL === undefined ? "https://github.com/olawoyinabdulsalam202-star/chatify/releases/latest/download/havn.apk" : process.env.APP_APK_URL,
  APP_RELEASE_NOTES: process.env.APP_RELEASE_NOTES || "",
  PRESENCE_GRACE_MS: Math.max(0, Number.parseInt(process.env.PRESENCE_GRACE_MS || "300000", 10) || 300000),
  STUN_URLS: (process.env.STUN_URLS || process.env.CALL_STUN_URLS || "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302").split(",").map((url) => url.trim()).filter(Boolean),
  TURN_URLS: (process.env.TURN_URLS || "").split(",").map((url) => url.trim()).filter(Boolean),
  TURN_USERNAME: process.env.TURN_USERNAME || "",
  TURN_CREDENTIAL: process.env.TURN_CREDENTIAL || "",
  TURN_STATIC_AUTH_SECRET: process.env.TURN_STATIC_AUTH_SECRET || "",
  METERED_DOMAIN: process.env.METERED_DOMAIN || "",
  METERED_API_KEY: process.env.METERED_API_KEY || "",
  // Comma-separated list of emails that get isAdmin:true automatically at
  // signup — the only way to bootstrap the first admin account.
  ADMIN_EMAILS: (process.env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean),
};

// Fail fast in production if a secret the app cannot run without is missing.
// A missing JWT_SECRET makes every successful login throw inside generateToken
// and surface as a generic 500; missing Cloudinary keys turn every image, video
// and voice-note upload into a 500 — both look like code bugs but are really an
// empty dashboard env var. Refusing to boot and naming the exact culprit is far
// louder than discovering it from a stack trace days later.
//
// Deliberately production-only: `npm run dev` must keep working with a partial
// .env (no Cloudinary, no push keys, etc.), so this never runs locally.
if (ENV.NODE_ENV === "production") {
  const REQUIRED = [
    "JWT_SECRET",
    "MONGO_URI",
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
  ];
  const missing = REQUIRED.filter((key) => !ENV[key]);
  if (missing.length > 0) {
    console.error(
      `FATAL: missing required environment variable(s) in production: ${missing.join(", ")}`
    );
    process.exit(1);
  }
}

