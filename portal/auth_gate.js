const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { getRemoteAuthStatus, getRemoteSessionSecret } = require("./credentials");

const COOKIE_NAME = "ucp_session";
const SESSION_TTL_SEC = 30 * 24 * 3600; // 30 days
const PAIR_TTL_MS = 10 * 60 * 1000; // 10 min
const DEVICE_REQ_TTL_MS = 10 * 60 * 1000; // 10 min
const APPROVED_DEVICES_FILE = path.join(__dirname, "data", "approved_devices.json");

const pairingTokens = new Map(); // token -> expiresAtMs
const pendingDeviceRequests = new Map(); // requestId -> reqObj
const failedAttempts = new Map(); // ip -> { count, resetAt }

function readApprovedDevices() {
  if (!fs.existsSync(APPROVED_DEVICES_FILE)) return [];
  try {
    const arr = JSON.parse(fs.readFileSync(APPROVED_DEVICES_FILE, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function saveApprovedDevices(list) {
  fs.mkdirSync(path.dirname(APPROVED_DEVICES_FILE), { recursive: true });
  fs.writeFileSync(APPROVED_DEVICES_FILE, JSON.stringify(Array.isArray(list) ? list : [], null, 2), "utf8");
}

function getClientIp(req) {
  const cfIp = String(req.headers["cf-connecting-ip"] || "").trim();
  if (cfIp) return cfIp;
  const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  if (xff) return xff;
  return String(req.socket?.remoteAddress || "").trim();
}

function isLocalRequest(req) {
  // Cloudflare Tunnel connects from 127.0.0.1 locally, so proxy headers ALWAYS mark a request as remote
  if (req.headers["cf-connecting-ip"] || req.headers["cf-ray"] || req.headers["x-forwarded-for"]) {
    return false;
  }
  const addr = String(req.socket?.remoteAddress || "").trim();
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isPrivateLanRequest(req) {
  // Proxy / Cloudflare headers mean external internet traffic — NEVER treat as LAN
  if (req.headers["cf-connecting-ip"] || req.headers["cf-ray"] || req.headers["x-forwarded-for"]) {
    return false;
  }
  const raw = String(req.socket?.remoteAddress || "").trim().replace(/^::ffff:/, "");
  if (raw === "127.0.0.1" || raw === "::1") return true;
  if (/^10\./.test(raw)) return true;
  if (/^192\.168\./.test(raw)) return true;
  const m = raw.match(/^172\.(\d{1,2})\./);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function parseCookies(req) {
  const out = {};
  const raw = String(req.headers.cookie || "");
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function signSession(expSec, deviceId = "") {
  const secret = getRemoteSessionSecret();
  const payload = deviceId ? `${expSec}.${deviceId}` : String(expSec);
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function verifySessionToken(tok) {
  if (!tok || typeof tok !== "string") return false;
  const parts = tok.split(".");
  let payload = "";
  let expStr = "";
  let deviceId = "";
  let sigHex = "";
  if (parts.length === 2) {
    [expStr, sigHex] = parts;
    payload = expStr;
  } else if (parts.length === 3) {
    [expStr, deviceId, sigHex] = parts;
    payload = `${expStr}.${deviceId}`;
  } else {
    return false;
  }
  const expSec = Number(expStr);
  if (!Number.isFinite(expSec) || expSec < Math.floor(Date.now() / 1000)) return false;
  const secret = getRemoteSessionSecret();
  const expected = crypto.createHmac("sha256", secret).update(payload).digest();
  let actual;
  try { actual = Buffer.from(sigHex, "hex"); } catch { return false; }
  if (actual.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(actual, expected)) return false;
  if (deviceId) {
    const devices = readApprovedDevices();
    const found = devices.find((d) => d.id === deviceId);
    if (!found) return false;
  }
  return true;
}

function isAuthenticated(req) {
  const cookies = parseCookies(req);
  if (verifySessionToken(cookies[COOKIE_NAME])) return true;
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ")) {
    return verifySessionToken(authHeader.slice(7).trim());
  }
  return false;
}

function buildSessionCookieHeader(req, deviceId = "") {
  const expSec = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const val = signSession(expSec, deviceId);
  const isHttps = String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
  return `${COOKIE_NAME}=${encodeURIComponent(val)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}${isHttps ? "; Secure" : ""}`;
}

function buildCookieHeaderForToken(req, token) {
  const isHttps = String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}${isHttps ? "; Secure" : ""}`;
}

function cleanupExpiredDeviceRequests() {
  const now = Date.now();
  for (const [k, r] of pendingDeviceRequests.entries()) {
    if (r.expiresAtMs < now) pendingDeviceRequests.delete(k);
  }
}

function generateSixDigitCode() {
  const n = crypto.randomInt(100000, 999999);
  const s = String(n);
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}

function createDeviceRequest({ deviceName = "Android Phone", appType = "erp", ip = "" } = {}) {
  cleanupExpiredDeviceRequests();
  const id = `devreq_${crypto.randomBytes(12).toString("base64url")}`;
  const code = generateSixDigitCode();
  const now = Date.now();
  const entry = {
    id,
    code,
    deviceName: String(deviceName || "Android Phone").trim().slice(0, 80),
    appType: String(appType || "erp").toLowerCase() === "pulse" ? "pulse" : "erp",
    ip: String(ip || "").slice(0, 64),
    status: "pending",
    createdAt: new Date(now).toISOString(),
    expiresAtMs: now + DEVICE_REQ_TTL_MS,
    expiresAt: new Date(now + DEVICE_REQ_TTL_MS).toISOString(),
    deviceId: "",
    sessionToken: "",
  };
  pendingDeviceRequests.set(id, entry);
  return {
    requestId: entry.id,
    code: entry.code,
    status: entry.status,
    deviceName: entry.deviceName,
    appType: entry.appType,
    expiresAt: entry.expiresAt,
  };
}

function getDeviceRequestStatus(id) {
  cleanupExpiredDeviceRequests();
  const r = pendingDeviceRequests.get(String(id || ""));
  if (!r) return null;
  return {
    requestId: r.id,
    code: r.code,
    status: r.status,
    appType: r.appType,
    deviceName: r.deviceName,
    token: r.status === "approved" ? r.sessionToken : "",
    deviceId: r.status === "approved" ? r.deviceId : "",
    expiresAt: r.expiresAt,
  };
}

function listDeviceRequests() {
  cleanupExpiredDeviceRequests();
  const pending = [...pendingDeviceRequests.values()]
    .filter((r) => r.status === "pending")
    .sort((a, b) => b.expiresAtMs - a.expiresAtMs)
    .map((r) => ({
      id: r.id,
      code: r.code,
      deviceName: r.deviceName,
      appType: r.appType,
      ip: r.ip,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
    }));
  const approved = readApprovedDevices().map((d) => ({
    id: d.id,
    deviceName: d.deviceName,
    appType: d.appType,
    ip: d.ip,
    approvedAt: d.approvedAt,
    lastSeenAt: d.lastSeenAt,
  }));
  return { pending, approved };
}

function approveDeviceRequest(id) {
  cleanupExpiredDeviceRequests();
  const r = pendingDeviceRequests.get(String(id || ""));
  if (!r) throw new Error("Access request not found or expired.");
  if (r.status !== "pending") throw new Error(`Request is already ${r.status}.`);
  const deviceId = `dev_${crypto.randomBytes(6).toString("hex")}`;
  const expSec = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const sessionToken = signSession(expSec, deviceId);
  const tokenHash = crypto.createHash("sha256").update(sessionToken).digest("hex").slice(0, 16);
  const list = readApprovedDevices();
  list.unshift({
    id: deviceId,
    deviceName: r.deviceName,
    appType: r.appType,
    ip: r.ip,
    approvedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    tokenHash,
  });
  saveApprovedDevices(list);
  r.status = "approved";
  r.deviceId = deviceId;
  r.sessionToken = sessionToken;
  return { ok: true, id: r.id, deviceId, deviceName: r.deviceName, appType: r.appType };
}

function denyDeviceRequest(id) {
  cleanupExpiredDeviceRequests();
  const r = pendingDeviceRequests.get(String(id || ""));
  if (!r) throw new Error("Access request not found or expired.");
  r.status = "denied";
  r.sessionToken = "";
  return { ok: true, id: r.id };
}

function revokeApprovedDevice(deviceId) {
  const list = readApprovedDevices();
  const found = list.find((d) => d.id === deviceId);
  if (!found) throw new Error("Device not found.");
  saveApprovedDevices(list.filter((d) => d.id !== deviceId));
  return { ok: true, deviceId, deviceName: found.deviceName };
}

function buildClearCookieHeader() {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function createPairingToken() {
  const now = Date.now();
  for (const [k, exp] of pairingTokens.entries()) {
    if (exp < now) pairingTokens.delete(k);
  }
  const token = crypto.randomBytes(24).toString("base64url");
  pairingTokens.set(token, now + PAIR_TTL_MS);
  return { token, expiresAt: new Date(now + PAIR_TTL_MS).toISOString() };
}

function peekPairingToken(token) {
  if (!token) return false;
  const exp = pairingTokens.get(String(token));
  return !!(exp && exp >= Date.now());
}

function redeemPairingToken(token) {
  if (!token) return false;
  const key = String(token);
  const exp = pairingTokens.get(key);
  if (!exp || exp < Date.now()) {
    pairingTokens.delete(key);
    return false;
  }
  pairingTokens.delete(key);
  return true;
}

function checkRateLimit(req) {
  const ip = getClientIp(req) || "unknown";
  const now = Date.now();
  const entry = failedAttempts.get(ip);
  if (!entry || entry.resetAt < now) return { allowed: true, ip };
  if (entry.count >= 5) {
    return { allowed: false, ip, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true, ip };
}

function recordFailedAttempt(ip) {
  const now = Date.now();
  const entry = failedAttempts.get(ip);
  if (!entry || entry.resetAt < now) {
    failedAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
  } else {
    entry.count++;
  }
}

function clearFailedAttempts(ip) {
  failedAttempts.delete(ip);
}

function renderPinLoginPage(errorMsg = "") {
  const errHtml = errorMsg
    ? `<div style="background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;padding:8px 12px;border-radius:10px;font-size:12px;margin-bottom:14px;">${String(errorMsg).replace(/[<>&]/g, "")}</div>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>Walton All-in-One ERP — Remote Sign In</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#f4f2ec;font-family:Inter,Segoe UI,system-ui,sans-serif;color:#1c1917}
  .card{width:100%;max-width:360px;background:#fff;border:1px solid #e7e5e4;border-radius:18px;padding:26px 24px;box-shadow:0 14px 40px -18px rgba(28,25,23,.2)}
  .logo{width:44px;height:44px;border-radius:12px;background:#2d7a64;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:18px;margin-bottom:14px}
  h1{margin:0 0 4px;font-size:18px;font-weight:700}
  p{margin:0 0 18px;font-size:12.5px;color:#78716c;line-height:1.45}
  input{width:100%;padding:12px 14px;border:1px solid #d6d3d1;border-radius:12px;font-size:16px;letter-spacing:2px;text-align:center;margin-bottom:12px;outline:none}
  input:focus{border-color:#2d7a64;box-shadow:0 0 0 3px rgba(45,122,100,.15)}
  button{width:100%;padding:12px;border:0;border-radius:12px;background:#2d7a64;color:#fff;font-size:14px;font-weight:600;cursor:pointer}
  button:hover{background:#236250}
  .foot{margin-top:14px;text-align:center;font-size:11px;color:#a8a29e}
</style>
</head>
<body>
  <div class="card">
    <div class="logo">W</div>
    <h1>Walton All-in-One ERP</h1>
    <p>Enter your Remote Access PIN to unlock your portal from this device.</p>
    ${errHtml}
    <form id="f">
      <div id="errBox" style="display:none;margin-bottom:10px;padding:8px 10px;border-radius:8px;background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;font-size:12px;"></div>
      <input id="pin" type="password" inputmode="numeric" autocomplete="current-password" placeholder="••••••" autofocus required />
      <button type="submit" id="btn">Unlock Portal</button>
    </form>
    <div class="foot">Protected remote access · Or scan Setup QR on PC</div>
  </div>
  <script>
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('btn');
      const errBox = document.getElementById('errBox');
      errBox.style.display = 'none';
      btn.disabled = true; btn.textContent = 'Checking...';
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10000);
      try {
        const r = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: document.getElementById('pin').value }),
          signal: ctrl.signal
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) {
          errBox.textContent = d.error || 'Invalid PIN';
          errBox.style.display = 'block';
          btn.disabled = false; btn.textContent = 'Unlock Portal';
          return;
        }
        window.location.href = '/';
      } catch (err) {
        errBox.textContent = err.name === 'AbortError' ? 'Request timed out — please retry.' : 'Connection failed.';
        errBox.style.display = 'block';
        btn.disabled = false; btn.textContent = 'Unlock Portal';
      } finally {
        clearTimeout(timer);
      }
    });
  </script>
</body>
</html>`;
}

function renderUnconfiguredRemotePage() {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Remote Access Locked</title></head><body style="font-family:Segoe UI,system-ui,sans-serif;background:#f4f2ec;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;margin:0;"><div style="max-width:420px;background:#fff;border:1px solid #e7e5e4;border-radius:16px;padding:24px;"><h2 style="margin:0 0 8px;color:#b91c1c;">Remote Access Locked</h2><p style="font-size:13px;color:#44403c;line-height:1.5;">For your security, remote access is blocked until you set a <strong>Remote Access PIN</strong> inside <strong>Settings &rarr; Phone App &amp; Remote Access</strong> on your PC (<code>http://127.0.0.1:3480/</code>).</p></div></body></html>`;
}

/**
 * Returns true if the request is allowed to proceed, false if auth_gate already responded.
 */
function enforceRemoteAuth(req, res, url) {
  const p = url.pathname;
  if (
    p === "/api/auth/login" ||
    p === "/api/auth/logout" ||
    p === "/api/auth/status" ||
    p === "/api/auth/pair" ||
    p === "/api/auth/device-request" ||
    p === "/api/auth/device-request/status"
  ) {
    return true;
  }

  const local = isLocalRequest(req);
  const lan = isPrivateLanRequest(req);
  // Allow APK download when local/LAN OR with valid pairing token OR authenticated session
  if (p === "/api/remote/apk" || p === "/api/remote/pulse-apk") {
    const pairTok = url.searchParams.get("token");
    if (local || lan || isAuthenticated(req) || peekPairingToken(pairTok)) return true;
  }

  const authStatus = getRemoteAuthStatus();
  // Localhost and private office/home LAN are approved by default (external Tunnel stays PIN/device protected)
  if ((local || lan) && !authStatus.requireLocally) return true;

  if (!local && !authStatus.pinConfigured) {
    if (p.startsWith("/api/")) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Remote Access PIN not configured. Set a PIN in Settings on your PC first." }));
    } else {
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderUnconfiguredRemotePage());
    }
    return false;
  }

  if (isAuthenticated(req)) return true;

  if (p.startsWith("/api/")) {
    res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, authRequired: true, error: "Authentication required." }));
  } else {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderPinLoginPage());
  }
  return false;
}

module.exports = {
  isLocalRequest,
  isPrivateLanRequest,
  isAuthenticated,
  getClientIp,
  buildSessionCookieHeader,
  buildCookieHeaderForToken,
  buildClearCookieHeader,
  createPairingToken,
  redeemPairingToken,
  createDeviceRequest,
  getDeviceRequestStatus,
  listDeviceRequests,
  approveDeviceRequest,
  denyDeviceRequest,
  revokeApprovedDevice,
  checkRateLimit,
  recordFailedAttempt,
  clearFailedAttempts,
  enforceRemoteAuth,
};
