const fs = require("node:fs");
const path = require("node:path");
const { decryptGeminiCredentialInMemory } = require("./credentials");

const DATA_DIR = path.join(__dirname, "data");
const WA_STORE_FILE = path.join(DATA_DIR, "wa_store.json");
const SELECTED_FILE = path.join(DATA_DIR, "wa_digest_groups.json");
const SUMMARIES_FILE = path.join(DATA_DIR, "wa_daily_summaries.json");

function safeReadJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function safeWriteJson(filePath, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function getSelectedGroupJids() {
  const data = safeReadJson(SELECTED_FILE, { jids: [] });
  return Array.isArray(data?.jids) ? data.jids.filter(Boolean) : [];
}

function saveSelectedGroupJids(jids) {
  const clean = [...new Set((Array.isArray(jids) ? jids : []).map((j) => String(j || "").trim()).filter((j) => j.endsWith("@g.us")))];
  safeWriteJson(SELECTED_FILE, { jids: clean, updatedAt: new Date().toISOString() });
  return clean;
}

function listAvailableWaGroups() {
  const store = safeReadJson(WA_STORE_FILE, { chats: {}, groupNames: {} });
  const selected = new Set(getSelectedGroupJids());
  const groups = [];
  for (const [jid, c] of Object.entries(store.chats || {})) {
    if (!jid.endsWith("@g.us")) continue;
    const msgs = Array.isArray(c.messages) ? c.messages : [];
    const lastTs = msgs.length ? Number(msgs[msgs.length - 1].ts) || Number(c.ts) || 0 : Number(c.ts) || 0;
    groups.push({
      jid,
      name: (store.groupNames && store.groupNames[jid]) || c.name || jid,
      msgCount: msgs.length,
      lastTs,
      selected: selected.has(jid),
    });
  }
  groups.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
  return groups;
}

function todayDateStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dateBoundsSec(dateStr) {
  const target = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || "")) ? dateStr : todayDateStr();
  // Local Bangladesh time (+06:00)
  const startMs = new Date(`${target}T00:00:00+06:00`).getTime();
  return {
    dateStr: target,
    startSec: Math.floor(startMs / 1000),
    endSec: Math.floor(startMs / 1000) + 86400,
  };
}

