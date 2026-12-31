const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const DATA_DIR = path.join(__dirname, "data");
const KEY_PATH = path.join(DATA_DIR, ".secret.key");
const CRED_PATH = path.join(DATA_DIR, "credentials.enc.json");
const ORACLE_DPAPI_PATH = "C:\\Users\\16271\\.codex\\credentials\\walton-oracle-password.dpapi";

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function getKey() {
  ensureDataDir();
  if (fs.existsSync(KEY_PATH)) {
    const raw = Buffer.from(fs.readFileSync(KEY_PATH, "utf8").trim(), "hex");
    if (raw.length === 32) return raw;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(KEY_PATH, key.toString("hex"), "utf8");
  return key;
}

function encryptText(plain) {
  const key = getKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString("hex"),
    tag: tag.toString("hex"),
    data: encrypted.toString("hex"),
  };
}

function decryptText(payload) {
  const key = getKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "hex"));
  decipher.setAuthTag(Buffer.from(payload.tag, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.data, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

function readAllCreds() {
  if (!fs.existsSync(CRED_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CRED_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveOracleCredential(username, password) {
  ensureDataDir();
  const all = readAllCreds();
  all.oracle = {
    username: String(username || "").trim(),
    passwordEnc: encryptText(String(password || "")),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
  return { configured: true, source: "app", username: all.oracle.username, updatedAt: all.oracle.updatedAt };
}

function clearOracleCredential() {
  const all = readAllCreds();
  delete all.oracle;
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
}

function getOracleCredentialStatus() {
  const all = readAllCreds();
  if (all.oracle && all.oracle.username && all.oracle.passwordEnc) {
    return { configured: true, source: "app", username: all.oracle.username, updatedAt: all.oracle.updatedAt };
  }
  if (fs.existsSync(ORACLE_DPAPI_PATH)) {
    return { configured: true, source: "windows_dpapi", username: "16271", updatedAt: null };
  }
  return { configured: false, source: "none", username: "", updatedAt: null };
}

function decryptOracleCredentialInMemory() {
  const all = readAllCreds();
  if (all.oracle && all.oracle.username && all.oracle.passwordEnc) {
    return {
      username: all.oracle.username,
      password: decryptText(all.oracle.passwordEnc),
      source: "app",
    };
  }
  if (fs.existsSync(ORACLE_DPAPI_PATH)) {
    const ps = `$s = Get-Content -LiteralPath '${ORACLE_DPAPI_PATH}' | ConvertTo-SecureString; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Runtime.InteropServices.Marshal]::PtrToStringAuto($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }`;
    const password = execFileSync("powershell", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).replace(/\r?\n$/, "");
    if (!password) throw new Error("Windows DPAPI credential decrypted to empty string.");
    return { username: "16271", password, source: "windows_dpapi" };
  }
  throw new Error("Oracle credentials not configured. Open Settings to save your Oracle username & password.");
}

function saveWebsCredential(username, password) {
  ensureDataDir();
  const all = readAllCreds();
  all.webs = {
    username: String(username || "").trim(),
    passwordEnc: encryptText(String(password || "")),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
  return { configured: true, source: "app", username: all.webs.username, updatedAt: all.webs.updatedAt };
}

function clearWebsCredential() {
  const all = readAllCreds();
  delete all.webs;
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
}

function getWebsCredentialStatus() {
  const all = readAllCreds();
  if (all.webs && all.webs.username && all.webs.passwordEnc) {
    return { configured: true, source: "app", username: all.webs.username, updatedAt: all.webs.updatedAt };
  }
  return { configured: false, source: "none", username: "", updatedAt: null };
}

function decryptWebsCredentialInMemory() {
  const all = readAllCreds();
  if (all.webs && all.webs.username && all.webs.passwordEnc) {
    return {
      username: all.webs.username,
      password: decryptText(all.webs.passwordEnc),
      source: "app",
    };
  }
  throw new Error("WEBS (HRMS) credentials not configured. Open Settings -> WEBS Move Order Login to save your Employee ID & HRMS Password.");
}

function maskHint(raw) {
  const k = String(raw || "").trim();
  if (!k) return "";
  return k.length >= 10 ? `${k.slice(0, 4)}...${k.slice(-4)}` : "***";
}

function saveGeminiCredential(apiKey) {
  const key = String(apiKey || "").trim();
  if (!key) throw new Error("Gemini API key cannot be empty.");
  ensureDataDir();
  const all = readAllCreds();
  all.gemini = {
    apiKeyEnc: encryptText(key),
    hint: maskHint(key),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
  return { configured: true, source: "app", hint: all.gemini.hint, updatedAt: all.gemini.updatedAt };
}

function clearGeminiCredential() {
  const all = readAllCreds();
  delete all.gemini;
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
}

function getGeminiCredentialStatus() {
  const all = readAllCreds();
  if (all.gemini && all.gemini.apiKeyEnc) {
    return {
      configured: true,
      source: "app",
      hint: all.gemini.hint || "***",
      updatedAt: all.gemini.updatedAt || null,
    };
  }
  const envKey = String(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
  if (envKey) {
    return {
      configured: true,
      source: "env",
      hint: maskHint(envKey),
      updatedAt: null,
    };
  }
  return { configured: false, source: "none", hint: "", updatedAt: null };
}

function decryptGeminiCredentialInMemory() {
  const all = readAllCreds();
  if (all.gemini && all.gemini.apiKeyEnc) {
    return { apiKey: decryptText(all.gemini.apiKeyEnc), source: "app" };
  }
  const envKey = String(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
  if (envKey) {
    return { apiKey: envKey, source: "env" };
  }
  throw new Error("Gemini API key not configured. Open Settings -> Gemini API Key (or Pulse Settings) to save your key.");
}

const DEFAULT_EWS_URL = "https://webmail.waltonbd.com/EWS/Exchange.asmx";
const DEFAULT_MAIL_EMAIL = "seum16271@waltonbd.com";

function saveMailCredential({ serverUrl, email, username, password } = {}) {
  ensureDataDir();
  const all = readAllCreds();
  const prev = all.mail || {};
  const cleanServer = String(serverUrl !== undefined ? serverUrl : (prev.serverUrl || DEFAULT_EWS_URL)).trim() || DEFAULT_EWS_URL;
  const cleanEmail = String(email !== undefined ? email : (prev.email || DEFAULT_MAIL_EMAIL)).trim() || DEFAULT_MAIL_EMAIL;
  const cleanUser = String(username !== undefined ? username : (prev.username || "")).trim();
  const cleanPass = String(password || "");
  const passwordEnc = cleanPass ? encryptText(cleanPass) : (prev.passwordEnc || null);

  all.mail = {
    serverUrl: cleanServer,
    email: cleanEmail,
    username: cleanUser,
    passwordEnc,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
  return getMailCredentialStatus();
}

function clearMailCredential() {
  const all = readAllCreds();
  delete all.mail;
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
}

function getMailCredentialStatus() {
  const all = readAllCreds();
  const m = all.mail || {};
  const hasPassword = !!(m.passwordEnc && m.username);
  return {
    configured: !!(all.mail || DEFAULT_EWS_URL),
    hasPassword,
    authMode: hasPassword ? "explicit" : "windows_integrated",
    serverUrl: m.serverUrl || DEFAULT_EWS_URL,
    email: m.email || DEFAULT_MAIL_EMAIL,
    username: m.username || "",
    updatedAt: m.updatedAt || null,
  };
}

function decryptMailCredentialInMemory() {
  const all = readAllCreds();
  const m = all.mail || {};
  const hasPassword = !!(m.passwordEnc && m.username);
  return {
    serverUrl: m.serverUrl || DEFAULT_EWS_URL,
    email: m.email || DEFAULT_MAIL_EMAIL,
    username: hasPassword ? m.username : "",
    password: hasPassword ? decryptText(m.passwordEnc) : "",
    authMode: hasPassword ? "explicit" : "windows_integrated",
  };
}

const DEFAULT_VPN_PRIMARY = "103.243.142.90";
const DEFAULT_VPN_BACKUP = "103.243.143.30";
const DEFAULT_VPN_USER = "Seum16271";

function saveVpnCredential({ server, backupServer, username, password } = {}) {
  ensureDataDir();
  const all = readAllCreds();
  const prev = all.vpn || {};
  const cleanServer = String(server !== undefined ? server : (prev.server || DEFAULT_VPN_PRIMARY)).trim() || DEFAULT_VPN_PRIMARY;
  const cleanBackup = String(backupServer !== undefined ? backupServer : (prev.backupServer || DEFAULT_VPN_BACKUP)).trim();
  const cleanUser = String(username !== undefined ? username : (prev.username || DEFAULT_VPN_USER)).trim() || DEFAULT_VPN_USER;
  const cleanPass = String(password || "");
  const passwordEnc = cleanPass ? encryptText(cleanPass) : (prev.passwordEnc || null);
  all.vpn = {
    server: cleanServer,
    backupServer: cleanBackup,
    username: cleanUser,
    passwordEnc,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
  return getVpnCredentialStatus();
}

function clearVpnCredential() {
  const all = readAllCreds();
  delete all.vpn;
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
}

function getVpnCredentialStatus() {
  const all = readAllCreds();
  const v = all.vpn || {};
  const hasPassword = !!(v.passwordEnc);
  return {
    configured: !!(v.server || DEFAULT_VPN_PRIMARY),
    hasPassword,
    server: v.server || DEFAULT_VPN_PRIMARY,
    backupServer: v.backupServer !== undefined ? v.backupServer : DEFAULT_VPN_BACKUP,
    username: v.username || DEFAULT_VPN_USER,
    updatedAt: v.updatedAt || null,
  };
}

function decryptVpnCredentialInMemory() {
  const all = readAllCreds();
  const v = all.vpn || {};
  if (!v.passwordEnc) {
    throw new Error("VPN password not saved yet. Open Settings -> Cisco AnyConnect VPN and save your password encrypted.");
  }
  return {
    server: v.server || DEFAULT_VPN_PRIMARY,
    backupServer: v.backupServer !== undefined ? v.backupServer : DEFAULT_VPN_BACKUP,
    username: v.username || DEFAULT_VPN_USER,
    password: decryptText(v.passwordEnc),
  };
}

function saveRemotePin(pinRaw, { requireLocally = false } = {}) {
  const pin = String(pinRaw || "").trim();
  if (pin.length < 4) throw new Error("Remote Access PIN must be at least 4 characters.");
  ensureDataDir();
  const all = readAllCreds();
  const prev = all.remoteAuth || {};
  const pinSalt = crypto.randomBytes(16).toString("hex");
  const pinHash = crypto.pbkdf2Sync(pin, pinSalt, 100000, 32, "sha256").toString("hex");
  const sessionSecretEnc = prev.sessionSecretEnc || encryptText(crypto.randomBytes(32).toString("hex"));
  all.remoteAuth = {
    pinHash,
    pinSalt,
    requireLocally: Boolean(requireLocally),
    sessionSecretEnc,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
  return getRemoteAuthStatus();
}

function clearRemotePin() {
  const all = readAllCreds();
  delete all.remoteAuth;
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
}

function getRemoteAuthStatus() {
  const all = readAllCreds();
  const r = all.remoteAuth || {};
  return {
    pinConfigured: !!(r.pinHash && r.pinSalt),
    requireLocally: Boolean(r.requireLocally),
    updatedAt: r.updatedAt || null,
  };
}

function verifyRemotePin(pinRaw) {
  const all = readAllCreds();
  const r = all.remoteAuth || {};
  if (!r.pinHash || !r.pinSalt) return false;
  const candidate = crypto.pbkdf2Sync(String(pinRaw || "").trim(), r.pinSalt, 100000, 32, "sha256");
  const stored = Buffer.from(r.pinHash, "hex");
  if (candidate.length !== stored.length) return false;
  return crypto.timingSafeEqual(candidate, stored);
}

function getRemoteSessionSecret() {
  const all = readAllCreds();
  const r = all.remoteAuth || {};
  if (r.sessionSecretEnc) return decryptText(r.sessionSecretEnc);
  return getKey().toString("hex");
}

function saveTunnelToken(tokenRaw) {
  const tok = String(tokenRaw || "").trim();
  if (!tok) throw new Error("Cloudflare tunnel token cannot be empty.");
  ensureDataDir();
  const all = readAllCreds();
  all.tunnel = {
    tokenEnc: encryptText(tok),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
  return getTunnelTokenStatus();
}

function clearTunnelToken() {
  const all = readAllCreds();
  delete all.tunnel;
  fs.writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
}

function getTunnelTokenStatus() {
  const all = readAllCreds();
  return {
    configured: !!(all.tunnel && all.tunnel.tokenEnc),
    updatedAt: all.tunnel?.updatedAt || null,
  };
}

function decryptTunnelTokenInMemory() {
  const all = readAllCreds();
  if (all.tunnel && all.tunnel.tokenEnc) {
    return decryptText(all.tunnel.tokenEnc);
  }
  return "";
}

module.exports = {
  saveOracleCredential,
  clearOracleCredential,
  getOracleCredentialStatus,
  decryptOracleCredentialInMemory,
  saveWebsCredential,
  clearWebsCredential,
  getWebsCredentialStatus,
  decryptWebsCredentialInMemory,
  saveGeminiCredential,
  clearGeminiCredential,
  getGeminiCredentialStatus,
  decryptGeminiCredentialInMemory,
  DEFAULT_EWS_URL,
  saveMailCredential,
  clearMailCredential,
  getMailCredentialStatus,
  decryptMailCredentialInMemory,
  DEFAULT_VPN_PRIMARY,
  DEFAULT_VPN_BACKUP,
  DEFAULT_VPN_USER,
  saveVpnCredential,
  clearVpnCredential,
  getVpnCredentialStatus,
  decryptVpnCredentialInMemory,
  saveRemotePin,
  clearRemotePin,
  getRemoteAuthStatus,
  verifyRemotePin,
  getRemoteSessionSecret,
  saveTunnelToken,
  clearTunnelToken,
  getTunnelTokenStatus,
  decryptTunnelTokenInMemory,
};
