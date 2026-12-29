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

module.exports = {
  saveOracleCredential,
  clearOracleCredential,
  getOracleCredentialStatus,
  decryptOracleCredentialInMemory,
  saveWebsCredential,
  clearWebsCredential,
  getWebsCredentialStatus,
  decryptWebsCredentialInMemory,
};