function getSelectedGroupFeed({ dateStr = "", jid = "", limit = 150 } = {}) {
  const store = safeReadJson(WA_STORE_FILE, { chats: {}, groupNames: {} });
  const selected = getSelectedGroupJids();
  const targetJids = jid ? [jid] : selected;
  const bounds = dateStr ? dateBoundsSec(dateStr) : null;
  const items = [];
  for (const gJid of targetJids) {
    const c = (store.chats || {})[gJid];
    if (!c) continue;
    const gName = (store.groupNames && store.groupNames[gJid]) || c.name || gJid;
    for (const h of Array.isArray(c.messages) ? c.messages : []) {
      const ts = Number(h.ts) || 0;
      if (bounds && (ts < bounds.startSec || ts >= bounds.endSec)) continue;
      items.push({
        id: h.id || `${gJid}-${ts}`,
        groupJid: gJid,
        groupName: gName,
        sender: h.fromMe ? "You" : (h.sender || "Group member"),
        text: String(h.text || "").trim(),
        ts,
        time: ts ? new Date(ts * 1000).toLocaleString("en-US", { hour12: true, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "",
        fromMe: Boolean(h.fromMe),
      });
    }
  }
  items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return {
    selectedCount: selected.length,
    totalMatched: items.length,
    items: items.slice(0, Math.min(500, Math.max(10, Number(limit) || 150))),
  };
}

function getCachedSummaries() {
  return safeReadJson(SUMMARIES_FILE, {});
}

const DIGEST_MODELS = {
  fast: "gemini-3.5-flash-lite",
  balanced: "gemini-helium",
  reasoning: "gemini-4-hydrogen",
};

function resolveDigestModelId(modelKey) {
  return DIGEST_MODELS[String(modelKey || "fast").toLowerCase()] || "gemini-3.5-flash-lite";
}

async function callGeminiWithFallback(ai, modelKey, prompt) {
  const primary = resolveDigestModelId(modelKey);
  const timeoutMs = primary === "gemini-3.5-flash-lite" ? 25000 : 10000;
  const withTimeout = (p, ms) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout_${ms}`)), ms);
    p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
  });
  try {
    const resp = await withTimeout(ai.interactions.create({ model: primary, input: prompt, store: false }), timeoutMs);
    return { text: String(resp?.output_text || "").trim(), modelUsed: primary };
  } catch (err) {
    if (primary !== "gemini-3.5-flash-lite") {
      const resp = await ai.interactions.create({ model: "gemini-3.5-flash-lite", input: prompt, store: false });
      return { text: String(resp?.output_text || "").trim(), modelUsed: "gemini-3.5-flash-lite (auto-fallback)" };
    }
    throw err;
  }
}

async function generateDailyGeminiSummary({ dateStr = "", detailMode = "precise", modelKey = "fast", force = false } = {}) {
  const { dateStr: targetDate, startSec, endSec } = dateBoundsSec(dateStr);
  const mode = String(detailMode || "precise").toLowerCase() === "detailed" ? "detailed" : "precise";
  const modelId = resolveDigestModelId(modelKey);
  const selected = getSelectedGroupJids();
  if (!selected.length) {
    return { ok: false, error: "No WhatsApp groups selected yet. Check at least one group above." };
  }
  const cacheKey = `${targetDate}::${mode}::${modelId}::${selected.slice().sort().join(",")}`;
  const cache = getCachedSummaries();
  if (!force && cache[cacheKey]) {
    return { ok: true, cached: true, ...cache[cacheKey] };
  }

  const store = safeReadJson(WA_STORE_FILE, { chats: {}, groupNames: {} });
  const sections = [];
  let totalMsgs = 0;
  for (const gJid of selected) {
    const c = (store.chats || {})[gJid];
    if (!c) continue;
    const gName = (store.groupNames && store.groupNames[gJid]) || c.name || gJid;
    const dayMsgs = (Array.isArray(c.messages) ? c.messages : [])
      .filter((h) => {
        const ts = Number(h.ts) || 0;
        return ts >= startSec && ts < endSec && String(h.text || "").trim();
      })
      .slice(-80);
    if (!dayMsgs.length) continue;
    totalMsgs += dayMsgs.length;
    const lines = dayMsgs.map((h) => {
      const t = new Date((Number(h.ts) || 0) * 1000).toLocaleTimeString("en-US", { hour12: true, hour: "2-digit", minute: "2-digit" });
      const who = h.fromMe ? "You" : (String(h.sender || "").replace(/\s*\(\+\d{10,}\)\s*$/g, "") || "Member");
      return `[${t}] ${who}: ${String(h.text || "").replace(/\s+/g, " ").slice(0, 260)}`;
    });
    sections.push(`### Group: ${gName} (${dayMsgs.length} msgs)\n${lines.join("\n")}`);
  }

  if (!totalMsgs) {
    // Fall back to latest 40 msgs across selected groups if selected date has none
    const fallbackNote = `No messages found on ${targetDate} in the ${selected.length} selected group(s). Showing latest available summary instead.`;
    for (const gJid of selected) {
      const c = (store.chats || {})[gJid];
      if (!c) continue;
      const gName = (store.groupNames && store.groupNames[gJid]) || c.name || gJid;
      const recent = (Array.isArray(c.messages) ? c.messages : []).filter((h) => String(h.text || "").trim()).slice(-20);
      if (!recent.length) continue;
      totalMsgs += recent.length;
      const lines = recent.map((h) => {
        const t = new Date((Number(h.ts) || 0) * 1000).toLocaleString("en-US", { hour12: true, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
        const who = h.fromMe ? "You" : (String(h.sender || "").replace(/\s*\(\+\d{10,}\)\s*$/g, "") || "Member");
        return `[${t}] ${who}: ${String(h.text || "").replace(/\s+/g, " ").slice(0, 240)}`;
      });
      sections.push(`### Group: ${gName} (latest ${recent.length} msgs)\n${lines.join("\n")}`);
    }
    if (!totalMsgs) {
      return { ok: false, error: `No messages found in the ${selected.length} selected group(s).` };
    }
    sections.unshift(`NOTE: ${fallbackNote}`);
  }

  const { apiKey } = decryptGeminiCredentialInMemory();
  if (!apiKey) {
    return { ok: false, error: "Gemini API key is not configured in Settings." };
  }
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey });

  const modeInstruction = mode === "detailed"
    ? `Give a **DETAILED** report: include full context, key quotes/numbers/SR codes/deadlines, who raised each issue, who needs to reply, and thorough per-group breakdowns.`
    : `Give a **PRECISE** executive brief: ultra-short, punchy bullet points only (max 1 line per bullet, no fluff).`;

  const prompt = [
    `You are an executive assistant for Walton ERP operations. Summarize these WhatsApp group discussions for ${targetDate} (English, keeping Bangla names/quotes intact where helpful).`,
    modeInstruction,
    `Return clean Markdown with these exact sections:`,
    `1. **Executive Overview**`,
    `2. **Action Items & Owners**`,
    `3. **Urgent / Escalations** (or "None")`,
    `4. **Per-Group Highlights**`,
    ``,
    sections.join("\n\n").slice(0, 28000),
  ].join("\n");

  const { text, modelUsed } = await callGeminiWithFallback(ai, modelKey, prompt);

  const entry = {
    dateStr: targetDate,
    detailMode: mode,
    groupCount: selected.length,
    msgCount: totalMsgs,
    model: modelUsed,
    summary: text || "No summary returned.",
    generatedAt: new Date().toISOString(),
  };
  cache[cacheKey] = entry;
  safeWriteJson(SUMMARIES_FILE, cache);
  return { ok: true, cached: false, ...entry };
}

async function detectGroupArguments({ dateStr = "", modelKey = "fast", force = false } = {}) {
  const { dateStr: targetDate, startSec, endSec } = dateBoundsSec(dateStr);
  const selected = getSelectedGroupJids();
  if (!selected.length) {
    return { ok: false, error: "No WhatsApp groups selected yet. Check at least one group above." };
  }
  const modelId = resolveDigestModelId(modelKey);
  const cacheKey = `ARG::${targetDate}::${modelId}::${selected.slice().sort().join(",")}`;
  const cache = getCachedSummaries();
  if (!force && cache[cacheKey]) return { ok: true, cached: true, ...cache[cacheKey] };

  const store = safeReadJson(WA_STORE_FILE, { chats: {}, groupNames: {} });
  const sections = [];
  let totalMsgs = 0;
  for (const gJid of selected) {
    const c = (store.chats || {})[gJid];
    if (!c) continue;
    const gName = (store.groupNames && store.groupNames[gJid]) || c.name || gJid;
    let msgs = (Array.isArray(c.messages) ? c.messages : [])
      .filter((h) => {
        const ts = Number(h.ts) || 0;
        return ts >= startSec && ts < endSec && String(h.text || "").trim();
      })
      .slice(-80);
    if (!msgs.length) {
      msgs = (Array.isArray(c.messages) ? c.messages : []).filter((h) => String(h.text || "").trim()).slice(-30);
    }
    if (!msgs.length) continue;
    totalMsgs += msgs.length;
    const lines = msgs.map((h) => {
      const t = new Date((Number(h.ts) || 0) * 1000).toLocaleString("en-US", { hour12: true, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      const who = h.fromMe ? "You" : (String(h.sender || "").replace(/\s*\(\+\d{10,}\)\s*$/g, "") || "Member");
      return `[${t}] ${who}: ${String(h.text || "").replace(/\s+/g, " ").slice(0, 260)}`;
    });
    sections.push(`### Group: ${gName} (${msgs.length} msgs)\n${lines.join("\n")}`);
  }
  if (!totalMsgs) return { ok: false, error: "No messages found in selected groups." };

  const { apiKey } = decryptGeminiCredentialInMemory();
  if (!apiKey) return { ok: false, error: "Gemini API key not configured in Settings." };
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey });
  const prompt = [
    `You are a conflict & argument detector for Walton ERP WhatsApp groups. Analyze the messages below for ANY arguments, heated debates, blame-shifting, rude/sarcastic tone, unresolved complaints, or disagreements.`,
    `Return clean Markdown:`,
    `- Start with an overall verdict: **No arguments detected** OR **Arguments/Tensions detected (count)**.`,
    `- For each incident found, list: **Group**, **Severity (Low / Medium / High)**, **People involved**, **Key quote(s)** (preserve Bangla if used), **What the dispute is about**, and **Recommended action**.`,
    `- Ignore normal polite reminders or routine reports.`,
    ``,
    sections.join("\n\n").slice(0, 28000),
  ].join("\n");

  const { text, modelUsed } = await callGeminiWithFallback(ai, modelKey, prompt);
  const entry = {
    dateStr: targetDate,
    detailMode: "arguments",
    groupCount: selected.length,
    msgCount: totalMsgs,
    model: modelUsed,
    summary: text || "No result returned.",
    generatedAt: new Date().toISOString(),
  };
  cache[cacheKey] = entry;
  safeWriteJson(SUMMARIES_FILE, cache);
  return { ok: true, cached: false, ...entry };
}

module.exports = {
  getSelectedGroupJids,
  saveSelectedGroupJids,
  listAvailableWaGroups,
  getSelectedGroupFeed,
  getCachedSummaries,
  generateDailyGeminiSummary,
  detectGroupArguments,
  todayDateStr,
};
