const crypto = require("node:crypto");
const { getRemoteAuthStatus, getRemoteSessionSecret } = require("./credentials");

const COOKIE_NAME = "ucp_session";
const SESSION_TTL_SEC = 30 * 24 * 3600; // 30 days
const PAIR_TTL_MS = 10 * 60 * 1000; // 10 min

const pairingTokens = new Map(); // token -> expiresAtMs
const failedAttempts = new Map(); // ip -> { count, resetAt }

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

function signSession(expSec) {
  const secret = getRemoteSessionSecret();
  const payload = String(expSec);
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function verifySessionToken(tok) {
  if (!tok || typeof tok !== "string") return false;
  const parts = tok.split(".");
  if (parts.length !== 2) return false;
  const [expStr, sigHex] = parts;
  const expSec = Number(expStr);
  if (!Number.isFinite(expSec) || expSec < Math.floor(Date.now() / 1000)) return false;
  const secret = getRemoteSessionSecret();
  const expected = crypto.createHmac("sha256", secret).update(expStr).digest();
  let actual;
  try { actual = Buffer.from(sigHex, "hex"); } catch { return false; }
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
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

function buildSessionCookieHeader(req) {
  const expSec = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const val = signSession(expSec);
  const isHttps = String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
  return `${COOKIE_NAME}=${encodeURIComponent(val)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}${isHttps ? "; Secure" : ""}`;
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
      <input id="pin" type="password" inputmode="numeric" autocomplete="current-password" placeholder="••••••" autofocus required />
      <button type="submit" id="btn">Unlock Portal</button>
    </form>
    <div class="foot">Protected remote access · Or scan Pair QR on PC</div>
  </div>
  <script>
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('btn');
      btn.disabled = true; btn.textContent = 'Checking...';
      try {
        const r = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: document.getElementById('pin').value })
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) {
          alert(d.error || 'Invalid PIN');
          btn.disabled = false; btn.textContent = 'Unlock Portal';
          return;
        }
        window.location.href = '/';
      } catch (err) {
        alert('Connection failed');
        btn.disabled = false; btn.textContent = 'Unlock Portal';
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
  if (p === "/api/auth/login" || p === "/api/auth/logout" || p === "/api/auth/status" || p === "/api/auth/pair") {
    return true;
  }

  const local = isLocalRequest(req);
  // Allow APK download when local OR with valid pairing token OR authenticated session
  if (p === "/api/remote/apk") {
    const pairTok = url.searchParams.get("token");
    if (local || isAuthenticated(req) || peekPairingToken(pairTok)) return true;
  }

  const authStatus = getRemoteAuthStatus();
  if (local && !authStatus.requireLocally) return true;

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
  isAuthenticated,
  getClientIp,
  buildSessionCookieHeader,
  buildClearCookieHeader,
  createPairingToken,
  redeemPairingToken,
  checkRateLimit,
  recordFailedAttempt,
  clearFailedAttempts,
  enforceRemoteAuth,
};
