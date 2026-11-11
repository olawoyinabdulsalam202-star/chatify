import crypto from "node:crypto";
import { ENV } from "../lib/env.js";

let meteredIceCache = null;
let meteredIceCacheExpiresAt = 0;

async function fetchMeteredIceServers() {
  if (!ENV.METERED_DOMAIN || !ENV.METERED_API_KEY) return null;
  const domain = ENV.METERED_DOMAIN.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const url = `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(ENV.METERED_API_KEY)}`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Metered returned ${response.status}`);
    const body = await response.json();
    const servers = Array.isArray(body) ? body : body.iceServers;
    if (!Array.isArray(servers) || !servers.length) throw new Error("Metered returned no ICE servers");
    meteredIceCache = servers;
    meteredIceCacheExpiresAt = Date.now() + 10 * 60 * 1000;
    return servers;
  } catch {
    return meteredIceCache;
  }
}

export function getIceConfig(req, res) {
  return getIceServers(req, res);
}

export async function getIceServers(_req, res) {
  const iceServers = [{ urls: ENV.STUN_URLS }];
  if (ENV.TURN_URLS.length) {
    let username = ENV.TURN_USERNAME;
    let credential = ENV.TURN_CREDENTIAL;
    if (ENV.TURN_STATIC_AUTH_SECRET) {
      const expiry = Math.floor(Date.now() / 1000) + 3600;
      username = `${expiry}:havn`;
      credential = crypto.createHmac("sha1", ENV.TURN_STATIC_AUTH_SECRET).update(username).digest("base64");
    }
    iceServers.push({ urls: ENV.TURN_URLS, username, credential });
  } else if (ENV.METERED_DOMAIN && ENV.METERED_API_KEY) {
    const fresh = Date.now() < meteredIceCacheExpiresAt ? meteredIceCache : await fetchMeteredIceServers();
    if (fresh) iceServers.push(...fresh);
  }
  return res.status(200).json({ iceServers, iceTransportPolicy: "all" });
}
