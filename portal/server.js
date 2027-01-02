const http = require("node:http");

// Keep portal alive if a background Baileys retry/decrypt emits an unhandled Boom error
process.on("unhandledRejection", (err) => {
  console.error("[Portal] Unhandled rejection (ignored):", err?.message || err);
});
process.on("uncaughtException", (err) => {
  console.error("[Portal] Uncaught exception (kept alive):", err?.message || err);
});
const fs = require("node:fs");
const path = require("node:path");
const { syncProductQuality } = require("./sync_product_quality");
const {
  saveOracleCredential,
  clearOracleCredential,
  getOracleCredentialStatus,
  saveWebsCredential,
  clearWebsCredential,
  getWebsCredentialStatus,
  saveGeminiCredential,
  clearGeminiCredential,
  getGeminiCredentialStatus,
  saveMailCredential,
  clearMailCredential,
  getMailCredentialStatus,
  saveVpnCredential,
  clearVpnCredential,
  getVpnCredentialStatus,
  saveRemotePin,
  clearRemotePin,
  getRemoteAuthStatus,
  verifyRemotePin,
  saveTunnelToken,
  clearTunnelToken,
  getTunnelTokenStatus,
  decryptOracleCredentialInMemory,
  decryptWebsCredentialInMemory,
  decryptGeminiCredentialInMemory,
  decryptMailCredentialInMemory,
  decryptVpnCredentialInMemory,
} = require("./credentials");
const QRCode = require("qrcode");
const {
  isLocalRequest,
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
} = require("./auth_gate");
const { getVpnStatus, connectVpn, disconnectVpn, ensureOfficeVpnConnected } = require("./vpn_worker");
const { getLanUrls, getTunnelStatus, startTunnel, stopTunnel } = require("./tunnel_worker");
const APK_DIR = path.join(__dirname, "data", "apk");
const APK_LATEST_FILE = path.join(APK_DIR, "WaltonERP-latest.apk");
const PULSE_APK_LATEST_FILE = path.join(APK_DIR, "PulseAI-latest.apk");
const APK_META_FILE = path.join(APK_DIR, "version.json");
const {
  PULSE_MODELS,
  readPulseStore,
  createChat: createPulseChat,
  deleteChat: deletePulseChat,
  clearChat: clearPulseChat,
  updateMessageFeedback: updatePulseFeedback,
  updatePulseSettings,
  streamPulseReply,
} = require("./pulse_gemini");
const { runOracleSync } = require("./oracle_worker");
const { runWebsMoveOrderSync } = require("./webs_worker");
const { runGlobalApprovalSync, resyncSingleGaPdf } = require("./global_approval_worker");
const { runDiscountSync } = require("./discount_worker");
const { runHrmsSync } = require("./hrms_worker");
const {
  startWaConnection,
  getWaStatus,
  logoutWa,
  refreshOthersSnapshotNow,
  buildOthersSnapshot,
  getChatForPhone,
  closeWpItem,
  closeWpBefore,
  loadEarlierHistory,
  resolveAndGetMediaFile,
  refreshGroupParticipantMaps,
  sendWaText,
  sendWaImage,
  autoResumeIfLinked,
} = require("./whatsapp_baileys");
const {
  addFollowUpPerson,
  updateFollowUpPerson,
  deleteFollowUpPerson,
  dismissFollowUpItem,
  dismissFollowUpBefore,
  computeFollowUpReport,
  evaluateFollowUpWithAi,
  dismissAiDoneItems,
} = require("./followup_engine");
const {
  syncOutlookInbox,
  getEmailsForAddress,
  readOutlookCache,
  testMailConnection,
  getMailMessage,
  getMailAttachment,
  setMailReadState,
  replyToMail,
  sendNewMail,
} = require("./outlook_worker");
const { ensurePhonebookLoaded } = require("./phonebook");
const { openPortalWithAutoLogin } = require("./portal_launcher");
const {
  logWork,
  getRecentLogs,
  clearLogs,
  attachLogStream,
} = require("./work_log");
const {
  matchRecordInWhatsApp,
  searchWhatsAppMessages,
  deepAiCheckWhatsApp,
} = require("./wa_search");
const {
  getSelectedGroupJids,
  saveSelectedGroupJids,
  listAvailableWaGroups,
  getSelectedGroupFeed,
  getCachedSummaries,
  generateDailyGeminiSummary,
  detectGroupArguments,
  todayDateStr,
} = require("./wa_groups_digest");
const {
  getExcludedGroupJids,
  saveExcludedGroupJids,
  detectMeetings,
  dismissMeeting,
  dismissMeetingsBefore,
  buildIcsString,
  addMeetingToOutlook,
  aiExtractMeetingDetails,
} = require("./meeting_detector");
const {
  listAllContacts,
  upsertCustomContact,
  deleteCustomContact,
  importContactsCsv,
  exportContactsCsv,
} = require("./google_contacts");
const { execFile } = require("node:child_process");
const crypto = require("node:crypto");
const PDF_CACHE_DIR = path.join(__dirname, "data", "pdf_cache");
const PDF_RENDER_SCRIPT = path.join(__dirname, "render_pdf_pages.py");

function loadDotEnv() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) process.env[key] = val;
  }
}

loadDotEnv();

const PORT = Number(process.env.PORT) || 3480;
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = path.join(__dirname, "data");
const TASKFLOW_CACHE = path.join(DATA_DIR, "taskflow.json");
const ORACLE_QUEUE_FILE = path.join(DATA_DIR, "oracle_queue.json");
const MOVE_ORDER_QUEUE_FILE = path.join(DATA_DIR, "move_order_queue.json");
const DISC_QUEUE_FILE = path.join(DATA_DIR, "discount_queue.json");
const DISC_SNAPSHOT_FILE = path.join(DATA_DIR, "discounts.json");
const TOP_TIER_FILE = path.join(DATA_DIR, "top_tier.json");
const GA_SNAPSHOT_FILE = path.join(DATA_DIR, "global_approvals.json");

function defaultTopTierRoster() {
  return [
    { id: "exec-1", name: "Tauhidul Rahman", role: "Confirm spelling / role", wpNumber: "", email: "", empId: "" },
    { id: "exec-2", name: "Neamul Sir", role: "Senior Leadership", wpNumber: "", email: "", empId: "" },
    { id: "exec-3", name: "Ovee Sir", role: "Leadership", wpNumber: "", email: "", empId: "" },
    { id: "exec-4", name: "Jahid Sir", role: "Confirm title (COO / CSO / CEO)", wpNumber: "", email: "", empId: "" },
  ];
}

function readTopTierRoster() {
  if (!fs.existsSync(TOP_TIER_FILE)) {
    const seeded = defaultTopTierRoster();
    writeJsonArray(TOP_TIER_FILE, seeded);
    return seeded;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(TOP_TIER_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : defaultTopTierRoster();
  } catch {
    return defaultTopTierRoster();
  }
}

function getGlobalForwardsForEmpId(empIdRaw) {
  const empId = String(empIdRaw || "").trim();
  if (!empId || !fs.existsSync(GA_SNAPSHOT_FILE)) return [];
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(GA_SNAPSHOT_FILE, "utf8"));
  } catch {
    return [];
  }
  const items = Array.isArray(snap?.items) ? snap.items : [];
  const idToken = `(${empId})`;
  return items
    .filter((item) => {
      if (String(item.insertedById || "").trim() === empId) return true;
      if (Array.isArray(item.approverInformation) && item.approverInformation.some((a) => String(a.name || "").includes(idToken))) return true;
      if (Array.isArray(item.forwardHistory) && item.forwardHistory.some((f) => String(f.forwardBy || "").includes(idToken) || String(f.forwardTo || "").includes(idToken))) return true;
      return false;
    })
    .map((item) => ({
      ...item,
      id: item.id || `gf-${item.code}`,
      code: String(item.code || ""),
      origin: item.type || "Global Approval",
      subject: item.subject || "",
      time: item.insertedAt || "",
      hoursAgo: 0,
      done: String(item.status || "").toLowerCase() === "approved",
      comment: item.comment || "",
      approvedBy: Array.isArray(item.approvedBy) ? item.approvedBy : [],
      pendingBy: Array.isArray(item.pendingBy) ? item.pendingBy : [],
      waConfirm: matchRecordInWhatsApp("global-approval", item),
    }));
}

const TOP_TIER_DONE_FILE = path.join(DATA_DIR, "top_tier_done.json");

function readTopTierDoneMap() {
  if (!fs.existsSync(TOP_TIER_DONE_FILE)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(TOP_TIER_DONE_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeTopTierDoneMap(map) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TOP_TIER_DONE_FILE, JSON.stringify(map || {}, null, 2), "utf8");
}

function hydrateTopTier() {
  const roster = readTopTierRoster();
  const olCache = readOutlookCache();
  const doneMap = readTopTierDoneMap();
  const executives = roster.map((exec) => {
    const wp = (exec.wpNumber ? getChatForPhone(exec.wpNumber) : []).map((item) => {
      const doneTs = doneMap[item.id];
      if (!doneTs) return item;
      if (String(item.id || "").startsWith("tt-wp-")) {
        return (item.ts || 0) <= doneTs ? { ...item, done: true } : item;
      }
      return { ...item, done: true };
    });
    const mail = (exec.email ? getEmailsForAddress(exec.email) : []).map((item) =>
      doneMap[item.id] ? { ...item, done: true } : item
    );
    const gf = (exec.empId ? getGlobalForwardsForEmpId(exec.empId) : []).map((item) =>
      doneMap[item.id] ? { ...item, done: true } : item
    );
    return {
      ...exec,
      wpNumber: exec.wpNumber || "",
      email: exec.email || "",
      empId: exec.empId || "",
      wp,
      mail,
      gf,
    };
  });
  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    outlookSyncedAt: olCache.syncedAt || null,
    outlookTotalScanned: olCache.totalScanned || 0,
    executives,
  };
}
const MAIL_CLOSED_FILE = path.join(DATA_DIR, "mail_closed.json");

