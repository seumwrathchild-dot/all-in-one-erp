const fs = require("node:fs");
const path = require("node:path");
const { ensurePhonebookLoaded, formatContactDisplay } = require("./phonebook");
const { decryptGeminiCredentialInMemory } = require("./credentials");

const DATA_DIR = path.join(__dirname, "data");
const WA_STORE_FILE = path.join(DATA_DIR, "wa_store.json");

const SELF_LID = "29777478045864";
const GENERIC_WORDS = new Set([
  "individual", "customer", "walton", "service", "csm", "central", "branch",
  "plaza", "point", "discount", "approval", "approved", "pending", "regular",
  "urgent", "management", "department", "head", "manager", "officer", "sir",
  "bhai", "regarding", "request", "from", "with", "that", "this", "have",
  "will", "been", "need", "please", "plz", "for", "the", "and", "your",
  "move", "order", "transfer", "store", "location", "headquarter", "hq",
  "wdc", "wdt", "wsm", "wbd", "except", "special", "cases", "all",
  "recommendation", "hom", "hod", "md", "mohammad", "md.", "abdul",
]);

const DISCOUNT_INTENT_RE = /discount|ডিসকাউন্ট|ছাড়|ছাড়|bill|বিল|special|approve|অনুমোদন|recommend|সুপারিশ|waiver|concession|offer|off|%|tk\b|টাকা|৳|bdt|repair|warranty|free|charge|চাপ|sr\b/i;
const GA_INTENT_RE = /global|approval|approve|forward|fwd|অনুমোদন|সুপারিশ|memo|quotation|bill|payment|requisition|budget|note|file|doc/i;
const MO_INTENT_RE = /move\s*order|\bmo\b|transfer|requisition|parts|spare|stock|accept|hold|dispatch|store|delivery|receive|challan|চallan/i;

let cachedIndex = null;
let cachedMtimeMs = 0;

