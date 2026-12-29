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
} = require("./credentials");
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
  loadEarlierHistory,
  resolveAndGetMediaFile,
  autoResumeIfLinked,
} = require("./whatsapp_baileys");
const { syncOutlookInbox, getEmailsForAddress, readOutlookCache } = require("./outlook_worker");
const { ensurePhonebookLoaded } = require("./phonebook");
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2_000_000) {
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

  if (url.pathname === "/api/health") {
    loadDotEnv();
    return sendJson(res, 200, {
      ok: true,
      time: new Date().toISOString(),
      taskFlowConfigured: Boolean((process.env.TASKFLOW_API_URL || "").trim() && (process.env.TASKFLOW_API_TOKEN || "").trim()),
    });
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
    return sendJson(res, 200, { ...data, queue: readGaQueue() });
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
      const dryRun = body.dryRun !== false;
      const queue = readGaQueue();
      const result = await runGlobalApprovalSync({ queue, dryRun, headless: true });
      if (!dryRun) {
        const doneCodes = new Set(
          (result.results || [])
            .filter((r) => r.outcome === "submitted" || r.outcome === "not_found")
            .map((r) => String(r.code))
        );
        const remaining = queue.filter((q) => !doneCodes.has(String(q.code)));
        writeGaQueue(remaining);
        result.remainingQueue = remaining;
      } else {
        result.remainingQueue = queue;
      }
      return sendJson(res, 200, result);
    } catch (err) {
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
    return sendJson(res, 200, { ok: true, ...snap, queue: readJsonArray(DISC_QUEUE_FILE) });
  }
  if (url.pathname === "/api/discounts/queue" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, queue: readJsonArray(DISC_QUEUE_FILE) });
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
      const dryRun = body.dryRun !== false;
      const queue = readJsonArray(DISC_QUEUE_FILE);
      const result = await runDiscountSync({ queue, dryRun, headless: true });
      if (!dryRun) {
        const doneSrs = new Set((result.results || []).filter((r) => r.outcome === "submitted").map((r) => String(r.sr)));
        const remaining = queue.filter((q) => !doneSrs.has(String(q.sr)));
        writeJsonArray(DISC_QUEUE_FILE, remaining);
        result.remainingQueue = remaining;
      } else {
        result.remainingQueue = queue;
      }
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Discount sync failed." });
    }
  }
  // HRMS Approval — Compiled pending Home notifications across all categories
  if (url.pathname === "/api/hrms-approvals" && req.method === "GET") {
    let snap = { updatedAt: null, totalCount: 0, types: [], items: [] };
    if (fs.existsSync(HRMS_SNAPSHOT_FILE)) {
      try { snap = JSON.parse(fs.readFileSync(HRMS_SNAPSHOT_FILE, "utf8")); } catch {}
    }
    return sendJson(res, 200, { ok: true, ...snap, queue: readJsonArray(HRMS_QUEUE_FILE) });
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
      const dryRun = body.dryRun !== false;
      const queue = readJsonArray(HRMS_QUEUE_FILE);
      const result = await runHrmsSync({ queue, dryRun });
      if (!dryRun) {
        const doneRefs = new Set((result.results || []).filter((r) => r.outcome === "submitted").map((r) => String(r.refNo)));
        const remaining = queue.filter((q) => !doneRefs.has(String(q.refNo)));
        writeJsonArray(HRMS_QUEUE_FILE, remaining);
        result.remainingQueue = remaining;
      } else {
        result.remainingQueue = queue;
      }
      return sendJson(res, 200, result);
    } catch (err) {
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
      res.writeHead(200, {
        "Content-Type": found.mime || "image/jpeg",
        "Cache-Control": "private, max-age=86400",
      });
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
      const dryRun = body.dryRun !== false; // default safe Dry Run = true
      const queue = readOracleQueue();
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
      return sendJson(res, 200, result);
    } catch (err) {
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

  // Move Orders Snapshot & Queue
  if (url.pathname === "/api/move-orders" && req.method === "GET") {
    const data = readDataFile("move_orders.json") || { updatedAt: null, source: "WEBS", items: [] };
    return sendJson(res, 200, { ...data, queue: readMoveOrderQueue() });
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
      const dryRun = body.dryRun !== false;
      const queue = readMoveOrderQueue();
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
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "WEBS Move Order sync failed." });
    }
  }

  if (url.pathname === "/api/sync/product-quality" && req.method === "POST") {
    try {
      const skipDownload = url.searchParams.get("local") === "1";
      const result = syncProductQuality({ download: !skipDownload });
      return sendJson(res, 200, result);
    } catch (err) {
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
      const result = await syncTaskFlow();
      return sendJson(res, 200, result);
    } catch (err) {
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
  let relPath = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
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

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Unified Portal running at http://127.0.0.1:${PORT}`);
  ensurePhonebookLoaded();
  autoResumeIfLinked();
});