function readMailClosedMap() {
  if (!fs.existsSync(MAIL_CLOSED_FILE)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(MAIL_CLOSED_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeMailClosedMap(map) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MAIL_CLOSED_FILE, JSON.stringify(map || {}, null, 2), "utf8");
}

function buildMailPayload() {
  const ol = readOutlookCache();
  const closed = readMailClosedMap();
  const now = new Date();
  const fmtTime = (tsSec) => {
    if (!tsSec) return "";
    const dt = new Date(tsSec > 1e12 ? tsSec : tsSec * 1000);
    if (dt.toDateString() === now.toDateString()) {
      return dt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }
    return dt.toLocaleDateString([], { month: "numeric", day: "numeric", year: "numeric" });
  };
  const hrsAgo = (tsSec) => {
    if (!tsSec) return 0;
    const ms = tsSec > 1e12 ? tsSec : tsSec * 1000;
    return Math.max(0, Math.round((Date.now() - ms) / 3600000));
  };

  const myEmail = String(getMailCredentialStatus().email || "seum16271@waltonbd.com").trim().toLowerCase();
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mePattern = new RegExp(`${escRe(myEmail)}|seum\\s+bin\\s+rahman|seum16271`, "i");

  const mapMsg = (m, idx, folder) => {
    const id = String(m.ewsId || m.entryId || `ol-${folder}-${idx}-${m.ts || 0}`);
    const ts = Number(m.ts) || 0;
    const toStr = String(m.to || "");
    const ccStr = String(m.cc || "");
    const toMe = mePattern.test(toStr);
    const ccMe = !toMe && mePattern.test(ccStr);
    return {
      id,
      senderName: m.senderName || m.senderEmail || "Unknown",
      senderEmail: m.senderEmail || "",
      to: toStr,
      cc: ccStr,
      toMe,
      ccMe,
      subject: m.subject || "(no subject)",
      snippet: m.snippet || "",
      unread: folder === "sent" ? false : !!m.unread,
      hasAttachments: !!m.hasAttachments,
      conversationId: m.conversationId || "",
      folder,
      receivedAt: m.receivedAt || m.sentAt || "",
      time: fmtTime(ts),
      hoursAgo: hrsAgo(ts),
      ts,
    };
  };

  const items = (Array.isArray(ol.items) ? ol.items : [])
    .filter((m) => {
      const id = String(m.ewsId || m.entryId || `ol-${m.ts || 0}`);
      return !closed[id];
    })
    .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
    .map((m, idx) => mapMsg(m, idx, "inbox"));

  const sentItems = (Array.isArray(ol.sentItems) ? ol.sentItems : [])
    .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
    .map((m, idx) => mapMsg(m, idx, "sent"));

  return {
    ok: true,
    source: ol.source || "outlook_com",
    authMode: ol.authMode || "",
    account: ol.account || "seum16271@waltonbd.com",
    syncedAt: ol.syncedAt || null,
    totalScanned: ol.totalScanned || 0,
    inboxUnreadTotal: typeof ol.inboxUnreadTotal === "number" ? ol.inboxUnreadTotal : items.filter((m) => m.unread).length,
    unreadCount: items.filter((m) => m.unread).length,
    sentCount: sentItems.length,
    items,
    sentItems,
  };
}

const HRMS_SNAPSHOT_FILE = path.join(DATA_DIR, "hrms_approvals.json");
const HRMS_QUEUE_FILE = path.join(DATA_DIR, "hrms_queue.json");
const DISC_RULES_FILE = path.join(DATA_DIR, "discount_rules.json");
const WA_SNAPSHOT_FILE = path.join(DATA_DIR, "whatsapp_others.json");

function defaultDiscountRules() {
  const knownWillApprove = [
    "16271", "4498", "8153", "11959", "43961", "1868",
    "10908", "5038", "67990", "37124", "69796", "58548", "Management"
  ];
  return [
    { key: "type:SPECIAL_CASES", kind: "type", id: "SPECIAL_CASES", action: "deny", remarks: "নতুন করে রেইজ করুন।", whatsapp: "pending", builtIn: true },
    ...knownWillApprove.map((id) => ({
      key: `wa:${id}`,
      kind: "willApprove",
      id,
      action: id === "16271" ? "deny" : "approve",
      remarks: "",
      whatsapp: "pending",
      builtIn: true,
    })),
  ];
}

function readDiscountRules() {
  if (!fs.existsSync(DISC_RULES_FILE)) {
    const seeded = defaultDiscountRules();
    writeJsonArray(DISC_RULES_FILE, seeded);
    return seeded;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DISC_RULES_FILE, "utf8"));
    return Array.isArray(parsed) && parsed.length ? parsed : defaultDiscountRules();
  } catch {
    return defaultDiscountRules();
  }
}

function readJsonArray(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJsonArray(filePath, arr) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(arr, null, 2), "utf8");
}

const readOracleQueue = () => readJsonArray(ORACLE_QUEUE_FILE);
const writeOracleQueue = (q) => writeJsonArray(ORACLE_QUEUE_FILE, q);
const readMoveOrderQueue = () => readJsonArray(MOVE_ORDER_QUEUE_FILE);
const writeMoveOrderQueue = (q) => writeJsonArray(MOVE_ORDER_QUEUE_FILE, q);
const GA_QUEUE_FILE = path.join(DATA_DIR, "ga_queue.json");
const readGaQueue = () => readJsonArray(GA_QUEUE_FILE);
const writeGaQueue = (q) => writeJsonArray(GA_QUEUE_FILE, q);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 2_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function readDataFile(filename) {
  const fullPath = path.join(DATA_DIR, filename);
  if (!fs.existsSync(fullPath)) return null;
  return JSON.parse(fs.readFileSync(fullPath, "utf8"));
}

function getTaskFlowConfig() {
  loadDotEnv();
  const apiUrl = (process.env.TASKFLOW_API_URL || "").trim().replace(/\/+$/, "");
  const token = (process.env.TASKFLOW_API_TOKEN || "").trim();
  if (!apiUrl || !token) {
    const err = new Error("TASKFLOW_API_URL / TASKFLOW_API_TOKEN not configured in portal/.env");
    err.status = 503;
    throw err;
  }
  return { apiUrl, token };
}

async function callTaskFlowApi(method, subPath, bodyObj) {
  const { apiUrl, token } = getTaskFlowConfig();
  const targetUrl = subPath ? `${apiUrl}${subPath}` : apiUrl;
  const headers = {
    Authorization: `Bearer ${token}`,
    "X-Portal-Token": token,
    Accept: "application/json",
  };
  const init = { method, headers, signal: AbortSignal.timeout(20000) };
  if (bodyObj !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(bodyObj);
  }
  const resp = await fetch(targetUrl, init);
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    const err = new Error(`Task-Flow API returned non-JSON (HTTP ${resp.status})`);
    err.status = 502;
    throw err;
  }
  if (!resp.ok) {
    const err = new Error(data.error || `Task-Flow API failed (HTTP ${resp.status})`);
    err.status = resp.status;
    throw err;
  }
  return data;
}

function updateTaskFlowCache(mutator) {
  const cached = readDataFile("taskflow.json");
  if (!cached || !Array.isArray(cached.tasks)) return;
  mutator(cached);
  cached.updatedAt = new Date().toISOString();
  fs.writeFileSync(TASKFLOW_CACHE, JSON.stringify(cached), "utf8");
}

