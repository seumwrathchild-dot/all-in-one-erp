const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const DATA_DIR = path.join(__dirname, "data");
const OUTLOOK_CACHE = path.join(DATA_DIR, "outlook_cache.json");
const PS_SCRIPT = path.join(__dirname, "outlook_sync.ps1");

function formatTime(tsSec) {
  if (!tsSec) return "";
  const ms = tsSec > 1e12 ? tsSec : tsSec * 1000;
  const dt = new Date(ms);
  const now = new Date();
  if (dt.toDateString() === now.toDateString()) {
    return dt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return dt.toLocaleDateString([], { month: "numeric", day: "numeric", year: "numeric" });
}

function hoursAgoFromTs(tsSec) {
  if (!tsSec) return 0;
  const ms = tsSec > 1e12 ? tsSec : tsSec * 1000;
  return Math.max(0, Math.round((Date.now() - ms) / 3600000));
}

function readOutlookCache() {
  if (!fs.existsSync(OUTLOOK_CACHE)) {
    return { ok: false, account: "", syncedAt: null, totalScanned: 0, items: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(OUTLOOK_CACHE, "utf8"));
    return {
      ok: !!parsed.ok,
      account: parsed.account || "",
      syncedAt: parsed.syncedAt || null,
      totalScanned: parsed.totalScanned || (Array.isArray(parsed.items) ? parsed.items.length : 0),
      items: Array.isArray(parsed.items) ? parsed.items : [],
    };
  } catch {
    return { ok: false, account: "", syncedAt: null, totalScanned: 0, items: [] };
  }
}

function syncOutlookInbox({ maxItems = 250 } = {}) {
  try {
    const raw = execFileSync(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", PS_SCRIPT, "-MaxItems", String(maxItems)],
      { encoding: "utf8", timeout: 45000, maxBuffer: 15 * 1024 * 1024 }
    );
    const parsed = JSON.parse(String(raw || "{}").trim());
    if (!parsed || !parsed.ok) {
      return { ok: false, error: parsed?.error || "Outlook Classic is not running or returned an error." };
    }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(OUTLOOK_CACHE, JSON.stringify(parsed, null, 2), "utf8");
    return {
      ok: true,
      account: parsed.account || "",
      syncedAt: parsed.syncedAt,
      totalScanned: parsed.totalScanned || 0,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || "Failed to query Outlook Classic COM.",
    };
  }
}

function getEmailsForAddress(emailRaw) {
  const target = String(emailRaw || "").trim().toLowerCase();
  if (!target) return [];
  const cache = readOutlookCache();
  if (!Array.isArray(cache.items) || !cache.items.length) return [];

  return cache.items
    .filter((m) => String(m.senderEmail || "").trim().toLowerCase() === target)
    .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
    .slice(0, 20)
    .map((m, idx) => ({
      id: m.entryId ? `ol-${m.entryId.slice(-16)}` : `ol-${idx}-${m.ts || 0}`,
      subject: m.subject || "(no subject)",
      snippet: m.snippet || m.subject || "",
      time: formatTime(Number(m.ts) || 0),
      hoursAgo: hoursAgoFromTs(Number(m.ts) || 0),
      done: !m.unread,
      unread: !!m.unread,
      replies: [],
    }));
}

module.exports = {
  syncOutlookInbox,
  readOutlookCache,
  getEmailsForAddress,
};