function formatDhakaDate(tsSec) {
  const raw = Number(tsSec) || 0;
  if (!raw) return "";
  const ms = raw > 1e12 ? raw : raw * 1000;
  try {
    return new Date(ms).toLocaleString("en-US", {
      timeZone: "Asia/Dhaka",
      month: "numeric",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  }
}

function cleanMessageText(raw, contactNames) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(new RegExp(`@${SELF_LID}\\b`, "g"), "@Seum CPSM");
  s = s.replace(/@(\d{10,16})\b/g, (m, digits) => {
    const lidKey = `${digits}@lid`;
    const pnKey = `${digits}@s.whatsapp.net`;
    const mapped = contactNames?.[lidKey] || contactNames?.[pnKey] || "";
    if (mapped) return `@${mapped}`;
    return m;
  });
  return s;
}

function resolvePersonDisplay(jid, fallbackName, contactNames, fromMe, lidToPhone = {}) {
  if (fromMe) return "You (Seum)";
  let rawJid = String(jid || "").trim();
  if (rawJid.endsWith("@lid")) {
    const digits = rawJid.split("@")[0].split(":")[0].replace(/\D/g, "");
    const mapped = lidToPhone?.[digits];
    if (mapped) rawJid = `${mapped}@s.whatsapp.net`;
  }
  const saved = String(contactNames?.[rawJid] || contactNames?.[String(jid || "").trim()] || fallbackName || "").trim();
  if (!rawJid) return saved || "Unknown";
  try {
    const disp = formatContactDisplay(rawJid, saved);
    if (disp && disp !== rawJid) return disp;
  } catch {}
  return saved || rawJid.replace(/@.*/, "");
}

function getIndexedWaMessages() {
  if (!fs.existsSync(WA_STORE_FILE)) {
    return { messages: [], chatsByJid: new Map(), updatedAt: null };
  }
  let stat;
  try {
    stat = fs.statSync(WA_STORE_FILE);
  } catch {
    return { messages: [], chatsByJid: new Map(), updatedAt: null };
  }
  if (cachedIndex && cachedMtimeMs === stat.mtimeMs) {
    return cachedIndex;
  }

  try { ensurePhonebookLoaded(); } catch {}
  let store;
  try {
    store = JSON.parse(fs.readFileSync(WA_STORE_FILE, "utf8"));
  } catch {
    return { messages: [], chatsByJid: new Map(), updatedAt: null };
  }

  const groupNames = store.groupNames || {};
  const contactNames = store.contactNames || {};
  const lidToPhone = store.lidToPhone || {};
  const chatsByJid = new Map();
  const messages = [];
  const seenIds = new Set();

  for (const [jid, chat] of Object.entries(store.chats || {})) {
    const isGroup = Boolean(chat.isGroup || jid.endsWith("@g.us"));
    const chatName = isGroup
      ? String(groupNames[jid] || chat.senderName || jid).trim()
      : resolvePersonDisplay(jid, contactNames[jid] || chat.senderName || "", contactNames, false, lidToPhone);

    const rawMsgs = Array.isArray(chat.messages) ? chat.messages : [];
    const sorted = [...rawMsgs].sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
    const normMsgs = sorted.map((m, idx) => {
      const fromMe = Boolean(m.fromMe);
      const participant = m.senderJid || m.participant || (isGroup ? "" : jid);
      const rawSender = m.sender || m.senderName || (isGroup ? "" : chat.senderName) || "";
      const person = resolvePersonDisplay(participant, rawSender, contactNames, fromMe, lidToPhone);
      const text = cleanMessageText(m.text, contactNames);
      const ts = Number(m.ts) || 0;
      const entry = {
        id: String(m.id || `${jid}-${idx}-${ts}`),
        jid,
        isGroup,
        chatName,
        person,
        fromMe,
        ts,
        date: formatDhakaDate(ts),
        text,
        textLower: text.toLowerCase(),
        searchLower: `${chatName} ${person} ${text}`.toLowerCase(),
        mediaUrl: m.mediaUrl || "",
        thumbUrl: m.thumbUrl || "",
        msgIndex: idx,
      };
      seenIds.add(`${jid}|${entry.id}`);
      return entry;
    });

    chatsByJid.set(jid, normMsgs);
    for (const entry of normMsgs) {
      if (entry.text || entry.mediaUrl || entry.thumbUrl) messages.push(entry);
    }
  }

  // Include mentions not already in chat.messages
  for (const mt of (Array.isArray(store.mentions) ? store.mentions : [])) {
    const jid = String(mt.groupJid || "").trim();
    const id = String(mt.id || "").trim();
    if (!jid || seenIds.has(`${jid}|${id}`)) continue;
    const chatName = String(groupNames[jid] || jid).trim();
    const person = resolvePersonDisplay(mt.senderJid || mt.participant || "", mt.sender || mt.senderName || "", contactNames, false, lidToPhone);
    const text = cleanMessageText(mt.text, contactNames);
    const ts = Number(mt.ts) || 0;
    const entry = {
      id: id || `${jid}-mt-${ts}`,
      jid,
      isGroup: true,
      chatName,
      person,
      fromMe: false,
      ts,
      date: formatDhakaDate(ts),
      text,
      textLower: text.toLowerCase(),
      searchLower: `${chatName} ${person} ${text}`.toLowerCase(),
      mediaUrl: mt.mediaUrl || "",
      thumbUrl: mt.thumbUrl || "",
      msgIndex: -1,
    };
    seenIds.add(`${jid}|${entry.id}`);
    messages.push(entry);
  }

  messages.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  cachedIndex = { messages, chatsByJid, updatedAt: store.updatedAt || null };
  cachedMtimeMs = stat.mtimeMs;
  return cachedIndex;
}

function buildContextMessages(chatsByJid, entry) {
  const list = chatsByJid.get(entry.jid);
  if (!list || entry.msgIndex < 0) return [];
  const start = Math.max(0, entry.msgIndex - 2);
  const end = Math.min(list.length, entry.msgIndex + 3);
  return list.slice(start, end).map((m) => ({
    id: m.id,
    person: m.person,
    date: m.date,
    text: m.text,
    isHit: m.id === entry.id,
    mediaUrl: m.mediaUrl,
    thumbUrl: m.thumbUrl,
  }));
}

function toPublicMatch(chatsByJid, entry, matchType, matchedOn) {
  return {
    id: entry.id,
    matchType,
    matchedOn,
    chatName: entry.chatName,
    isGroup: entry.isGroup,
    person: entry.person,
    date: entry.date,
    ts: entry.ts,
    message: entry.text || (entry.mediaUrl || entry.thumbUrl ? "[Photo]" : ""),
    mediaUrl: entry.mediaUrl || "",
    thumbUrl: entry.thumbUrl || "",
    contextMessages: buildContextMessages(chatsByJid, entry),
  };
}

function extractNameTokens(raw) {
  const cleaned = String(raw || "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^A-Za-z\u0980-\u09FF\s]/g, " ");
  const out = [];
  for (const part of cleaned.split(/\s+/)) {
    const t = part.trim().toLowerCase();
    if (t.length >= 4 && !GENERIC_WORDS.has(t) && !out.includes(t)) {
      out.push(t);
    }
  }
  return out;
}

function extractEmpIds(raw) {
  const out = [];
  for (const m of String(raw || "").matchAll(/\b(\d{4,6})\b/g)) {
    const n = Number(m[1]);
    // Skip calendar years like 2024, 2025, 2026, 2027
    if (n >= 2015 && n <= 2035) continue;
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function wordRe(val) {
  const esc = String(val).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`, "i");
}

function matchRecordInWhatsApp(kind, item = {}, opts = {}) {
  const { messages, chatsByJid } = getIndexedWaMessages();
  const oneToOneOnly = opts.oneToOneOnly !== undefined ? Boolean(opts.oneToOneOnly) : (kind === "discount");
  if (!messages.length) return { status: "none", count: 0, oneToOneOnly, topMatch: null, matches: [] };

  const exactCodes = [];
  const exactLabels = new Map();
  const addExact = (code, label) => {
    const v = String(code || "").trim();
    if (!v) return;
    if (exactLabels.has(v.toLowerCase())) return;
    exactLabels.set(v.toLowerCase(), label);
    exactCodes.push({ val: v, re: wordRe(v), label });
  };

  let personTokens = [];
  let empIds = [];
  let keywordTokens = [];
  let intentRe = null;
  let productWord = "";

  if (kind === "discount") {
    intentRe = DISCOUNT_INTENT_RE;
    // Real SR numbers (7+ digits or explicit SR-xxxx)
    const srSources = [item.sr, item.serviceNo, item.detailReason].filter(Boolean).join(" ");
    for (const m of srSources.matchAll(/\bSR[-:\s]*(\d{5,})\b/gi)) {
      addExact(m[1], `SR ${m[1]}`);
    }
    for (const m of srSources.matchAll(/\b(\d{7,})\b/g)) {
      addExact(m[1], `SR ${m[1]}`);
    }
    const reqId = String(item.reqId || "").trim();
    if (/^\d{5,}$/.test(reqId)) addExact(reqId, `Req ID ${reqId}`);

    const phoneDigits = String(item.phone || "").replace(/\D/g, "");
    if (phoneDigits.length >= 10) {
      const tail = phoneDigits.slice(-10);
      addExact(tail, `Phone ${tail}`);
    }

    const bc = String(item.barcode || "").trim();
    if (bc.length >= 8 && !/^(EXCEPT_CSM|ALL_CSM|SPECIAL_CASES|INDIVIDUAL_CUSTOMER)$/i.test(bc)) {
      addExact(bc, `Barcode ${bc}`);
    }

    // Person / Referer / Branch tokens for related context match
    const refRaw = `${item.referenceId || ""} ${item.specialReferer || ""} ${item.creator || ""} ${item.csm || ""} ${item.customer || ""}`;
    empIds = extractEmpIds(refRaw);
    personTokens = extractNameTokens(refRaw).filter((t) => t.length >= 5).slice(0, 8);
    // Product keyword (only used combined with person/empId, never alone!)
    const prodRaw = String(item.product || item.sr || "").trim();
    if (prodRaw && !/^(INDIVIDUAL_CUSTOMER|EXCEPT_CSM|ALL_CSM|SPECIAL_CASES)$/i.test(prodRaw)) {
      productWord = prodRaw.toLowerCase().split(/\s+/).find((w) => w.length >= 3 && !GENERIC_WORDS.has(w)) || "";
    }
  } else if (kind === "global-approval") {
    intentRe = GA_INTENT_RE;
    const code = String(item.code || "").trim();
    if (/^\d{4,}$/.test(code)) addExact(code, `GA Code ${code}`);
    const pRaw = `${item.insertedByName || ""} ${item.insertedById || ""}`;
    empIds = extractEmpIds(pRaw);
    personTokens = extractNameTokens(pRaw).filter((t) => t.length >= 5).slice(0, 5);
    keywordTokens = extractNameTokens(item.subject || "").filter((t) => t.length >= 5).slice(0, 8);
  } else if (kind === "move-order") {
    intentRe = MO_INTENT_RE;
    const moNo = String(item.moveOrderNo || "").trim();
    if (/^\d{5,}$/.test(moNo)) addExact(moNo, `MO ${moNo}`);
    for (const ln of (Array.isArray(item.lines) ? item.lines : [])) {
      const code = String(ln.item || "").trim();
      // Only treat real item codes (with 3+ digits) as exact matches — skip category words like "Computer"/"Common"
      if (code.length >= 6 && /\d{3,}/.test(code)) addExact(code, `Item ${code}`);
    }
    const pRaw = `${item.createdBy || ""} ${item.createdById || ""} ${item.storeLocation || ""}`;
    empIds = extractEmpIds(pRaw);
    personTokens = extractNameTokens(pRaw).filter((t) => t.length >= 5).slice(0, 6);
    keywordTokens = extractNameTokens(
      `${item.product || ""} ${(Array.isArray(item.lines) ? item.lines.map((l) => l.desc || "").join(" ") : "")}`
    ).filter((t) => t.length >= 5).slice(0, 6);
  }

  const exactHits = [];
  const relatedHits = [];
  const seen = new Set();

  for (const m of messages) {
    if (oneToOneOnly && m.isGroup) continue;
    const key = `${m.jid}|${m.id}`;
    if (seen.has(key)) continue;

    // 1. Exact identifier match
    let matchedExact = null;
    for (const ex of exactCodes) {
      if (ex.re.test(m.text)) {
        matchedExact = ex.label;
        break;
      }
    }
    if (matchedExact) {
      seen.add(key);
      exactHits.push(toPublicMatch(chatsByJid, m, "exact", matchedExact));
      continue;
    }

    // 2. Related context match (capped so we stay fast)
    if (relatedHits.length >= 10) continue;
    const hasEmp = empIds.find((id) => wordRe(id).test(m.searchLower));
    const hasPerson = personTokens.find((tok) => m.searchLower.includes(tok));
    const hasIntent = intentRe ? intentRe.test(m.text) : false;
    const hasProd = productWord ? m.textLower.includes(productWord) : false;
    const matchedKws = keywordTokens.filter((kw) => m.textLower.includes(kw));

    const isDiscountStrict = kind === "discount";
    if ((hasEmp || hasPerson) && (isDiscountStrict ? hasIntent : (hasIntent || hasProd || matchedKws.length >= 1))) {
      seen.add(key);
      const who = hasEmp ? `ID ${hasEmp}` : hasPerson;
      const why = hasProd ? `${who} + ${productWord}` : (matchedKws[0] ? `${who} + ${matchedKws[0]}` : who);
      relatedHits.push(toPublicMatch(chatsByJid, m, "related", why));
    } else if (kind !== "discount" && matchedKws.length >= 2) {
      seen.add(key);
      relatedHits.push(toPublicMatch(chatsByJid, m, "related", matchedKws.slice(0, 2).join(" + ")));
    }
  }

  const combined = [...exactHits, ...relatedHits].slice(0, 8);
  const status = exactHits.length ? "confirmed" : (relatedHits.length ? "related" : "none");
  return {
    status,
    count: combined.length,
    oneToOneOnly,
    topMatch: combined[0] || null,
    matches: combined,
  };
}

function searchWhatsAppMessages(query, limit = 15) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return { status: "none", count: 0, query: "", topMatch: null, matches: [] };
  const tokens = q.split(/\s+/).filter(Boolean);
  const { messages, chatsByJid } = getIndexedWaMessages();
  const hits = [];
  for (const m of messages) {
    if (tokens.every((t) => m.searchLower.includes(t))) {
      hits.push(toPublicMatch(chatsByJid, m, "search", query.trim()));
      if (hits.length >= limit) break;
    }
  }
  return {
    status: hits.length ? "confirmed" : "none",
    count: hits.length,
    query: query.trim(),
    topMatch: hits[0] || null,
    matches: hits,
  };
}

async function deepAiCheckWhatsApp(kind, item = {}, opts = {}) {
  const { apiKey } = decryptGeminiCredentialInMemory();
  const { GoogleGenAI } = await import("@google/genai");
  const { messages, chatsByJid } = getIndexedWaMessages();
  const oneToOneOnly = opts.oneToOneOnly !== undefined ? Boolean(opts.oneToOneOnly) : (kind === "discount");

  // Gather up to 35 best candidate messages
  const rawHints = [
    item.sr, item.serviceNo, item.reqId, item.code, item.moveOrderNo,
    item.referenceId, item.specialReferer, item.insertedByName, item.createdBy,
    item.product, item.subject, item.storeLocation, item.detailReason,
  ].filter(Boolean).join(" ");
  const hintTokens = [
    ...extractEmpIds(rawHints),
    ...extractNameTokens(rawHints).filter((t) => t.length >= 4),
  ].slice(0, 12);

  let candidates = [];
  for (const m of messages) {
    if (oneToOneOnly && m.isGroup) continue;
    if (!m.text || m.text.length < 4) continue;
    let score = 0;
    for (const ht of hintTokens) {
      if (m.searchLower.includes(ht)) score += 2;
    }
    if (kind === "discount" && DISCOUNT_INTENT_RE.test(m.text)) score += 1;
    if (kind === "global-approval" && GA_INTENT_RE.test(m.text)) score += 1;
    if (kind === "move-order" && MO_INTENT_RE.test(m.text)) score += 1;
    if (score >= 2) candidates.push({ m, score });
  }
  candidates.sort((a, b) => b.score - a.score || (b.m.ts || 0) - (a.m.ts || 0));
  candidates = candidates.slice(0, 35).map((x) => x.m);
  if (candidates.length < 8) {
    const extra = messages.filter((m) => (!oneToOneOnly || !m.isGroup) && m.text && !candidates.includes(m)).slice(0, 20 - candidates.length);
    candidates = [...candidates, ...extra];
  }

  const recordSummary =
    kind === "discount"
      ? `WCRM Discount Req#${item.reqId || ""} | SR:${item.sr || item.serviceNo || ""} | Product:${item.product || ""} | Ref:${item.referenceId || ""} | SpecialReferer:${item.specialReferer || ""} | WillApprove:${item.willApprove || ""} | Amount:${item.discountAmount || item.editedDiscount || ""} | Reason:${String(item.detailReason || "").slice(0, 200)}`
      : kind === "global-approval"
      ? `Global Approval Code:${item.code || ""} | Type:${item.type || ""} | Subject:${item.subject || ""} | By:${item.insertedByName || ""} (${item.insertedById || ""}) | Dept:${item.department || ""}`
      : `Move Order No:${item.moveOrderNo || ""} | Type:${item.txType || ""} | Product:${item.product || ""} | Store:${item.storeLocation || ""} | By:${item.createdBy || ""} | Value:${item.value || ""}`;

  const candLines = candidates.map((m, i) =>
    `[${i}] Chat:${m.chatName} | Person:${m.person} | Date:${m.date} | Msg:${m.text.replace(/\s+/g, " ").slice(0, 220)}`
  ).join("\n");

  const ai = new GoogleGenAI({ apiKey });
  const resp = await ai.interactions.create({
    model: "gemini-3.5-flash-lite",
    input:
      `Find which WhatsApp messages (if any) are a genuine prior discussion or approval/confirmation for this ERP record.\n` +
      `ERP RECORD: ${recordSummary}\n\n` +
      `CANDIDATE MESSAGES:\n${candLines}\n\n` +
      `Reply STRICTLY as JSON: {"matchedIndexes": [0, 3], "summary": "one short sentence explaining what was found or saying no prior discussion was found."}`,
    store: false,
  });

  const rawOut = String(resp.output_text || "").trim();
  let parsed = { matchedIndexes: [], summary: "AI check completed — no clear prior discussion found." };
  try {
    const jsonMatch = rawOut.match(/\{[\s\S]*\}/);
    if (jsonMatch) parsed = { ...parsed, ...JSON.parse(jsonMatch[0]) };
  } catch {}

  const idxs = Array.isArray(parsed.matchedIndexes) ? parsed.matchedIndexes : [];
  const matches = idxs
    .map((i) => candidates[Number(i)])
    .filter(Boolean)
    .slice(0, 8)
    .map((m) => toPublicMatch(chatsByJid, m, "ai", "AI Deep Match"));

  return {
    status: matches.length ? "ai" : "none",
    count: matches.length,
    aiSummary: String(parsed.summary || "").trim(),
    topMatch: matches[0] || null,
    matches,
  };
}

module.exports = {
  matchRecordInWhatsApp,
  searchWhatsAppMessages,
  deepAiCheckWhatsApp,
  getIndexedWaMessages,
};
