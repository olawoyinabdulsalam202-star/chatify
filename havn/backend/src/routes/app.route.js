import express from "express";
import { ENV } from "../lib/env.js";

const router = express.Router();
let apkCheck = { url: "", available: false, checkedAt: 0 };

async function isApkAvailable(url) {
  if (apkCheck.url === url && Date.now() - apkCheck.checkedAt < 10 * 60 * 1000) return apkCheck.available;
  let available = false;
  try {
    const response = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(4000) });
    available = response.status === 200;
  } catch {}
  apkCheck = { url, available, checkedAt: Date.now() };
  return available;
}

router.get("/version", async (_req, res) => {
  try {
    const apkUrl = ENV.APP_APK_URL && await isApkAvailable(ENV.APP_APK_URL) ? ENV.APP_APK_URL : "";
    return res.status(200).json({
      latestVersion: ENV.APP_LATEST_VERSION || "1.0.0",
      minVersion: ENV.APP_MIN_VERSION || "1.0.0",
      apkUrl,
      notes: ENV.APP_RELEASE_NOTES || "",
    });
  } catch {
    return res.status(200).json({
      latestVersion: ENV.APP_LATEST_VERSION || "1.0.0",
      minVersion: ENV.APP_MIN_VERSION || "1.0.0",
      apkUrl: "",
      notes: ENV.APP_RELEASE_NOTES || "",
    });
  }
});
export default router;