async function syncTaskFlow() {
  const data = await callTaskFlowApi("GET", "");
  if (!Array.isArray(data.tasks)) {
    const err = new Error("Task-Flow API response missing tasks array");
    err.status = 502;
    throw err;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TASKFLOW_CACHE, JSON.stringify(data), "utf8");
  return {
    ok: true,
    syncedAt: new Date().toISOString(),
    updatedAt: data.updatedAt || new Date().toISOString(),
    count: data.tasks.length,
    teamCount: Array.isArray(data.team) ? data.team.length : 0,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

  if (req.method === "OPTIONS") {
    return sendJson(res, 200, { ok: true });
  }

  if (!enforceRemoteAuth(req, res, url)) {
    return;
  }

  // Remote Auth endpoints
  if (url.pathname === "/api/auth/status" && req.method === "GET") {
    return sendJson(res, 200, {
      ok: true,
      local: isLocalRequest(req),
      authenticated: isAuthenticated(req),
      ...getRemoteAuthStatus(),
    });
  }
  if (url.pathname === "/api/auth/login" && req.method === "POST") {
    const rl = checkRateLimit(req);
    if (!rl.allowed) {
      return sendJson(res, 429, { ok: false, error: `Too many failed attempts. Try again in ${rl.retryAfterSec}s.` });
    }
    try {
      const body = await readJsonBody(req);
      if (!verifyRemotePin(body.pin)) {
        recordFailedAttempt(rl.ip);
        return sendJson(res, 401, { ok: false, error: "Invalid Remote Access PIN." });
      }
      clearFailedAttempts(rl.ip);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": buildSessionCookieHeader(req),
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Login failed." });
    }
  }
  if (url.pathname === "/api/auth/logout" && req.method === "POST") {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Set-Cookie": buildClearCookieHeader(),
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname === "/api/auth/pair" && req.method === "GET") {
    const tok = url.searchParams.get("token") || "";
    if (!redeemPairingToken(tok)) {
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<html><body style='font-family:sans-serif;padding:24px;'><h3>Pairing link expired or already used</h3><p>Generate a fresh QR code inside Settings on your PC.</p></body></html>");
    }
    res.writeHead(302, {
      Location: "/",
      "Set-Cookie": buildSessionCookieHeader(req),
      "Cache-Control": "no-store",
    });
    return res.end();
  }

  // Push Device-Approval Flow (auto-approved by default so phone connects immediately after Setup QR scan)
  if (url.pathname === "/api/auth/device-request" && req.method === "POST") {
    const rl = checkRateLimit(req);
    if (!rl.allowed) return sendJson(res, 429, { ok: false, error: `Too many requests. Retry in ${rl.retryAfterSec}s.` });
    try {
      const body = await readJsonBody(req).catch(() => ({}));
      const ip = getClientIp(req);
      const entry = createDeviceRequest({
        deviceName: body.deviceName || "Android Phone",
        appType: body.appType || "erp",
        ip,
      });
      logWork("REMOTE", "info", `QR scanned — received connection request from ${entry.deviceName} (${entry.appType.toUpperCase()}) [${ip || "unknown"}]`);
      const approved = approveDeviceRequest(entry.requestId);
      const st = getDeviceRequestStatus(entry.requestId);
      logWork("REMOTE", "ok", `Auto-approved ${approved.deviceName} (${approved.appType.toUpperCase()}) — session granted immediately`);
      const headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      };
      if (st?.token) {
        headers["Set-Cookie"] = buildCookieHeaderForToken(req, st.token);
      }
      res.writeHead(200, headers);
      return res.end(JSON.stringify({
        ok: true,
        autoApproved: true,
        requestId: entry.requestId,
        code: entry.code,
        status: "approved",
        deviceId: approved.deviceId,
        deviceName: approved.deviceName,
        appType: approved.appType,
        token: st?.token || "",
      }));
    } catch (err) {
      logWork("REMOTE", "err", `Phone connection error: ${err.message || "failed"}`);
      return sendJson(res, 400, { ok: false, error: err.message || "Request failed." });
    }
  }
  if (url.pathname === "/api/auth/device-request/status" && req.method === "GET") {
    const id = url.searchParams.get("id") || "";
    const st = getDeviceRequestStatus(id);
    if (!st) return sendJson(res, 404, { ok: false, error: "Request not found or expired." });
    if (st.status === "approved" && st.token) {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": buildCookieHeaderForToken(req, st.token),
        "Cache-Control": "no-store",
      });
      return res.end(JSON.stringify({ ok: true, ...st }));
    }
    return sendJson(res, 200, { ok: true, ...st });
  }
  if (url.pathname === "/api/auth/device-requests" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, ...listDeviceRequests() });
  }
  if (/^\/api\/auth\/device-requests\/[^/]+\/approve$/.test(url.pathname) && req.method === "POST") {
    try {
      const id = decodeURIComponent(url.pathname.split("/")[4]);
      const out = approveDeviceRequest(id);
      logWork("SYS", "ok", `Approved phone device: ${out.deviceName} (${out.appType.toUpperCase()})`);
      return sendJson(res, 200, { ...out, ...listDeviceRequests() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Approve failed." });
    }
  }
  if (/^\/api\/auth\/device-requests\/[^/]+\/deny$/.test(url.pathname) && req.method === "POST") {
    try {
      const id = decodeURIComponent(url.pathname.split("/")[4]);
      const out = denyDeviceRequest(id);
      logWork("SYS", "warn", `Denied phone access request: ${id}`);
      return sendJson(res, 200, { ...out, ...listDeviceRequests() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Deny failed." });
    }
  }
  if (url.pathname.startsWith("/api/auth/devices/") && req.method === "DELETE") {
    try {
      const deviceId = decodeURIComponent(url.pathname.slice("/api/auth/devices/".length));
      const out = revokeApprovedDevice(deviceId);
      logWork("SYS", "write", `Revoked phone device: ${out.deviceName}`);
      return sendJson(res, 200, { ...out, ...listDeviceRequests() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Revoke failed." });
    }
  }

  // Remote PIN & Tunnel Token credentials
  if (url.pathname === "/api/credentials/remote-pin" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, ...getRemoteAuthStatus(), tunnelToken: getTunnelTokenStatus() });
  }
  if (url.pathname === "/api/credentials/remote-pin" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const status = saveRemotePin(body.pin, { requireLocally: Boolean(body.requireLocally) });
      if (body.tunnelToken && String(body.tunnelToken).trim()) saveTunnelToken(body.tunnelToken);
      logWork("REMOTE", "write", "Remote Access PIN updated (hashed with PBKDF2-SHA256).");
      return sendJson(res, 200, { ok: true, ...status, tunnelToken: getTunnelTokenStatus() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/credentials/remote-pin" && req.method === "DELETE") {
    stopTunnel();
    clearRemotePin();
    clearTunnelToken();
    logWork("REMOTE", "write", "Remote Access PIN cleared & tunnel stopped.");
    return sendJson(res, 200, { ok: true, ...getRemoteAuthStatus(), tunnelToken: getTunnelTokenStatus() });
  }

  // Cisco AnyConnect VPN credentials & control
  if (url.pathname === "/api/credentials/vpn" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, ...getVpnCredentialStatus() });
  }
  if (url.pathname === "/api/credentials/vpn" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const status = saveVpnCredential({
        server: body.server,
        backupServer: body.backupServer,
        username: body.username,
        password: body.password,
      });
      logWork("VPN", "write", `Saved encrypted Cisco VPN settings (${status.username} @ ${status.server}).`);
      return sendJson(res, 200, { ok: true, ...status });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/credentials/vpn" && req.method === "DELETE") {
    clearVpnCredential();
    logWork("VPN", "write", "Cleared saved Cisco VPN password.");
    return sendJson(res, 200, { ok: true, ...getVpnCredentialStatus() });
  }
  if (url.pathname === "/api/vpn/status" && req.method === "GET") {
    return sendJson(res, 200, await getVpnStatus());
  }
  if (url.pathname === "/api/vpn/connect" && req.method === "POST") {
    try {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await connectVpn({ useBackup: Boolean(body.useBackup) });
      return sendJson(res, result.ok === false ? 500 : 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "VPN connect failed." });
    }
  }
  if (url.pathname === "/api/vpn/disconnect" && req.method === "POST") {
    try {
      return sendJson(res, 200, await disconnectVpn());
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "VPN disconnect failed." });
    }
  }

  // Remote access, HTTPS tunnel, Phone QR Pairing & Android APK download
  if (url.pathname === "/api/remote/status" && req.method === "GET") {
    let meta = {};
    try { if (fs.existsSync(APK_META_FILE)) meta = JSON.parse(fs.readFileSync(APK_META_FILE, "utf8")); } catch {}
    let apkInfo = { available: false, version: meta.version || "1.0.0", sizeBytes: 0, fileName: "WaltonERP-latest.apk", updatedAt: null };
    if (fs.existsSync(APK_LATEST_FILE)) {
      const st = fs.statSync(APK_LATEST_FILE);
      apkInfo = {
        available: true,
        version: meta.version || "1.0.0",
        sizeBytes: st.size,
        fileName: meta.fileName || "WaltonERP-v1.0.0.apk",
        updatedAt: meta.updatedAt || st.mtime.toISOString(),
        githubReleaseUrl: meta.githubReleaseUrl || "https://github.com/seumwrathchild-dot/all-in-one-erp/releases/latest",
      };
    }
    let pulseApkInfo = { available: false, version: meta.version || "1.1.0", sizeBytes: 0, fileName: "PulseAI-latest.apk", updatedAt: null };
    if (fs.existsSync(PULSE_APK_LATEST_FILE)) {
      const pst = fs.statSync(PULSE_APK_LATEST_FILE);
      pulseApkInfo = {
        available: true,
        version: meta.version || "1.1.0",
        sizeBytes: pst.size,
        fileName: meta.pulseFileName || "PulseAI-v1.1.0.apk",
        updatedAt: meta.updatedAt || pst.mtime.toISOString(),
        githubReleaseUrl: meta.githubReleaseUrl || "https://github.com/seumwrathchild-dot/all-in-one-erp/releases/latest",
      };
    }
    const devReqs = listDeviceRequests();
    return sendJson(res, 200, {
      ok: true,
      port: PORT,
      lanUrls: getLanUrls(PORT),
      tunnel: getTunnelStatus(),
      auth: getRemoteAuthStatus(),
      apk: apkInfo,
      pulseApk: pulseApkInfo,
      pendingDevicesCount: devReqs.pending.length,
    });
  }
  if (url.pathname === "/api/remote/tunnel/start" && req.method === "POST") {
    try {
      const tunnel = await startTunnel({ port: PORT });
      return sendJson(res, tunnel.running ? 200 : 500, { ok: tunnel.running, tunnel, error: tunnel.lastError || "" });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Tunnel start failed." });
    }
  }
  if (url.pathname === "/api/remote/tunnel/stop" && req.method === "POST") {
    return sendJson(res, 200, { ok: true, tunnel: stopTunnel() });
  }
  if (url.pathname === "/api/remote/qr" && req.method === "GET") {
    try {
      const lan = getLanUrls(PORT);
      const t = getTunnelStatus();
      const baseUrl = t.publicUrl || (lan[0]?.url) || `http://127.0.0.1:${PORT}`;
      const pair = createPairingToken();
      const pairPayload = `${baseUrl}/api/auth/pair?token=${encodeURIComponent(pair.token)}`;
      const apkUrl = `${baseUrl}/api/remote/apk?token=${encodeURIComponent(pair.token)}`;
      const [pairQr, apkQr] = await Promise.all([
        QRCode.toDataURL(pairPayload, { margin: 1, width: 220 }),
        QRCode.toDataURL(apkUrl, { margin: 1, width: 220 }),
      ]);
      return sendJson(res, 200, {
        ok: true,
        baseUrl,
        pairUrl: pairPayload,
        apkUrl,
        pairQr,
        apkQr,
        expiresAt: pair.expiresAt,
        apkAvailable: fs.existsSync(APK_LATEST_FILE),
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "QR generation failed." });
    }
  }
  // Strictly localhost-only: Full Credentials Transfer QR for self-sufficient phone APKs
  if (url.pathname === "/api/remote/credentials-qr" && req.method === "GET") {
    if (!isLocalRequest(req)) {
      return sendJson(res, 403, { ok: false, error: "Full Credentials QR is only available on the PC (localhost)." });
    }
    try {
      const safeDec = (fn) => { try { return fn() || null; } catch { return null; } };
      const oracle = safeDec(decryptOracleCredentialInMemory);
      const webs = safeDec(decryptWebsCredentialInMemory);
      const gemini = safeDec(decryptGeminiCredentialInMemory);
      const mail = safeDec(decryptMailCredentialInMemory);
      const vpn = safeDec(decryptVpnCredentialInMemory);
      const tunnel = getTunnelStatus();
      const urls = [];
      if (tunnel?.url) urls.push(tunnel.url);
      for (const u of getLanUrls(PORT)) urls.push(u);
      const included = [];
      const creds = {};
      if (oracle?.username || oracle?.password) { creds.oracle = { username: oracle.username || "", password: oracle.password || "" }; included.push("Oracle"); }
      if (webs?.username || webs?.password) { creds.webs = { username: webs.username || "", password: webs.password || "" }; included.push("WEBS/HRMS"); }
      if (mail?.email || mail?.password) { creds.mail = { url: mail.url || "", email: mail.email || "", username: mail.username || "", password: mail.password || "" }; included.push("Mail EWS"); }
      if (vpn?.username || vpn?.password) { creds.vpn = { server: vpn.primaryServer || vpn.server || "", backupServer: vpn.backupServer || "", username: vpn.username || "", password: vpn.password || "" }; included.push("VPN"); }
      if (gemini?.apiKey) { creds.gemini = { apiKey: gemini.apiKey }; included.push("Gemini AI"); }
      const payloadObj = {
        type: "walton-erp-full-creds",
        v: 1,
        urls,
        creds,
        exportedAt: new Date().toISOString(),
      };
      const payloadStr = JSON.stringify(payloadObj);
      const qrDataUrl = await QRCode.toDataURL(payloadStr, {
        margin: 1,
        width: 320,
        errorCorrectionLevel: "L",
      });
      logWork("REMOTE", "info", `Full Credentials QR generated on localhost (${included.join(", ") || "no credentials saved"})`);
      return sendJson(res, 200, { ok: true, qrDataUrl, included, urlCount: urls.length, payloadBytes: payloadStr.length });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: "Payload too large or QR generation failed: " + (err.message || "error") });
    }
  }

  if (url.pathname === "/api/remote/setup-qr" && req.method === "GET") {
    try {
      const lan = getLanUrls(PORT);
      const t = getTunnelStatus();
      const lanUrls = lan.map((x) => x.url).filter(Boolean);
      const tunnelUrl = t.running && t.publicUrl ? t.publicUrl : "";
      const primaryUrl = tunnelUrl || lanUrls[0] || `http://127.0.0.1:${PORT}`;
      const payload = JSON.stringify({
        t: "walton_erp_setup",
        url: primaryUrl,
        tunnelUrl,
        lanUrls,
      });
      const qrDataUrl = await QRCode.toDataURL(payload, { margin: 1, width: 220 });
      logWork("REMOTE", "info", `Setup QR refreshed (${[tunnelUrl, ...lanUrls].filter(Boolean).join(", ")})`);
      return sendJson(res, 200, { ok: true, url: primaryUrl, tunnelUrl, lanUrls, qrDataUrl });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Setup QR generation failed." });
    }
  }
  if (url.pathname === "/api/remote/apk" && req.method === "GET") {
    if (!fs.existsSync(APK_LATEST_FILE)) {
      return sendJson(res, 404, { ok: false, error: "Android APK has not been built yet." });
    }
    const st = fs.statSync(APK_LATEST_FILE);
    let dlName = "WaltonERP-v1.0.0.apk";
    try {
      if (fs.existsSync(APK_META_FILE)) {
        const meta = JSON.parse(fs.readFileSync(APK_META_FILE, "utf8"));
        if (meta.fileName) dlName = meta.fileName;
      }
    } catch {}
    res.writeHead(200, {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Length": st.size,
      "Content-Disposition": `attachment; filename="${dlName.replace(/["\\\r\n]/g, "_")}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
    return fs.createReadStream(APK_LATEST_FILE).pipe(res);
  }
  if (url.pathname === "/api/remote/pulse-apk" && req.method === "GET") {
    if (!fs.existsSync(PULSE_APK_LATEST_FILE)) {
      return sendJson(res, 404, { ok: false, error: "Pulse AI Android APK has not been built yet." });
    }
    const st = fs.statSync(PULSE_APK_LATEST_FILE);
    let dlName = "PulseAI-v1.1.0.apk";
    try {
      if (fs.existsSync(APK_META_FILE)) {
        const meta = JSON.parse(fs.readFileSync(APK_META_FILE, "utf8"));
        if (meta.pulseFileName) dlName = meta.pulseFileName;
      }
    } catch {}
    res.writeHead(200, {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Length": st.size,
      "Content-Disposition": `attachment; filename="${dlName.replace(/["\\\r\n]/g, "_")}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
    return fs.createReadStream(PULSE_APK_LATEST_FILE).pipe(res);
  }

  if (url.pathname === "/api/health") {
    loadDotEnv();
    return sendJson(res, 200, {
      ok: true,
      time: new Date().toISOString(),
      taskFlowConfigured: Boolean((process.env.TASKFLOW_API_URL || "").trim() && (process.env.TASKFLOW_API_TOKEN || "").trim()),
    });
  }

  // Matrix Live Work Log (SSE + Ring Buffer)
  if (url.pathname === "/api/logs" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, logs: getRecentLogs() });
  }
  if (url.pathname === "/api/logs/stream" && req.method === "GET") {
    return attachLogStream(req, res);
  }
  if (url.pathname === "/api/logs/clear" && req.method === "POST") {
    clearLogs();
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === "/api/product-quality/cellphone") {
    const data = readDataFile("cellphone_quality.json");
    if (!data) return sendJson(res, 404, { error: "cellphone_quality.json not found" });
    return sendJson(res, 200, data);
  }

  if (url.pathname === "/api/product-quality/it") {
    const data = readDataFile("it_quality.json");
    if (!data) return sendJson(res, 404, { error: "it_quality.json not found" });
    return sendJson(res, 200, data);
  }

  if (url.pathname === "/api/oracle" && req.method === "GET") {
    const data = readDataFile("oracle.json");
    if (!data) return sendJson(res, 404, { error: "oracle.json not found" });
    return sendJson(res, 200, { ...data, queue: readOracleQueue() });
  }

  if (url.pathname === "/api/global-approvals" && req.method === "GET") {
    const data = readDataFile("global_approvals.json");
    if (!data) return sendJson(res, 404, { error: "global_approvals.json not found" });
    const items = Array.isArray(data.items)
      ? data.items.map((it) => ({ ...it, waConfirm: matchRecordInWhatsApp("global-approval", it) }))
      : [];
    return sendJson(res, 200, { ...data, items, queue: readGaQueue() });
  }

  // Global Approval Queue (supports approve, not_recommended, forward, upload)
  if (url.pathname === "/api/global-approvals/queue" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, queue: readGaQueue() });
  }
  if (url.pathname === "/api/global-approvals/queue" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const code = String(body.code || "").trim();
      if (!code) return sendJson(res, 400, { ok: false, error: "Missing code." });
      const action = String(body.action || "approve").trim().toLowerCase();
      const comment = String(body.comment || "").trim();
      const forwardTo = action === "forward" ? String(body.forwardTo || "creator").trim() : undefined;
      const queue = readGaQueue();
      const entry = { code, action, comment, ...(forwardTo ? { forwardTo } : {}), queuedAt: new Date().toISOString() };
      const idx = queue.findIndex((q) => String(q.code) === code && q.action !== "upload");
      if (idx >= 0) queue[idx] = entry;
      else queue.push(entry);
      writeGaQueue(queue);
      return sendJson(res, 200, { ok: true, entry, queue });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  // Global Approval Reference Attachment Upload (queues file for next Sync)
  if (url.pathname === "/api/global-approvals/upload" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const code = String(body.code || "").trim();
      const fileName = String(body.fileName || "attachment.pdf").replace(/[^a-zA-Z0-9._-]/g, "_");
      const contentBase64 = String(body.contentBase64 || "");
      const comment = String(body.comment || "").trim();
      if (!code || !contentBase64) {
        return sendJson(res, 400, { ok: false, error: "code and file are required." });
      }
      const uploadDir = path.join(DATA_DIR, "ga_uploads");
      fs.mkdirSync(uploadDir, { recursive: true });
      const savedName = `${code}_${Date.now()}_${fileName}`;
      const savedPath = path.join(uploadDir, savedName);
      fs.writeFileSync(savedPath, Buffer.from(contentBase64, "base64"));
      const queue = readGaQueue();
      const entry = {
        code,
        action: "upload",
        comment,
        fileName,
        filePath: savedPath,
        queuedAt: new Date().toISOString(),
      };
      queue.push(entry);
      writeGaQueue(queue);
      return sendJson(res, 200, { ok: true, entry, queue });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Upload queue failed." });
    }
  }
  const gaQDel = url.pathname.match(/^\/api\/global-approvals\/queue\/([^/]+)$/);
  if (gaQDel && req.method === "DELETE") {
    const code = decodeURIComponent(gaQDel[1]);
    const queue = readGaQueue().filter((q) => String(q.code) !== code);
    writeGaQueue(queue);
    return sendJson(res, 200, { ok: true, queue });
  }

  // Global Approval Sync (reuses encrypted HRMS login)
  if (url.pathname === "/api/global-approvals/sync" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun);
      const queue = readGaQueue();
      logWork("GA", dryRun ? "info" : "write", `Global Approval sync started (${dryRun ? "DRY RUN" : "READ+WRITE"}, ${queue.length} queued)`);
      await ensureOfficeVpnConnected({ reason: "Global Approval sync" });
      const result = await runGlobalApprovalSync({ queue, dryRun, headless: true });
      const liveCodes = Array.isArray(result.items) ? new Set(result.items.map((i) => String(i.code))) : null;
      if (!dryRun) {
        const doneCodes = new Set(
          (result.results || [])
            .filter((r) => r.outcome === "submitted" || r.outcome === "not_found")
            .map((r) => String(r.code))
        );
        const remaining = queue.filter((q) => !doneCodes.has(String(q.code)) && (!liveCodes || liveCodes.has(String(q.code))));
        writeGaQueue(remaining);
        result.remainingQueue = remaining;
      } else if (liveCodes) {
        const remaining = queue.filter((q) => liveCodes.has(String(q.code)));
        if (remaining.length !== queue.length) writeGaQueue(remaining);
        result.remainingQueue = remaining;
      } else {
        result.remainingQueue = queue;
      }
      logWork("GA", "ok", `Global Approval sync complete · ${(result.items || []).length} items · ${(result.remainingQueue || []).length} queued · ${result.pdfsCached || 0} PDF(s) cached`);
      return sendJson(res, 200, result);
    } catch (err) {
      logWork("GA", "err", `Global Approval sync error: ${err.message || "failed"}`);
      return sendJson(res, 500, { ok: false, error: err.message || "Global Approval sync failed." });
    }
  }

  // Re-sync a single Global Approval item's PDF & details (read-only)
  if (url.pathname === "/api/global-approvals/resync-pdf" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const code = String(body.code || "").trim();
      const type = String(body.type || "").trim();
      if (!code) return sendJson(res, 400, { ok: false, error: "Missing code." });
      const result = await resyncSingleGaPdf({ code, type, headless: true });
      return sendJson(res, result.ok ? 200 : 404, result);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "PDF resync failed." });
    }
  }

  // Discount (WCRM) live snapshot & queue endpoints
  if (url.pathname === "/api/discounts" && req.method === "GET") {
    let snap = { updatedAt: null, items: [], total: 0 };
    if (fs.existsSync(DISC_SNAPSHOT_FILE)) {
      try { snap = JSON.parse(fs.readFileSync(DISC_SNAPSHOT_FILE, "utf8")); } catch {}
    }
    const items = Array.isArray(snap.items)
      ? snap.items.map((it) => ({ ...it, waConfirm: matchRecordInWhatsApp("discount", it) }))
      : [];
    let queue = readJsonArray(DISC_QUEUE_FILE);
    if (snap.updatedAt && queue.length > 0) {
      const liveSrs = new Set(items.map((it) => String(it.sr)));
      const pruned = queue.filter((q) => liveSrs.has(String(q.sr)));
      if (pruned.length !== queue.length) {
        writeJsonArray(DISC_QUEUE_FILE, pruned);
        queue = pruned;
      }
    }
    return sendJson(res, 200, { ok: true, ...snap, items, queue });
  }
  if (url.pathname === "/api/discounts/queue" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, queue: readJsonArray(DISC_QUEUE_FILE) });
  }
  if (url.pathname === "/api/discounts/queue" && req.method === "DELETE") {
    writeJsonArray(DISC_QUEUE_FILE, []);
    logWork("DISC", "write", "Cleared entire Discount queue.");
    return sendJson(res, 200, { ok: true, queue: [] });
  }
  if (url.pathname === "/api/discounts/queue" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const sr = String(body.sr || "").trim();
      const reqId = String(body.reqId || "").trim();
      if (!sr) return sendJson(res, 400, { ok: false, error: "Missing SR." });
      const action = String(body.action || "approve").toLowerCase() === "deny" ? "deny" : "approve";
      const remarks = String(body.remarks || "").trim();
      const finalPercentage = body.finalPercentage !== undefined && body.finalPercentage !== "" ? Number(body.finalPercentage) : null;
      const detailUrl = String(body.detailUrl || "").trim();
      const queue = readJsonArray(DISC_QUEUE_FILE);
      const entry = { sr, reqId, action, remarks, finalPercentage, detailUrl, queuedAt: new Date().toISOString() };
      const idx = queue.findIndex((q) => String(q.sr) === sr);
      if (idx >= 0) queue[idx] = entry;
      else queue.push(entry);
      writeJsonArray(DISC_QUEUE_FILE, queue);
      return sendJson(res, 200, { ok: true, entry, queue });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  const discQDel = url.pathname.match(/^\/api\/discounts\/queue\/([^/]+)$/);
  if (discQDel && req.method === "DELETE") {
    const sr = decodeURIComponent(discQDel[1]);
    const queue = readJsonArray(DISC_QUEUE_FILE).filter((q) => String(q.sr) !== sr);
    writeJsonArray(DISC_QUEUE_FILE, queue);
    return sendJson(res, 200, { ok: true, queue });
  }
  if (url.pathname === "/api/discounts/sync" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun);
      const queue = readJsonArray(DISC_QUEUE_FILE);
      logWork("DISC", dryRun ? "info" : "write", `WCRM Discount sync started (${dryRun ? "DRY RUN" : "READ+WRITE"}, ${queue.length} queued)`);
      await ensureOfficeVpnConnected({ reason: "Discount sync" });
      const result = await runDiscountSync({ queue, dryRun, headless: true });
      const liveSrs = Array.isArray(result.items) ? new Set(result.items.map((i) => String(i.sr))) : null;
      if (!dryRun) {
        const doneSrs = new Set((result.results || []).filter((r) => r.outcome === "submitted" || r.outcome === "permission_blocked").map((r) => String(r.sr)));
        const remaining = queue.filter((q) => !doneSrs.has(String(q.sr)) && (!liveSrs || liveSrs.has(String(q.sr))));
        writeJsonArray(DISC_QUEUE_FILE, remaining);
        result.remainingQueue = remaining;
      } else if (liveSrs) {
        const remaining = queue.filter((q) => liveSrs.has(String(q.sr)));
        if (remaining.length !== queue.length) writeJsonArray(DISC_QUEUE_FILE, remaining);
        result.remainingQueue = remaining;
      } else {
        result.remainingQueue = queue;
      }
      logWork("DISC", "ok", `WCRM Discount sync complete · ${(result.items || []).length} rows · ${(result.remainingQueue || []).length} queued`);
      return sendJson(res, 200, result);
    } catch (err) {
      logWork("DISC", "err", `Discount sync error: ${err.message || "failed"}`);
      return sendJson(res, 500, { ok: false, error: err.message || "Discount sync failed." });
    }
  }
  // HRMS Approval — Compiled pending Home notifications across all categories
  if (url.pathname === "/api/hrms-approvals" && req.method === "GET") {
    let snap = { updatedAt: null, totalCount: 0, types: [], items: [] };
    if (fs.existsSync(HRMS_SNAPSHOT_FILE)) {
      try { snap = JSON.parse(fs.readFileSync(HRMS_SNAPSHOT_FILE, "utf8")); } catch {}
    }
    let queue = readJsonArray(HRMS_QUEUE_FILE);
    if (snap.updatedAt && Array.isArray(snap.items) && queue.length > 0) {
      const liveRefs = new Set(snap.items.map((i) => String(i.refNo)));
      const cleaned = queue.filter((q) => liveRefs.has(String(q.refNo)));
      if (cleaned.length !== queue.length) {
        writeJsonArray(HRMS_QUEUE_FILE, cleaned);
        queue = cleaned;
      }
    }
    return sendJson(res, 200, { ok: true, ...snap, queue });
  }
  if (url.pathname === "/api/hrms-approvals/queue" && req.method === "DELETE") {
    writeJsonArray(HRMS_QUEUE_FILE, []);
    return sendJson(res, 200, { ok: true, queue: [] });
  }
  if (url.pathname === "/api/hrms-approvals/queue" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const refNo = String(body.refNo || "").trim();
      if (!refNo) return sendJson(res, 400, { ok: false, error: "Missing refNo." });
      const action = String(body.action || "").trim().toLowerCase();
      if (!["approve", "deny"].includes(action)) {
        return sendJson(res, 400, { ok: false, error: "Invalid action (expected approve or deny)." });
      }
      const comment = String(body.comment || "").trim();
      const detailUrl = String(body.detailUrl || "").trim();
      const type = String(body.type || "").trim();
      const queue = readJsonArray(HRMS_QUEUE_FILE);
      const entry = { refNo, detailUrl, type, action, comment, queuedAt: new Date().toISOString() };
      const idx = queue.findIndex((q) => String(q.refNo) === refNo);
      if (idx >= 0) queue[idx] = entry;
      else queue.push(entry);
      writeJsonArray(HRMS_QUEUE_FILE, queue);
      return sendJson(res, 200, { ok: true, entry, queue });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  const hrmsQDel = url.pathname.match(/^\/api\/hrms-approvals\/queue\/([^/]+)$/);
  if (hrmsQDel && req.method === "DELETE") {
    const refNo = decodeURIComponent(hrmsQDel[1]);
    const queue = readJsonArray(HRMS_QUEUE_FILE).filter((q) => String(q.refNo) !== refNo);
    writeJsonArray(HRMS_QUEUE_FILE, queue);
    return sendJson(res, 200, { ok: true, queue });
  }
  if (url.pathname === "/api/hrms-approvals/sync" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun);
      const queue = readJsonArray(HRMS_QUEUE_FILE);
      logWork("HRMS", dryRun ? "info" : "write", `HRMS sync started (${dryRun ? "DRY RUN" : "READ+WRITE"}, ${queue.length} queued)`);
      await ensureOfficeVpnConnected({ reason: "HRMS sync" });
      const result = await runHrmsSync({ queue, dryRun });
      const liveRefs = Array.isArray(result.items) ? new Set(result.items.map((i) => String(i.refNo))) : null;
      if (!dryRun) {
        const doneRefs = new Set(
          (result.results || [])
            .filter((r) => r.outcome === "submitted" || r.outcome === "skipped")
            .map((r) => String(r.refNo))
        );
        const remaining = queue.filter((q) => !doneRefs.has(String(q.refNo)) && (!liveRefs || liveRefs.has(String(q.refNo))));
        writeJsonArray(HRMS_QUEUE_FILE, remaining);
        result.remainingQueue = remaining;
      } else if (liveRefs) {
        const remaining = queue.filter((q) => liveRefs.has(String(q.refNo)));
        if (remaining.length !== queue.length) writeJsonArray(HRMS_QUEUE_FILE, remaining);
        result.remainingQueue = remaining;
      } else {
        result.remainingQueue = queue;
      }
      logWork("HRMS", "ok", `HRMS sync complete · ${result.totalCount || 0} pending across ${(result.types || []).length} types · ${(result.remainingQueue || []).length} queued`);
      return sendJson(res, 200, result);
    } catch (err) {
      logWork("HRMS", "err", `HRMS sync error: ${err.message || "failed"}`);
      return sendJson(res, 500, { ok: false, error: err.message || "HRMS sync failed." });
    }
  }

  if (url.pathname === "/api/discounts/rules" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, rules: readDiscountRules() });
  }
  if (url.pathname === "/api/discounts/rules" && req.method === "PUT") {
    try {
      const body = await readJsonBody(req);
      const rules = Array.isArray(body.rules) ? body.rules : [];
      writeJsonArray(DISC_RULES_FILE, rules);
      return sendJson(res, 200, { ok: true, rules });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // Others (WP) — Unified Baileys WhatsApp Engine (100% exact @g.us vs @s.whatsapp.net)
  if (url.pathname === "/api/others/wp" && req.method === "GET") {
    const st = getWaStatus();
    const snap = buildOthersSnapshot();
    return sendJson(res, 200, { ...snap, ...st, ok: true });
  }
  if (url.pathname === "/api/others/wp/status" && req.method === "GET") {
    return sendJson(res, 200, getWaStatus());
  }
  if (url.pathname === "/api/others/wp/link" && req.method === "POST") {
    try {
      const st = await startWaConnection();
      return sendJson(res, 200, st);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "WhatsApp link failed." });
    }
  }
  if (url.pathname === "/api/others/wp/logout" && req.method === "POST") {
    try {
      const st = await logoutWa();
      return sendJson(res, 200, st);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Logout failed." });
    }
  }
  if (url.pathname === "/api/others/wp/sync" && req.method === "POST") {
    try {
      const st = getWaStatus();
      if (!st.linked) {
        return sendJson(res, 401, { ok: false, needsLogin: true, error: "Not linked yet. Open Settings -> Link WhatsApp (QR) to scan once." });
      }
      if (!st.connected && !st.connecting) {
        await startWaConnection();
      }
      const resSnap = refreshOthersSnapshotNow();
      return sendJson(res, 200, { ...resSnap, ...getWaStatus(), ok: true });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "WhatsApp sync failed." });
    }
  }
  if (url.pathname === "/api/others/wp/send" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const target = body.jid || body.phone || "";
      logWork("WP", "info", `Sending WhatsApp text to ${target}...`);
      const out = await sendWaText(target, body.text || body.message || "");
      logWork("WP", "write", `✓ Sent WhatsApp text to ${out.jid} (id: ${out.messageId || "ok"})`);
      return sendJson(res, 200, out);
    } catch (err) {
      logWork("WP", "err", `✕ WhatsApp send failed: ${err.message || "error"}`);
      return sendJson(res, 500, { ok: false, error: err.message || "WhatsApp send failed." });
    }
  }
  if (url.pathname === "/api/others/wp/send-image" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 15_000_000);
      const target = body.jid || body.phone || "";
      logWork("WP", "info", `Sending Poke screenshot to ${target}...`);
      const out = await sendWaImage(target, body.imageBase64 || body.image || "", body.caption || "");
      logWork("WP", "write", `✓ Poke screenshot sent to ${out.jid} (id: ${out.messageId || "ok"}) · "${(out.caption || "").slice(0, 60)}"`);
      return sendJson(res, 200, out);
    } catch (err) {
      logWork("WP", "err", `✕ Poke screenshot failed: ${err.message || "error"}`);
      return sendJson(res, 500, { ok: false, error: err.message || "WhatsApp image send failed." });
    }
  }
  if (url.pathname === "/api/others/wp/close" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const result = closeWpItem(body.itemId);
      if (!result.ok) return sendJson(res, 400, result);
      return sendJson(res, 200, { ...result, ...getWaStatus(), ok: true });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Close failed." });
    }
  }
  if (url.pathname === "/api/others/wp/close-before" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      let cutoffSec = Number(body.cutoffSec) || 0;
      if (!cutoffSec && body.beforeDate) {
        const s = String(body.beforeDate).trim();
        const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00+06:00` : s;
        cutoffSec = Math.floor(new Date(iso).getTime() / 1000);
      }
      const result = closeWpBefore(cutoffSec);
      if (!result.ok) return sendJson(res, 400, result);
      logWork("WP", "write", `Bulk closed ${result.totalClosed} WhatsApp items (${result.closedMentions} mentions, ${result.closedDirect} 1:1) before ${body.beforeDate || new Date(cutoffSec * 1000).toISOString().slice(0, 10)}`);
      return sendJson(res, 200, { ...result, ...getWaStatus(), ok: true });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Bulk close failed." });
    }
  }
  if (url.pathname === "/api/others/wp/load-history" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const result = await loadEarlierHistory(body.itemId);
      return sendJson(res, result.ok ? 200 : 400, { ...result, ...getWaStatus() });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Load history failed." });
    }
  }
  const waMediaMatch = url.pathname.match(/^\/api\/others\/wp\/media\/([^/]+)$/);
  if (waMediaMatch && req.method === "GET") {
    try {
      const found = await resolveAndGetMediaFile(decodeURIComponent(waMediaMatch[1]));
      if (!found || !fs.existsSync(found.filePath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Media not found");
      }
      const headers = {
        "Content-Type": found.mime || (found.isDocument ? "application/octet-stream" : "image/jpeg"),
        "Cache-Control": "private, max-age=86400",
      };
      if (found.isDocument) {
        const safeName = String(found.fileName || "document").replace(/["\\\r\n]/g, "_");
        headers["Content-Disposition"] = `attachment; filename="${safeName}"`;
        headers["X-Content-Type-Options"] = "nosniff";
      }
      res.writeHead(200, headers);
      return fs.createReadStream(found.filePath).pipe(res);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(err.message || "Media error");
    }
  }

  // Top Tier — wired to Baileys WP + Outlook Classic COM + Global Approval
  if (url.pathname === "/api/top-tier" && req.method === "GET") {
    return sendJson(res, 200, hydrateTopTier());
  }
  if (url.pathname === "/api/top-tier" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim();
      if (!name) return sendJson(res, 400, { ok: false, error: "Name is required." });
      const roster = readTopTierRoster();
      const entry = {
        id: "exec-" + Date.now(),
        name,
        role: String(body.role || "").trim() || "Top Tier",
        wpNumber: String(body.wpNumber || "").trim(),
        email: String(body.email || "").trim(),
        empId: String(body.empId || "").trim(),
      };
      roster.push(entry);
      writeJsonArray(TOP_TIER_FILE, roster);
      return sendJson(res, 200, { ...hydrateTopTier(), entry });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/top-tier/sync" && req.method === "POST") {
    try {
      const outlookSync = syncOutlookInbox({ maxItems: 250 });
      try { refreshOthersSnapshotNow(); } catch {}
      return sendJson(res, 200, { ...hydrateTopTier(), outlookSync });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Top Tier sync failed." });
    }
  }
  if (url.pathname === "/api/top-tier/done" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const done = body.done !== false;
      const doneMap = readTopTierDoneMap();
      const nowSec = Math.floor(Date.now() / 1000);
      const list = Array.isArray(body.items)
        ? body.items
        : (body.itemId ? [{ itemId: body.itemId, ts: body.ts }] : []);
      if (!list.length) {
        return sendJson(res, 400, { ok: false, error: "Missing itemId or items." });
      }
      for (const entry of list) {
        const id = String(entry?.itemId || "").trim();
        if (!id) continue;
        if (done) {
          doneMap[id] = Math.max(Number(entry?.ts) || 0, nowSec);
        } else {
          delete doneMap[id];
        }
      }
      writeTopTierDoneMap(doneMap);
      return sendJson(res, 200, hydrateTopTier());
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Failed to save done state." });
    }
  }
  // Dedicated Mail module (Hybrid Exchange EWS + Outlook Classic COM fallback)
  if (url.pathname === "/api/mail" && req.method === "GET") {
    return sendJson(res, 200, buildMailPayload());
  }
  if (url.pathname === "/api/mail/sync" && req.method === "POST") {
    try {
      await ensureOfficeVpnConnected({ reason: "Mail sync" });
      const outlookSync = syncOutlookInbox({ maxItems: 250, maxSent: 150 });
      return sendJson(res, 200, { ...buildMailPayload(), outlookSync });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Mail sync failed." });
    }
  }
  if (url.pathname === "/api/mail/test" && req.method === "POST") {
    try {
      const result = testMailConnection();
      return sendJson(res, result.ok ? 200 : 502, result);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Mail test failed." });
    }
  }
  if (url.pathname === "/api/mail/message" && req.method === "GET") {
    try {
      const id = String(url.searchParams.get("id") || "").trim();
      if (!id) return sendJson(res, 400, { ok: false, error: "Missing mail id." });
      return sendJson(res, 200, getMailMessage(id));
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Failed to load message." });
    }
  }
  if (url.pathname === "/api/mail/attachment" && req.method === "GET") {
    try {
      const id = String(url.searchParams.get("id") || "").trim();
      if (!id) return sendJson(res, 400, { ok: false, error: "Missing attachment id." });
      const att = getMailAttachment(id);
      const buf = Buffer.from(att.contentBase64, "base64");
      const safeName = String(att.name || "attachment.bin").replace(/["\\\r\n]/g, "_");
      res.writeHead(200, {
        "Content-Type": att.contentType || "application/octet-stream",
        "Content-Length": buf.length,
        "Content-Disposition": `attachment; filename="${safeName}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
      res.end(buf);
      return;
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Attachment download failed." });
    }
  }
  if (url.pathname === "/api/mail/read" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      if (!body.id) return sendJson(res, 400, { ok: false, error: "Missing mail id." });
      const updated = setMailReadState(body.id, body.isRead !== false);
      return sendJson(res, 200, { ...buildMailPayload(), updated });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Failed to update read state." });
    }
  }
  if (url.pathname === "/api/mail/reply" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const result = replyToMail(body);
      return sendJson(res, 200, result);
    } catch (err) {
      const code = /Missing|Invalid|required|empty/i.test(err.message || "") ? 400 : 500;
      return sendJson(res, code, { ok: false, error: err.message || "Reply failed." });
    }
  }
  if (url.pathname === "/api/mail/send" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 18 * 1024 * 1024);
      const result = sendNewMail(body);
      return sendJson(res, 200, result);
    } catch (err) {
      const code = err.status || (/required|empty/i.test(err.message || "") ? 400 : 500);
      return sendJson(res, code, { ok: false, error: err.message || "Send email failed." });
    }
  }
  if (url.pathname === "/api/mail/close" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const id = String(body.id || "").trim();
      if (!id) return sendJson(res, 400, { ok: false, error: "Missing mail id." });
      const closed = readMailClosedMap();
      closed[id] = Math.floor(Date.now() / 1000);
      writeMailClosedMap(closed);
      return sendJson(res, 200, buildMailPayload());
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Close mail failed." });
    }
  }
  if (url.pathname === "/api/mail/close-before" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      let cutoffSec = Number(body.cutoffSec) || 0;
      if (!cutoffSec && body.beforeDate) {
        const s = String(body.beforeDate).trim();
        const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00+06:00` : s;
        cutoffSec = Math.floor(new Date(iso).getTime() / 1000);
      }
      if (!Number.isFinite(cutoffSec) || cutoffSec <= 0) {
        return sendJson(res, 400, { ok: false, error: "Invalid beforeDate or cutoffSec." });
      }
      const ol = readOutlookCache();
      const closed = readMailClosedMap();
      const nowSec = Math.floor(Date.now() / 1000);
      let closedCount = 0;
      for (const m of (Array.isArray(ol.items) ? ol.items : [])) {
        const id = String(m.ewsId || m.entryId || `ol-${m.ts || 0}`);
        const tsRaw = Number(m.ts) || 0;
        const tsSec = tsRaw > 1e12 ? Math.floor(tsRaw / 1000) : tsRaw;
        if (tsSec > 0 && tsSec < cutoffSec && !closed[id]) {
          closed[id] = nowSec;
          closedCount++;
        }
      }
      writeMailClosedMap(closed);
      logWork("MAIL", "write", `Bulk closed ${closedCount} emails before ${body.beforeDate || new Date(cutoffSec * 1000).toISOString().slice(0, 10)}`);
      return sendJson(res, 200, { ...buildMailPayload(), closedCount });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Bulk close mail failed." });
    }
  }

  // Follow-Up People (Overdue Tracker across ALL WP Groups + Mail)
  if (url.pathname === "/api/follow-up" && req.method === "GET") {
    const overdueHoursDefault = Number(url.searchParams.get("overdueHours")) || 24;
    const strictQuotedReply = url.searchParams.get("strictQuoted") !== "0";
    const includeCcMail = url.searchParams.get("includeCc") === "1";
    return sendJson(res, 200, computeFollowUpReport({ overdueHoursDefault, strictQuotedReply, includeCcMail }));
  }
  if (url.pathname === "/api/follow-up/sync" && req.method === "POST") {
    try {
      const body = await readJsonBody(req).catch(() => ({}));
      await ensureOfficeVpnConnected({ reason: "Follow-Up sync" });
      const outlookSync = syncOutlookInbox({ maxItems: 250, maxSent: 150 });
      const waMaps = await refreshGroupParticipantMaps();
      const report = computeFollowUpReport({
        overdueHoursDefault: Number(body.overdueHours) || 24,
        strictQuotedReply: body.strictQuoted !== false,
        includeCcMail: Boolean(body.includeCc),
      });
      logWork("FOLLOWUP", "ok", `Follow-Up synced · ${report.summary.overdueCount} overdue (${report.summary.wpOverdue} WP, ${report.summary.mailOverdue} Mail)`);
      return sendJson(res, 200, { ...report, outlookSync, waMaps });
    } catch (err) {
      logWork("FOLLOWUP", "err", `Follow-Up sync error: ${err?.message || "failed"}`);
      return sendJson(res, 500, { ok: false, error: err.message || "Follow-Up sync failed." });
    }
  }
  if (url.pathname === "/api/follow-up/people" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const entry = addFollowUpPerson(body);
      const report = computeFollowUpReport();
      return sendJson(res, 200, { ...report, entry });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Failed to add person." });
    }
  }
  if (url.pathname.startsWith("/api/follow-up/people/") && req.method === "PATCH") {
    try {
      const id = decodeURIComponent(url.pathname.slice("/api/follow-up/people/".length));
      const body = await readJsonBody(req);
      const entry = updateFollowUpPerson(id, body);
      const report = computeFollowUpReport();
      return sendJson(res, 200, { ...report, entry });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Failed to update person." });
    }
  }
  if (url.pathname.startsWith("/api/follow-up/people/") && req.method === "DELETE") {
    try {
      const id = decodeURIComponent(url.pathname.slice("/api/follow-up/people/".length));
      deleteFollowUpPerson(id);
      return sendJson(res, 200, computeFollowUpReport());
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Failed to delete person." });
    }
  }
  if (url.pathname === "/api/follow-up/dismiss" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      dismissFollowUpItem(body.itemKey);
      return sendJson(res, 200, computeFollowUpReport({
        overdueHoursDefault: Number(body.overdueHours) || 24,
        strictQuotedReply: body.strictQuoted !== false,
        includeCcMail: Boolean(body.includeCc),
      }));
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Failed to resolve item." });
    }
  }
  if (url.pathname === "/api/follow-up/dismiss-before" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      let cutoffSec = Number(body.cutoffSec) || 0;
      if (!cutoffSec && body.beforeDate) {
        const s = String(body.beforeDate).trim();
        const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00+06:00` : s;
        cutoffSec = Math.floor(new Date(iso).getTime() / 1000);
      }
      if (!Number.isFinite(cutoffSec) || cutoffSec <= 0) {
        return sendJson(res, 400, { ok: false, error: "Invalid beforeDate or cutoffSec." });
      }
      const result = dismissFollowUpBefore(cutoffSec, {
        overdueHoursDefault: Number(body.overdueHours) || 24,
        strictQuotedReply: body.strictQuoted !== false,
        includeCcMail: Boolean(body.includeCc),
      });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Bulk close follow-up failed." });
    }
  }
  if (url.pathname === "/api/follow-up/ai-check" && req.method === "POST") {
    try {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await evaluateFollowUpWithAi({
        itemKeys: Array.isArray(body.itemKeys) ? body.itemKeys : null,
        force: body.force === true,
        limit: Number(body.limit) || 40,
        autoClose: Boolean(body.autoClose),
        overdueHoursDefault: Number(body.overdueHours) || 24,
        strictQuotedReply: body.strictQuoted !== false,
        includeCcMail: Boolean(body.includeCc),
      });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "AI evaluation failed." });
    }
  }
  if (url.pathname === "/api/follow-up/dismiss-ai-done" && req.method === "POST") {
    try {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = dismissAiDoneItems({
        minConfidence: Number(body.minConfidence) || 75,
        includeFyi: body.includeFyi !== false,
        overdueHoursDefault: Number(body.overdueHours) || 24,
        strictQuotedReply: body.strictQuoted !== false,
        includeCcMail: Boolean(body.includeCc),
      });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || "Failed to close AI-done items." });
    }
  }

  // Auto-login launcher for Supporting Links (persistent Edge profile + encrypted credentials)
  if (url.pathname === "/api/open-portal" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const result = await openPortalWithAutoLogin({ key: body.key || "", url: body.url || "" });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Failed to open portal." });
    }
  }

  const ttIdMatch = url.pathname.match(/^\/api\/top-tier\/([^/]+)$/);
  if (ttIdMatch && req.method === "PUT") {
    try {
      const id = decodeURIComponent(ttIdMatch[1]);
      const body = await readJsonBody(req);
      const roster = readTopTierRoster();
      const idx = roster.findIndex((e) => String(e.id) === id);
      if (idx === -1) return sendJson(res, 404, { ok: false, error: "Executive not found." });
      if (body.name !== undefined) {
        const n = String(body.name || "").trim();
        if (!n) return sendJson(res, 400, { ok: false, error: "Name is required." });
        roster[idx].name = n;
      }
      if (body.role !== undefined) roster[idx].role = String(body.role || "").trim();
      if (body.wpNumber !== undefined) roster[idx].wpNumber = String(body.wpNumber || "").trim();
      if (body.email !== undefined) roster[idx].email = String(body.email || "").trim();
      if (body.empId !== undefined) roster[idx].empId = String(body.empId || "").trim();
      writeJsonArray(TOP_TIER_FILE, roster);
      return sendJson(res, 200, hydrateTopTier());
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (ttIdMatch && req.method === "DELETE") {
    try {
      const id = decodeURIComponent(ttIdMatch[1]);
      const roster = readTopTierRoster().filter((e) => String(e.id) !== id);
      writeJsonArray(TOP_TIER_FILE, roster);
      return sendJson(res, 200, hydrateTopTier());
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/others/wp/mark-group" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const title = String(body.title || "").trim();
      if (!title) return sendJson(res, 400, { ok: false, error: "Missing chat title." });
      const blockFile = path.join(DATA_DIR, "wa_group_blocklist.json");
      const list = readJsonArray(blockFile);
      if (!list.some((x) => String(x).trim().toLowerCase() === title.toLowerCase())) {
        list.push(title);
        writeJsonArray(blockFile, list);
      }
      if (fs.existsSync(WA_SNAPSHOT_FILE)) {
        const snap = JSON.parse(fs.readFileSync(WA_SNAPSHOT_FILE, "utf8"));
        const target = title.toLowerCase();
        if (Array.isArray(snap.streams)) {
          for (const st of snap.streams) {
            if (st.kind === "wp-1to1" && Array.isArray(st.items)) {
              st.items = st.items.filter((it) => String(it.sender || "").trim().toLowerCase() !== target);
            }
          }
          if (snap.counts) {
            const oneToOne = snap.streams.find((s) => s.kind === "wp-1to1");
            snap.counts.unreplied = oneToOne ? oneToOne.items.length : 0;
          }
          fs.writeFileSync(WA_SNAPSHOT_FILE, JSON.stringify(snap, null, 2), "utf8");
        }
      }
      return sendJson(res, 200, { ok: true, title, totalBlocked: list.length });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Mark group failed." });
    }
  }

  // Clean inline PDF page renderer (strips leading software-generated table pages & dark viewer chrome)
  if (url.pathname === "/api/ga-pdf-pages" && req.method === "GET") {
    const targetUrl = (url.searchParams.get("url") || "").trim();
    if (!/^https?:\/\/([a-z0-9-]+\.)*waltonbd\.com\//i.test(targetUrl) && !/^http:\/\/192\.168\./i.test(targetUrl)) {
      return sendJson(res, 400, { ok: false, error: "Only Walton document URLs are supported." });
    }
    const keepAll = url.searchParams.get("all") === "1";
    // Fast Node-side cache check (returns in <1ms without spawning Python)
    const cacheKey = crypto.createHash("sha256").update(`${targetUrl}|${keepAll ? 0 : 1}`).digest("hex").slice(0, 16);
    const metaPath = path.join(PDF_CACHE_DIR, cacheKey, "meta.json");
    if (fs.existsSync(metaPath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (cached && cached.version === 3) return sendJson(res, 200, cached);
      } catch {}
    }
    const args = [PDF_RENDER_SCRIPT, targetUrl];
    if (keepAll) args.push("--keep-all");
    return execFile("python", args, { timeout: 35000, maxBuffer: 5 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        let msg = stderr || err.message || "PDF render failed";
        try { const parsed = JSON.parse(stdout); if (parsed.error) msg = parsed.error; } catch {}
        return sendJson(res, 502, { ok: false, error: msg });
      }
      try {
        return sendJson(res, 200, JSON.parse(stdout));
      } catch {
        return sendJson(res, 502, { ok: false, error: "Invalid PDF render output." });
      }
    });
  }

  const pdfPageMatch = url.pathname.match(/^\/api\/pdf-page\/([a-f0-9]{16})\/(page_\d+\.png)$/);
  if (pdfPageMatch && req.method === "GET") {
    const imgPath = path.join(PDF_CACHE_DIR, pdfPageMatch[1], pdfPageMatch[2]);
    if (!imgPath.startsWith(PDF_CACHE_DIR) || !fs.existsSync(imgPath)) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" });
    return fs.createReadStream(imgPath).pipe(res);
  }

  // Oracle Credentials (never returns plaintext password)
  if (url.pathname === "/api/credentials/oracle" && req.method === "GET") {
    return sendJson(res, 200, getOracleCredentialStatus());
  }
  if (url.pathname === "/api/credentials/oracle" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      if (!body.username || !body.password) {
        return sendJson(res, 400, { ok: false, error: "Username and password are required." });
      }
      const status = saveOracleCredential(body.username, body.password);
      return sendJson(res, 200, { ok: true, ...status });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/credentials/oracle" && req.method === "DELETE") {
    clearOracleCredential();
    return sendJson(res, 200, { ok: true, ...getOracleCredentialStatus() });
  }

  // Oracle Offline Action Queue
  if (url.pathname === "/api/oracle/queue" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, queue: readOracleQueue() });
  }
  if (url.pathname === "/api/oracle/queue" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const ntfId = String(body.ntfId || body.oracleId || "").trim();
      if (!ntfId) return sendJson(res, 400, { ok: false, error: "Missing ntfId." });
      const action = String(body.action || "Approve").trim();
      const queue = readOracleQueue();
      const entry = {
        ntfId,
        oracleId: String(body.oracleId || ntfId),
        action,
        note: String(body.note || "").trim(),
        queuedAt: new Date().toISOString(),
      };
      const idx = queue.findIndex((q) => String(q.ntfId) === ntfId);
      if (idx >= 0) queue[idx] = entry;
      else queue.push(entry);
      writeOracleQueue(queue);
      return sendJson(res, 200, { ok: true, entry, queue });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  const oraQDel = url.pathname.match(/^\/api\/oracle\/queue\/([^/]+)$/);
  if (oraQDel && req.method === "DELETE") {
    const ntfId = decodeURIComponent(oraQDel[1]);
    const queue = readOracleQueue().filter((q) => String(q.ntfId) !== ntfId);
    writeOracleQueue(queue);
    return sendJson(res, 200, { ok: true, queue });
  }

  // Oracle Live Sync (executes queued actions + refreshes worklist)
  if (url.pathname === "/api/oracle/sync" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun); // default Read + Write (LIVE)
      const queue = readOracleQueue();
      logWork("ORACLE", dryRun ? "info" : "write", `Oracle sync started (${dryRun ? "DRY RUN" : "READ+WRITE"}, ${queue.length} queued)`);
      await ensureOfficeVpnConnected({ reason: "Oracle sync" });
      const result = await runOracleSync({ queue, dryRun, headless: true });
      if (!dryRun) {
        const doneIds = new Set(
          (result.results || [])
            .filter((r) => r.outcome === "approved" || r.outcome === "rejected")
            .map((r) => String(r.ntfId))
        );
        const remaining = queue.filter((q) => !doneIds.has(String(q.ntfId)));
        writeOracleQueue(remaining);
        result.remainingQueue = remaining;
      } else {
        result.remainingQueue = queue;
      }
      logWork("ORACLE", "ok", `Oracle sync complete · ${result.openCount ?? (result.items || []).length} open · ${(result.remainingQueue || []).length} queued`);
      return sendJson(res, 200, result);
    } catch (err) {
      logWork("ORACLE", "err", `Oracle sync error: ${err.message || "failed"}`);
      return sendJson(res, 500, { ok: false, error: err.message || "Oracle sync failed." });
    }
  }

  // WEBS / Move Order Credentials (HRMS password, encrypted locally)
  if (url.pathname === "/api/credentials/webs" && req.method === "GET") {
    return sendJson(res, 200, getWebsCredentialStatus());
  }
  if (url.pathname === "/api/credentials/webs" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      if (!body.username || !body.password) {
        return sendJson(res, 400, { ok: false, error: "Employee ID and HRMS Password are required." });
      }
      const status = saveWebsCredential(body.username, body.password);
      return sendJson(res, 200, { ok: true, ...status });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/credentials/webs" && req.method === "DELETE") {
    clearWebsCredential();
    return sendJson(res, 200, { ok: true, ...getWebsCredentialStatus() });
  }

  // Mail (Exchange EWS) Credentials (encrypted locally)
  if (url.pathname === "/api/credentials/mail" && req.method === "GET") {
    return sendJson(res, 200, getMailCredentialStatus());
  }
  if (url.pathname === "/api/credentials/mail" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const status = saveMailCredential({
        serverUrl: body.serverUrl,
        email: body.email,
        username: body.username,
        password: body.password,
      });
      return sendJson(res, 200, { ok: true, ...status });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/credentials/mail" && req.method === "DELETE") {
    clearMailCredential();
    return sendJson(res, 200, { ok: true, ...getMailCredentialStatus() });
  }

  // Gemini API Key Credentials (encrypted locally)
  if (url.pathname === "/api/credentials/gemini" && req.method === "GET") {
    return sendJson(res, 200, getGeminiCredentialStatus());
  }
  if (url.pathname === "/api/credentials/gemini" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      if (!body.apiKey || !String(body.apiKey).trim()) {
        return sendJson(res, 400, { ok: false, error: "Gemini API key is required." });
      }
      const status = saveGeminiCredential(body.apiKey);
      return sendJson(res, 200, { ok: true, ...status });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/credentials/gemini" && req.method === "DELETE") {
    clearGeminiCredential();
    return sendJson(res, 200, { ok: true, ...getGeminiCredentialStatus() });
  }

  // Pulse AI (Gemini ERP Chatbot)
  if (url.pathname === "/api/pulse/state" && req.method === "GET") {
    const store = readPulseStore();
    return sendJson(res, 200, {
      ok: true,
      ...store,
      models: PULSE_MODELS,
      credential: getGeminiCredentialStatus(),
    });
  }
  if (url.pathname === "/api/pulse/chats" && req.method === "POST") {
    return sendJson(res, 200, { ok: true, ...createPulseChat() });
  }
  if (url.pathname === "/api/pulse/chats" && req.method === "DELETE") {
    let id = url.searchParams.get("id") || "";
    if (!id) {
      try {
        const body = await readJsonBody(req);
        id = body?.id || "";
      } catch {}
    }
    return sendJson(res, 200, { ok: true, ...deletePulseChat(id) });
  }
  if (url.pathname === "/api/pulse/chats/clear" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { ok: true, ...clearPulseChat(body?.id) });
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/pulse/feedback" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const r = updatePulseFeedback(body?.chatId, body?.messageId, body?.feedback);
      return sendJson(res, r.ok ? 200 : 404, r);
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/pulse/settings" && req.method === "PUT") {
    try {
      const body = await readJsonBody(req);
      const settings = updatePulseSettings(body || {});
      return sendJson(res, 200, { ok: true, settings });
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/pulse/chat" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req, 20_000_000);
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, error: err.message });
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    const sendSse = (payload) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const ac = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    // Keep mobile WebView / proxies alive during Gemini calls & tool execution
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`: ping\n\n`);
    }, 5000);

    try {
      await streamPulseReply({
        chatId: body.chatId,
        prompt: body.prompt,
        attachments: body.attachments,
        modelKey: body.modelKey || body.model,
        tone: body.tone,
        erpContextEnabled: body.erpContextEnabled,
        customInstructions: body.customInstructions,
        regenerate: Boolean(body.regenerate),
        signal: ac.signal,
        onEvent: (evt) => sendSse(evt),
      });
    } catch (err) {
      sendSse({ type: "error", error: err?.message || "Gemini request failed." });
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }
    return;
  }

  // Selected WhatsApp Groups Follow-Up + Daily Gemini Summary
  if (url.pathname === "/api/wa-digest/groups" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, groups: listAvailableWaGroups(), selectedJids: getSelectedGroupJids(), today: todayDateStr() });
  }
  if (url.pathname === "/api/wa-digest/groups" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = saveSelectedGroupJids(body.jids || []);
      logWork("WA", "write", `Updated selected digest groups (${saved.length} group(s))`);
      return sendJson(res, 200, { ok: true, selectedJids: saved, groups: listAvailableWaGroups() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/wa-digest/feed" && req.method === "GET") {
    const dateStr = url.searchParams.get("date") || "";
    const jid = url.searchParams.get("jid") || "";
    const limit = Number(url.searchParams.get("limit")) || 150;
    const feed = getSelectedGroupFeed({ dateStr, jid, limit });
    return sendJson(res, 200, { ok: true, ...feed, summaries: getCachedSummaries(), today: todayDateStr() });
  }
  if (url.pathname === "/api/wa-digest/summary" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      logWork("PULSE", "info", `Generating daily Gemini summary (${body.detailMode || "precise"}, ${body.modelKey || "fast"}) for selected WA groups (${body.dateStr || todayDateStr()})...`);
      const out = await generateDailyGeminiSummary({ dateStr: body.dateStr || "", detailMode: body.detailMode || "precise", modelKey: body.modelKey || "fast", force: Boolean(body.force) });
      if (!out.ok) return sendJson(res, 400, out);
      logWork("PULSE", "ok", `Daily WA summary ready (${out.msgCount} msgs across ${out.groupCount} groups · ${out.model})`);
      return sendJson(res, 200, out);
    } catch (err) {
      logWork("PULSE", "err", `Daily WA summary failed: ${err.message}`);
      return sendJson(res, 500, { ok: false, error: err.message || "Summary failed." });
    }
  }
  if (url.pathname === "/api/wa-digest/arguments" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      logWork("PULSE", "info", `Running Argument Detector (${body.modelKey || "fast"}) on selected WA groups...`);
      const out = await detectGroupArguments({ dateStr: body.dateStr || "", modelKey: body.modelKey || "fast", force: Boolean(body.force) });
      if (!out.ok) return sendJson(res, 400, out);
      logWork("PULSE", "ok", `Argument Detector complete (${out.msgCount} msgs · ${out.model})`);
      return sendJson(res, 200, out);
    } catch (err) {
      logWork("PULSE", "err", `Argument Detector failed: ${err.message}`);
      return sendJson(res, 500, { ok: false, error: err.message || "Argument detection failed." });
    }
  }

  // Meeting Request Detector (WA groups w/ exclusion list + Mail -> Outlook & Google Calendar)
  if (url.pathname === "/api/meetings" && req.method === "GET") {
    const daysBack = Number(url.searchParams.get("days")) || 14;
    const data = detectMeetings({ daysBack });
    return sendJson(res, 200, { ok: true, ...data, excludedJids: getExcludedGroupJids(), groups: listAvailableWaGroups() });
  }
  if (url.pathname === "/api/meetings/excluded-groups" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = saveExcludedGroupJids(body.jids || []);
      logWork("SYS", "write", `Updated meeting detector excluded groups (${saved.length})`);
      return sendJson(res, 200, { ok: true, excludedJids: saved });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/meetings/dismiss" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      return sendJson(res, 200, dismissMeeting(body.id));
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/meetings/dismiss-before" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      let cutoffSec = Number(body.cutoffSec) || 0;
      if (!cutoffSec && body.beforeDate) {
        const s = String(body.beforeDate).trim();
        const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00+06:00` : s;
        cutoffSec = Math.floor(new Date(iso).getTime() / 1000);
      }
      const out = dismissMeetingsBefore(cutoffSec);
      if (!out.ok) return sendJson(res, 400, out);
      logWork("SYS", "write", `Closed ${out.closed} older meeting request(s) before ${body.beforeDate || ""}`);
      return sendJson(res, 200, out);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/meetings/add-outlook" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      logWork("MAIL", "info", `Adding meeting to Outlook Calendar: "${(body.meeting?.title || "").slice(0, 50)}"`);
      const out = await addMeetingToOutlook(body.meeting || {});
      logWork("MAIL", "write", `✓ Added meeting to Outlook Calendar`);
      return sendJson(res, 200, out);
    } catch (err) {
      logWork("MAIL", "err", `Outlook Calendar add failed: ${err.message}`);
      return sendJson(res, 500, { ok: false, error: err.message || "Outlook COM failed." });
    }
  }
  if (url.pathname === "/api/meetings/ai-extract" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const out = await aiExtractMeetingDetails(body.meeting || {});
      logWork("PULSE", "ok", `AI extracted meeting: "${(out.title || "").slice(0, 50)}"`);
      return sendJson(res, 200, out);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "AI extract failed." });
    }
  }
  if (url.pathname === "/api/meetings/ics" && req.method === "GET") {
    const id = url.searchParams.get("id") || "";
    const all = detectMeetings({ daysBack: 60 }).items;
    const found = all.find((x) => x.id === id);
    if (!found) { res.writeHead(404); return res.end("Meeting not found"); }
    const ics = buildIcsString(found);
    res.writeHead(200, {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": `attachment; filename="meeting-${Date.now()}.ics"`,
    });
    return res.end(ics);
  }

  // Google Contacts Full Access (Master CSV + Custom + Live Phonebook Resolver)
  if (url.pathname === "/api/contacts" && req.method === "GET") {
    const q = url.searchParams.get("q") || "";
    const limit = Number(url.searchParams.get("limit")) || 150;
    const offset = Number(url.searchParams.get("offset")) || 0;
    return sendJson(res, 200, { ok: true, ...listAllContacts({ q, limit, offset }) });
  }
  if (url.pathname === "/api/contacts" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const out = upsertCustomContact(body);
      logWork("SYS", "write", `Saved contact: ${out.contact.name} (${out.contact.phone})`);
      return sendJson(res, 200, out);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/contacts" && req.method === "DELETE") {
    try {
      const id = url.searchParams.get("id") || "";
      const out = deleteCustomContact(id);
      return sendJson(res, 200, out);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/contacts/import-csv" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 10_000_000);
      const out = importContactsCsv(body.csv || "");
      logWork("SYS", "write", `Imported ${out.imported} Google contact(s) into live phonebook`);
      return sendJson(res, 200, out);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (url.pathname === "/api/contacts/export-csv" && req.method === "GET") {
    const csv = exportContactsCsv();
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="walton-erp-contacts.csv"',
    });
    return res.end(csv);
  }

  // WhatsApp Prior-Discussion Search & AI Deep Check (Discount / Global Approval / Move Order)
  if (url.pathname === "/api/wa/search" && req.method === "GET") {
    const q = url.searchParams.get("q") || "";
    const limit = Math.min(30, Math.max(1, Number(url.searchParams.get("limit")) || 15));
    const resData = searchWhatsAppMessages(q, limit);
    logWork("WA", "info", `Search "${q}" → ${resData.count || 0} match(es)`);
    return sendJson(res, 200, { ok: true, ...resData });
  }
  if (url.pathname === "/api/wa/check-item" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const kind = String(body.kind || "discount").trim();
      const item = body.item || {};
      const query = String(body.query || "").trim();
      const useAi = Boolean(body.useAi);
      let result;
      if (query) {
        result = searchWhatsAppMessages(query, 15);
        logWork("WA", "info", `[${kind}] Manual search "${query}" → ${result.count || 0} match(es)`);
      } else if (useAi) {
        logWork("PULSE", "info", `AI Deep Check scanning WhatsApp for ${kind} (${item.code || item.moveOrderNo || item.sr || item.reqId || ""})`);
        result = await deepAiCheckWhatsApp(kind, item);
        logWork("PULSE", "ok", `AI Deep Check complete → ${result.count || 0} match(es)`);
      } else {
        result = matchRecordInWhatsApp(kind, item);
      }
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      logWork("WA", "err", `WhatsApp lookup error: ${err?.message || "failed"}`);
      return sendJson(res, 500, { ok: false, error: err?.message || "WhatsApp lookup failed." });
    }
  }

  // Move Orders Snapshot & Queue
  if (url.pathname === "/api/move-orders" && req.method === "GET") {
    const data = readDataFile("move_orders.json") || { updatedAt: null, source: "WEBS", items: [] };
    const items = Array.isArray(data.items)
      ? data.items.map((it) => ({ ...it, waConfirm: matchRecordInWhatsApp("move-order", it) }))
      : [];
    return sendJson(res, 200, { ...data, items, queue: readMoveOrderQueue() });
  }
  if (url.pathname === "/api/move-orders/queue" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, queue: readMoveOrderQueue() });
  }
  if (url.pathname === "/api/move-orders/queue" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const moveOrderNo = String(body.moveOrderNo || "").trim();
      if (!moveOrderNo) return sendJson(res, 400, { ok: false, error: "Missing moveOrderNo." });
      const action = String(body.action || "ACCEPT").trim();
      const queue = readMoveOrderQueue();
      const entry = {
        moveOrderNo,
        action,
        note: String(body.note || "").trim(),
        queuedAt: new Date().toISOString(),
      };
      const idx = queue.findIndex((q) => String(q.moveOrderNo) === moveOrderNo);
      if (idx >= 0) queue[idx] = entry;
      else queue.push(entry);
      writeMoveOrderQueue(queue);
      return sendJson(res, 200, { ok: true, entry, queue });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  const moQDel = url.pathname.match(/^\/api\/move-orders\/queue\/([^/]+)$/);
  if (moQDel && req.method === "DELETE") {
    const moNo = decodeURIComponent(moQDel[1]);
    const queue = readMoveOrderQueue().filter((q) => String(q.moveOrderNo) !== moNo);
    writeMoveOrderQueue(queue);
    return sendJson(res, 200, { ok: true, queue });
  }

  // Move Orders Live Sync (Playwright -> WEBS Head of Department + In-Charge)
  if (url.pathname === "/api/move-orders/sync" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun);
      const queue = readMoveOrderQueue();
      logWork("MO", dryRun ? "info" : "write", `WEBS Move Order sync started (${dryRun ? "DRY RUN" : "READ+WRITE"}, ${queue.length} queued)`);
      await ensureOfficeVpnConnected({ reason: "Move Order sync" });
      const result = await runWebsMoveOrderSync({ queue, dryRun, headless: true });
      if (!dryRun) {
        const doneNos = new Set(
          (result.results || []).filter((r) => r.outcome === "submitted").map((r) => String(r.moveOrderNo))
        );
        const remaining = queue.filter((q) => !doneNos.has(String(q.moveOrderNo)));
        writeMoveOrderQueue(remaining);
        result.remainingQueue = remaining;
      } else {
        result.remainingQueue = queue;
      }
      logWork("MO", "ok", `WEBS Move Order sync complete · ${(result.items || []).length} open · ${(result.remainingQueue || []).length} queued`);
      return sendJson(res, 200, result);
    } catch (err) {
      logWork("MO", "err", `WEBS Move Order sync error: ${err.message || "failed"}`);
      return sendJson(res, 500, { ok: false, error: err.message || "WEBS Move Order sync failed." });
    }
  }

  if (url.pathname === "/api/sync/product-quality" && req.method === "POST") {
    try {
      const skipDownload = url.searchParams.get("local") === "1";
      logWork("PQ", "info", `Syncing Product Quality snapshots (${skipDownload ? "local" : "Google Drive"})...`);
      const result = syncProductQuality({ download: !skipDownload });
      if (result.usedLocalCache) {
        logWork("PQ", "warn", `Product Quality refreshed from local cache (${result.cellphone?.models || 0} Cellphone · ${result.it?.categories || 0} IT) — ${result.warning || "offline"}`);
      } else {
        logWork("PQ", "ok", `Product Quality synced · ${result.cellphone?.models || 0} Cellphone · ${result.it?.categories || 0} IT categories`);
      }
      return sendJson(res, 200, result);
    } catch (err) {
      logWork("PQ", "err", `Product Quality sync error: ${err?.message || "failed"}`);
      return sendJson(res, 500, {
        ok: false,
        error: err && err.message ? err.message : "Failed to sync Product Quality snapshots from Google Drive.",
      });
    }
  }

  // Task-Flow read & sync
  if (url.pathname === "/api/task-flow" && req.method === "GET") {
    const cached = readDataFile("taskflow.json");
    if (cached) return sendJson(res, 200, cached);
    try {
      await syncTaskFlow();
      const fresh = readDataFile("taskflow.json");
      if (fresh) return sendJson(res, 200, fresh);
    } catch (err) {
      return sendJson(res, err.status || 502, { ok: false, error: err.message });
    }
    return sendJson(res, 503, { ok: false, error: "Task-Flow not configured yet." });
  }

  if (url.pathname === "/api/sync/task-flow" && req.method === "POST") {
    try {
      logWork("TF", "info", "Syncing Task Flow...");
      const result = await syncTaskFlow();
      logWork("TF", "ok", `Task Flow synced · ${result.count || 0} tasks`);
      return sendJson(res, 200, result);
    } catch (err) {
      logWork("TF", "err", `Task Flow sync error: ${err.message || "failed"}`);
      return sendJson(res, err.status || 502, { ok: false, error: err.message || "Failed to sync Task-Flow." });
    }
  }

  // Task-Flow CREATE: POST /api/task-flow/tasks
  if (url.pathname === "/api/task-flow/tasks" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const data = await callTaskFlowApi("POST", "", body);
      if (data.task) {
        updateTaskFlowCache((c) => { c.tasks.unshift(data.task); });
      }
      return sendJson(res, 201, data);
    } catch (err) {
      return sendJson(res, err.status || 502, { ok: false, error: err.message || "Create task failed." });
    }
  }

  // Task-Flow UPDATE NOTE: POST /api/task-flow/tasks/:code/updates
  const updMatch = url.pathname.match(/^\/api\/task-flow\/tasks\/([^/]+)\/updates$/);
  if (updMatch && req.method === "POST") {
    try {
      const code = decodeURIComponent(updMatch[1]);
      const body = await readJsonBody(req);
      const data = await callTaskFlowApi("POST", `/${encodeURIComponent(code)}/updates`, body);
      if (data.update) {
        updateTaskFlowCache((c) => {
          const t = c.tasks.find((x) => x.code === code || x.id === code);
          if (t) {
            if (!Array.isArray(t.updates)) t.updates = [];
            t.updates.unshift(data.update);
          }
        });
      }
      return sendJson(res, 201, data);
    } catch (err) {
      return sendJson(res, err.status || 502, { ok: false, error: err.message || "Post update failed." });
    }
  }

  // Task-Flow PATCH: PATCH /api/task-flow/tasks/:code
  const patchMatch = url.pathname.match(/^\/api\/task-flow\/tasks\/([^/]+)$/);
  if (patchMatch && req.method === "PATCH") {
    try {
      const code = decodeURIComponent(patchMatch[1]);
      const body = await readJsonBody(req);
      const data = await callTaskFlowApi("PATCH", `/${encodeURIComponent(code)}`, body);
      if (data.task) {
        updateTaskFlowCache((c) => {
          const idx = c.tasks.findIndex((x) => x.code === code || x.id === code || x.id === data.task.id);
          if (idx >= 0) c.tasks[idx] = data.task;
        });
      }
      return sendJson(res, 200, data);
    } catch (err) {
      return sendJson(res, err.status || 502, { ok: false, error: err.message || "Update task failed." });
    }
  }

  // Static files from public/
  let relPath = url.pathname === "/"
    ? "/index.html"
    : (url.pathname === "/phone-preview" || url.pathname === "/phone-preview/")
    ? "/phone-preview.html"
    : decodeURIComponent(url.pathname);
  const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
  if (!safePath.startsWith(PUBLIC_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not Found");
  }

  const ext = path.extname(safePath).toLowerCase();
  const headers = { "Content-Type": MIME[ext] || "application/octet-stream" };
  if (ext === ".html") headers["Cache-Control"] = "no-store";
  res.writeHead(200, headers);
  fs.createReadStream(safePath).pipe(res);
});

const BIND_HOST = process.env.PORTAL_HOST || "0.0.0.0";
server.listen(PORT, BIND_HOST, () => {
  console.log(`Unified Portal running at http://127.0.0.1:${PORT} (bound ${BIND_HOST})`);
  logWork("SYS", "ok", `PORTAL ENGINE ONLINE @ http://127.0.0.1:${PORT} (bound ${BIND_HOST} · remote auth gate armed)`);
  ensurePhonebookLoaded();
  logWork("WA", "info", "Phonebook contact index loaded · resuming Baileys WhatsApp if linked...");
  autoResumeIfLinked();
});
