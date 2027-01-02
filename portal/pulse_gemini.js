const fs = require("node:fs");
const path = require("node:path");
const { decryptGeminiCredentialInMemory } = require("./credentials");
const { PULSE_TOOL_DECLARATIONS, executePulseTool } = require("./pulse_tools");

const DATA_DIR = path.join(__dirname, "data");
const PULSE_STORE_FILE = path.join(DATA_DIR, "pulse_chats.json");

const PULSE_MODELS = {
  fast: {
    id: "gemini-3.5-flash-lite",
    label: "Pulse Fast",
    desc: "Quick, concise replies for daily tasks.",
  },
  balanced: {
    id: "gemini-helium",
    label: "Pulse Balanced",
    desc: "Best mix of speed, clarity, and depth.",
  },
  reasoning: {
    id: "gemini-4-hydrogen",
    label: "Pulse Reasoning",
    desc: "Deep analysis, policy review, and complex logic (high thinking).",
    generation_config: { thinking_level: "high" },
  },
};

const VALID_TONES = ["Concise", "Detailed", "Friendly"];

const STOP_WORDS = new Set([
  "what", "when", "where", "which", "who", "whom", "whose", "why", "how",
  "this", "that", "these", "those", "with", "from", "into", "about", "after",
  "before", "under", "over", "above", "below", "between", "through", "during",
  "show", "give", "tell", "find", "list", "check", "draft", "write", "reply",
  "make", "create", "update", "send", "have", "has", "had", "does", "did",
  "been", "being", "will", "would", "could", "should", "shall", "must", "need",
  "please", "help", "me", "my", "mine", "our", "your", "their", "them", "they",
  "today", "yesterday", "tomorrow", "week", "month", "year", "last", "next",
  "all", "any", "some", "more", "most", "pending", "open", "status", "summary",
  "briefing", "message", "messages", "mail", "email", "emails", "whatsapp",
  "approval", "approvals", "global", "hrms", "discount", "discounts", "oracle",
  "move", "order", "orders", "task", "tasks", "product", "quality", "critical",
  "urgent", "details", "detail", "info", "information", "portal", "walton",
]);

function uid(prefix = "p") {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function defaultSettings() {
  return {
    model: "balanced",
    tone: "Concise",
    streamingEnabled: true,
    erpContextEnabled: true,
    customInstructions: "",
    darkMode: false,
  };
}

function makeEmptyChat() {
  return {
    id: uid("chat"),
    title: "New conversation",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastInteractionId: null,
    lastModelId: null,
    messages: [],
  };
}

function readPulseStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(PULSE_STORE_FILE)) {
    const chat = makeEmptyChat();
    const seeded = {
      chats: [chat],
      activeChatId: chat.id,
      settings: defaultSettings(),
    };
    writePulseStore(seeded);
    return seeded;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(PULSE_STORE_FILE, "utf8"));
    const chats = Array.isArray(raw?.chats) && raw.chats.length > 0 ? raw.chats : [makeEmptyChat()];
    const activeChatId = chats.some((c) => c.id === raw?.activeChatId) ? raw.activeChatId : chats[0].id;
    const settings = { ...defaultSettings(), ...(raw?.settings || {}) };
    if (!PULSE_MODELS[settings.model]) settings.model = "balanced";
    if (!VALID_TONES.includes(settings.tone)) settings.tone = "Concise";
    return { chats, activeChatId, settings };
  } catch {
    const chat = makeEmptyChat();
    const fallback = { chats: [chat], activeChatId: chat.id, settings: defaultSettings() };
    writePulseStore(fallback);
    return fallback;
  }
}

function writePulseStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PULSE_STORE_FILE, JSON.stringify(store, null, 2), "utf8");
}

function createChat() {
  const store = readPulseStore();
  const chat = makeEmptyChat();
  store.chats.unshift(chat);
  store.activeChatId = chat.id;
  writePulseStore(store);
  return { chat, chats: store.chats, activeChatId: store.activeChatId };
}

function deleteChat(chatId) {
  const store = readPulseStore();
  const target = String(chatId || "").trim();
  store.chats = store.chats.filter((c) => c.id !== target);
  if (store.chats.length === 0) {
    store.chats.push(makeEmptyChat());
  }
  if (!store.chats.some((c) => c.id === store.activeChatId)) {
    store.activeChatId = store.chats[0].id;
  }
  writePulseStore(store);
  return { chats: store.chats, activeChatId: store.activeChatId };
}

function clearChat(chatId) {
  const store = readPulseStore();
  const chat = store.chats.find((c) => c.id === chatId) || store.chats[0];
  if (!chat) return { chats: store.chats, activeChatId: store.activeChatId };
  chat.messages = [];
  chat.title = "New conversation";
  chat.lastInteractionId = null;
  chat.lastModelId = null;
  chat.updatedAt = Date.now();
  writePulseStore(store);
  return { chat, chats: store.chats, activeChatId: store.activeChatId };
}

function updateMessageFeedback(chatId, messageId, feedback) {
  const store = readPulseStore();
  const chat = store.chats.find((c) => c.id === chatId);
  if (!chat) return { ok: false, error: "Chat not found" };
  const msg = (chat.messages || []).find((m) => m.id === messageId);
  if (!msg) return { ok: false, error: "Message not found" };
  const next = feedback === "up" || feedback === "down" ? feedback : null;
  msg.feedback = msg.feedback === next ? null : next;
  writePulseStore(store);
  return { ok: true, feedback: msg.feedback };
}

function updatePulseSettings(patch = {}) {
  const store = readPulseStore();
  const s = { ...defaultSettings(), ...(store.settings || {}) };
  if (patch.model && PULSE_MODELS[patch.model]) s.model = patch.model;
  if (patch.tone && VALID_TONES.includes(patch.tone)) s.tone = patch.tone;
  if (typeof patch.streamingEnabled === "boolean") s.streamingEnabled = patch.streamingEnabled;
  if (typeof patch.erpContextEnabled === "boolean") s.erpContextEnabled = patch.erpContextEnabled;
  if (typeof patch.darkMode === "boolean") s.darkMode = patch.darkMode;
  if (typeof patch.customInstructions === "string") s.customInstructions = patch.customInstructions.slice(0, 2000);
  store.settings = s;
  if (patch.activeChatId && store.chats.some((c) => c.id === patch.activeChatId)) {
    store.activeChatId = patch.activeChatId;
  }
  writePulseStore(store);
  return s;
}

function safeReadJson(fileName, fallback = null) {
  try {
    const p = path.join(DATA_DIR, fileName);
    if (!fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

function clip(str, max = 140) {
  const s = String(str ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function extractQueryTokens(prompt) {
  const raw = String(prompt || "");
  const tokens = new Set();
  // Codes/IDs with 4+ digits or alphanumeric code patterns like SR-90412, MO-44902, PR-88421
  for (const m of raw.matchAll(/\b(?:[A-Za-z]{1,4}-?\d{3,}|\d{4,})\b/g)) {
    tokens.add(m[0].toLowerCase());
  }
  for (const m of raw.matchAll(/\b[A-Za-z]{4,}\b/g)) {
    const w = m[0].toLowerCase();
    if (!STOP_WORDS.has(w)) tokens.add(w);
  }
  return [...tokens].slice(0, 8);
}

function matchesAnyToken(haystack, tokens) {
  if (!tokens.length) return false;
  const h = String(haystack || "").toLowerCase();
  return tokens.some((t) => h.includes(t));
}

function buildErpContext(userPrompt = "") {
  const tokens = extractQueryTokens(userPrompt);
  const sources = [];
  const sections = [];
  const matches = [];
  const matchCounts = {};

  const addMatch = (sourceName, text) => {
    if (matches.length >= 12) return;
    matches.push(`[${sourceName}] ${text}`);
    matchCounts[sourceName] = (matchCounts[sourceName] || 0) + 1;
  };

  const dhakaNow = new Date().toLocaleString("en-GB", {
    timeZone: "Asia/Dhaka",
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
  sections.push(`Current time (Asia/Dhaka): ${dhakaNow}`);

  // Top Tier Roster
  const topTier = safeReadJson("top_tier.json", []);
  const topTierDone = safeReadJson("top_tier_done.json", {});
  if (Array.isArray(topTier) && topTier.length) {
    sections.push(
      `TOP TIER ROSTER (${topTier.length}): ` +
        topTier.map((e) => `${e.name}${e.role ? ` (${e.role})` : ""}${e.empId ? ` [ID:${e.empId}]` : ""}${e.email ? ` <${e.email}>` : ""}${e.wpNumber ? ` WP:${e.wpNumber}` : ""}`).join("; ")
    );
    if (topTierDone && typeof topTierDone === "object") {
      const doneKeys = Object.keys(topTierDone).length;
      if (doneKeys > 0) sections.push(`Top Tier persisted done entries: ${doneKeys}`);
    }
  }

  // WhatsApp Others
  const wa = safeReadJson("whatsapp_others.json", null);
  if (wa && Array.isArray(wa.streams)) {
    const tagStream = wa.streams.find((s) => s.id === "oth-tag") || { items: [] };
    const dmStream = wa.streams.find((s) => s.id === "oth-1to1") || { items: [] };
    const tagItems = Array.isArray(tagStream.items) ? tagStream.items : [];
    const dmItems = Array.isArray(dmStream.items) ? dmStream.items : [];
    sections.push(
      `WHATSAPP: ${tagItems.length} @Seum CPSM group tag(s), ${dmItems.length} unreplied/unread 1:1 chat(s) (updated ${wa.updatedAt || "n/a"}).`
    );
    if (tagItems.length) {
      sections.push(
        "  Recent Group Tags:\n" +
          tagItems.slice(0, 8).map((i) => `  - [${i.time || ""}] ${i.group || "Group"} | ${i.sender || "?"}: ${clip(i.text, 140)}`).join("\n")
      );
    }
    if (dmItems.length) {
      sections.push(
        "  Recent 1:1 Chats:\n" +
          dmItems.slice(0, 8).map((i) => `  - [${i.time || ""}] ${i.sender || "?"}${i.unread ? " (UNREAD)" : ""}: ${clip(i.text, 140)}`).join("\n")
      );
    }
    if (tokens.length) {
      for (const i of [...tagItems, ...dmItems]) {
        const hay = `${i.group || ""} ${i.sender || ""} ${i.text || ""}`;
        if (matchesAnyToken(hay, tokens)) {
          addMatch("WhatsApp", `${i.group || "1:1"} | ${i.sender || "?"} (${i.time || ""}): ${clip(i.text, 220)}`);
        }
      }
    }
  }

  // Mail (Outlook Cache minus closed)
  const outlook = safeReadJson("outlook_cache.json", null);
  const mailClosed = safeReadJson("mail_closed.json", {});
  if (outlook && Array.isArray(outlook.items)) {
    const closedSet = new Set(Array.isArray(mailClosed) ? mailClosed : Object.keys(mailClosed || {}));
    const openMail = outlook.items.filter((m) => {
      const id = m.entryId ? `ol-${String(m.entryId).slice(-16)}` : "";
      return !closedSet.has(m.entryId) && !closedSet.has(id);
    });
    const unreadMail = openMail.filter((m) => m.unread);
    sections.push(
      `MAIL (${outlook.account || "seum16271@waltonbd.com"}): ${unreadMail.length} unread / ${openMail.length} open of ${outlook.totalScanned || outlook.items.length} scanned (synced ${outlook.syncedAt || "n/a"}).`
    );
    const mailSample = (unreadMail.length ? unreadMail : openMail).slice(0, 10);
    if (mailSample.length) {
      sections.push(
        "  Recent Mail:\n" +
          mailSample.map((m) => `  - [${m.receivedAt ? String(m.receivedAt).slice(0, 10) : ""}] From: ${m.senderName || m.senderEmail || "?"} | Subj: ${clip(m.subject, 90)} | ${clip(m.snippet, 110)}`).join("\n")
      );
    }
    if (tokens.length) {
      for (const m of openMail) {
        const hay = `${m.senderName || ""} ${m.senderEmail || ""} ${m.subject || ""} ${m.snippet || ""}`;
        if (matchesAnyToken(hay, tokens)) {
          addMatch("Mail", `From ${m.senderName || m.senderEmail} | ${clip(m.subject, 100)} (${String(m.receivedAt || "").slice(0, 10)}): ${clip(m.snippet, 160)}`);
        }
      }
    }
  }

  // Global Approval
  const ga = safeReadJson("global_approvals.json", null);
  const gaQueue = safeReadJson("ga_queue.json", []);
  if (ga && Array.isArray(ga.items)) {
    const byType = {};
    for (const i of ga.items) {
      const t = i.type || "Other";
      byType[t] = (byType[t] || 0) + 1;
    }
    sections.push(
      `GLOBAL APPROVAL: ${ga.items.length} item(s) (${Object.entries(byType).map(([k, v]) => `${k}: ${v}`).join(", ") || "none"}), ${gaQueue.length} queued.`
    );
    if (ga.items.length) {
      sections.push(
        "  Top GA Items:\n" +
          ga.items.slice(0, 12).map((i) => `  - Code ${i.code} [${i.type || ""}] ${i.status || ""} | ${clip(i.subject, 90)} | By: ${i.insertedByName || "?"} (${i.insertedById || ""}) | Waiting: ${i.waitingDuration || i.insertedAt || ""}`).join("\n")
      );
    }
    if (tokens.length) {
      for (const i of ga.items) {
        const hay = `${i.code || ""} ${i.type || ""} ${i.subject || ""} ${i.insertedByName || ""} ${i.insertedById || ""} ${i.department || ""}`;
        if (matchesAnyToken(hay, tokens)) {
          addMatch("Global Approval", `Code ${i.code} [${i.type || ""}] ${i.status || ""} | ${clip(i.subject, 120)} | By ${i.insertedByName || "?"} (${i.insertedById || ""}) | Dept: ${i.department || ""} | Deadline: ${i.approvalDeadline || ""}`);
        }
      }
    }
  }

  // HRMS Approval
  const hrms = safeReadJson("hrms_approvals.json", null);
  const hrmsQueue = safeReadJson("hrms_queue.json", []);
  if (hrms && Array.isArray(hrms.items)) {
    const typeSummary = Array.isArray(hrms.types)
      ? hrms.types.map((t) => `${t.name}: ${t.count}`).join(", ")
      : "";
    sections.push(
      `HRMS APPROVAL: ${hrms.items.length} pending item(s)${typeSummary ? ` (${typeSummary})` : ""}, ${hrmsQueue.length} queued.`
    );
    if (hrms.items.length) {
      sections.push(
        "  Top HRMS Items:\n" +
          hrms.items.slice(0, 12).map((i) => `  - ${i.refNo} [${i.type || ""}] ${i.applicant || "?"} | ${clip(i.summary || i.event, 100)} | Alive: ${i.aliveText || i.remainDays || ""}`).join("\n")
      );
    }
    if (tokens.length) {
      for (const i of hrms.items) {
        const hay = `${i.refNo || ""} ${i.type || ""} ${i.applicant || ""} ${i.department || ""} ${i.summary || ""} ${i.event || ""}`;
        if (matchesAnyToken(hay, tokens)) {
          addMatch("HRMS", `${i.refNo} [${i.type || ""}] ${i.applicant || "?"} (${i.department || ""}) | ${clip(i.summary || i.event, 160)} | Alive: ${i.aliveText || ""}`);
        }
      }
    }
  }

  // Discount
  const disc = safeReadJson("discounts.json", null);
  const discQueue = safeReadJson("discount_queue.json", []);
  const discRules = safeReadJson("discount_rules.json", []);
  if (disc && Array.isArray(disc.items)) {
    const pendingDisc = disc.items.filter((d) => String(d.status || "pending").toLowerCase() === "pending");
    sections.push(
      `DISCOUNT (WCRM): ${pendingDisc.length} pending of ${disc.items.length} total, ${discQueue.length} queued, ${Array.isArray(discRules) ? discRules.length : 0} auto-rule(s).`
    );
    if (pendingDisc.length) {
      sections.push(
        "  Top Pending Discounts:\n" +
          pendingDisc.slice(0, 10).map((d) => `  - SR ${d.sr || d.reqId} | ${clip(d.product, 60)} | Bill: ${d.billAmount ?? d.invoiceAmount ?? ""} | Disc: ${d.discountAmount ?? d.proposedDiscount ?? ""} | WillApprove: ${d.willApprove || "?"} | Ref: ${d.referenceId || d.specialReferer || ""} | Type: ${d.discountType || ""}`).join("\n")
      );
    }
    if (tokens.length) {
      for (const d of disc.items) {
        const hay = `${d.sr || ""} ${d.reqId || ""} ${d.barcode || ""} ${d.product || ""} ${d.willApprove || ""} ${d.referenceId || ""} ${d.specialReferer || ""} ${d.discountType || ""} ${d.customer || ""}`;
        if (matchesAnyToken(hay, tokens)) {
          addMatch("Discount", `SR ${d.sr || d.reqId} | ${clip(d.product, 80)} | Bill ${d.billAmount ?? ""} Disc ${d.discountAmount ?? ""} | WillApprove: ${d.willApprove || ""} | Ref: ${d.referenceId || ""} | Type: ${d.discountType || ""} | Status: ${d.status || ""}`);
        }
      }
    }
  }

  // Oracle
  const ora = safeReadJson("oracle.json", null);
  const oraQueue = safeReadJson("oracle_queue.json", []);
  if (ora && Array.isArray(ora.items)) {
    const openOra = ora.items.filter((o) => !/approved|rejected|closed/i.test(String(o.status || "")));
    sections.push(`ORACLE EBS: ${openOra.length} pending item(s), ${oraQueue.length} queued.`);
    if (openOra.length) {
      sections.push(
        "  Top Oracle Items:\n" +
          openOra.slice(0, 8).map((o) => `  - ${o.id || o.prNo || "?"} | ${clip(o.description || o.subject || "", 90)} | ${o.amount || o.total || ""} | From: ${o.from || o.requester || ""}`).join("\n")
      );
    }
    if (tokens.length) {
      for (const o of ora.items) {
        const hay = JSON.stringify(o);
        if (matchesAnyToken(hay, tokens)) {
          addMatch("Oracle", clip(hay, 200));
        }
      }
    }
  }

  // Move Orders
  const mo = safeReadJson("move_orders.json", null);
  const moQueue = safeReadJson("move_order_queue.json", []);
  if (mo && Array.isArray(mo.items)) {
    const openMo = mo.items.filter((m) => !/accept|reject|closed/i.test(String(m.status || "")));
    sections.push(`MOVE ORDER (WEBS): ${openMo.length} open of ${mo.items.length} total, ${moQueue.length} queued.`);
    if (openMo.length) {
      sections.push(
        "  Top Move Orders:\n" +
          openMo.slice(0, 8).map((m) => `  - ${m.moveOrderNo || m.id} | ${m.storeLocation || m.ou || ""} | ${m.product || ""} | Value: ${m.value ?? ""} | By: ${m.createdBy || ""} | ${m.status || ""}`).join("\n")
      );
    }
    if (tokens.length) {
      for (const m of mo.items) {
        const hay = `${m.moveOrderNo || ""} ${m.product || ""} ${m.storeLocation || ""} ${m.createdBy || ""} ${m.note || ""}`;
        if (matchesAnyToken(hay, tokens)) {
          addMatch("Move Order", `${m.moveOrderNo} | ${m.storeLocation || ""} | ${m.product || ""} | Val ${m.value ?? ""} | By ${m.createdBy || ""} | ${m.status || ""}`);
        }
      }
    }
  }

  // Task Flow
  const tf = safeReadJson("taskflow.json", null);
  if (tf && Array.isArray(tf.tasks)) {
    const openTf = tf.tasks.filter((t) => !/closed|done|completed/i.test(String(t.status || "")));
    sections.push(`TASK FLOW: ${openTf.length} open of ${tf.tasks.length} total tasks.`);
    if (openTf.length) {
      sections.push(
        "  Top Open Tasks:\n" +
          openTf.slice(0, 10).map((t) => `  - ${t.code || t.id} | ${clip(t.name, 80)} | Assigned: ${t.assignedTo || "?"} | Due: ${t.deadline || "n/a"} | ${t.status || ""}`).join("\n")
      );
    }
    if (tokens.length) {
      for (const t of tf.tasks) {
        const hay = `${t.code || ""} ${t.name || ""} ${t.details || ""} ${t.assignedTo || ""} ${t.tags || ""}`;
        if (matchesAnyToken(hay, tokens)) {
          addMatch("Task Flow", `${t.code || t.id} | ${clip(t.name, 90)} | Assigned: ${t.assignedTo || "?"} | Due: ${t.deadline || ""} | ${t.status || ""}`);
        }
      }
    }
  }

  // Product Quality IT
  const pqIt = safeReadJson("it_quality.json", null);
  if (pqIt && Array.isArray(pqIt.categories)) {
    const sorted = [...pqIt.categories].sort((a, b) => (Number(b.returnRate) || 0) - (Number(a.returnRate) || 0));
    sections.push(
      `PRODUCT QUALITY (IT): ${pqIt.categories.length} categories (updated ${pqIt.asOfDate || pqIt.updatedAt || "n/a"}). Top return rates:\n` +
        sorted.slice(0, 8).map((c) => `  - ${c.category}: ${c.sales} sales, ${c.returns} returns (${Number(c.returnRate || 0).toFixed(2)}%)`).join("\n")
    );
    if (tokens.length) {
      for (const c of pqIt.categories) {
        if (matchesAnyToken(c.category, tokens)) {
          addMatch("Product Quality (IT)", `${c.category}: ${c.sales} sales, ${c.returns} returns (${Number(c.returnRate || 0).toFixed(2)}%)`);
        }
      }
    }
  }

  // Product Quality Cellphone
  const pqCp = safeReadJson("cellphone_quality.json", null);
  if (pqCp && Array.isArray(pqCp.items)) {
    const crit = pqCp.items.filter((i) => i.quality === "critical");
    const watch = pqCp.items.filter((i) => i.quality === "watch");
    sections.push(
      `PRODUCT QUALITY (CELLPHONE): ${pqCp.items.length} models (${crit.length} critical, ${watch.length} watch). Top critical:\n` +
        crit.slice(0, 6).map((i) => `  - ${i.model} (${i.series || ""}): ${i.activated} activated, ${i.returns} returns (${i.activated ? ((i.returns / i.activated) * 100).toFixed(1) : "0"}%)`).join("\n")
    );
    if (tokens.length) {
      for (const i of pqCp.items) {
        if (matchesAnyToken(`${i.model} ${i.series || ""}`, tokens)) {
          addMatch("Product Quality (Cell)", `${i.model}: ${clip(i.summary, 160)}`);
        }
      }
    }
  }

  if (matches.length) {
    sections.push("KEYWORD-MATCHED ERP RECORDS:\n" + matches.map((m) => `  * ${m}`).join("\n"));
    for (const [k, v] of Object.entries(matchCounts)) {
      sources.push(`${k} (${v})`);
    }
  } else {
    sources.push("Live ERP Snapshot");
  }

  return { text: sections.join("\n"), sources };
}

function isDocumentMime(mime) {
  const m = String(mime || "").toLowerCase();
  return (
    m === "application/pdf" ||
    m === "text/csv" ||
    m.includes("officedocument.") ||
    m === "application/msword" ||
    m === "application/vnd.ms-excel" ||
    m === "application/vnd.ms-powerpoint" ||
    m.includes("opendocument.")
  );
}

function isImageMime(mime) {
  return String(mime || "").toLowerCase().startsWith("image/");
}

function buildContentBlocks(prompt, attachments = [], historyPrefix = "") {
  const fullPrompt = historyPrefix
    ? `${historyPrefix}\n\nUser: ${prompt || "Please analyze the attached file(s)."}`
    : (prompt || "Please analyze the attached file(s).");

  if (!Array.isArray(attachments) || attachments.length === 0) {
    return fullPrompt;
  }

  const blocks = [];
  for (const att of attachments) {
    const mime = String(att?.mimeType || "").trim();
    const data = String(att?.dataBase64 || "").replace(/^data:[^;]+;base64,/, "");
    const name = String(att?.name || "attachment");
    if (!data) continue;

    if (isImageMime(mime)) {
      blocks.push({ type: "image", data, mime_type: mime });
    } else if (isDocumentMime(mime)) {
      blocks.push({ type: "document", data, mime_type: mime });
    } else {
      let decoded = "";
      try {
        decoded = Buffer.from(data, "base64").toString("utf8").slice(0, 40000);
      } catch {
        decoded = "";
      }
      if (decoded) {
        blocks.push({ type: "text", text: `Attached file (${name}):\n\`\`\`\n${decoded}\n\`\`\`` });
      }
    }
  }
  blocks.push({ type: "text", text: fullPrompt });
  return blocks;
}

function buildHistoryPrefix(messages = []) {
  const recent = messages.slice(-10);
  if (!recent.length) return "";
  return (
    "Recent conversation context:\n" +
    recent
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${clip(m.content, 600)}`)
      .join("\n")
  );
}

function buildSystemInstruction({ tone, customInstructions, erpContextText }) {
  const toneGuide =
    tone === "Detailed"
      ? "Provide thorough, well-structured answers with clear sections, exact IDs/numbers, and actionable next steps."
      : tone === "Friendly"
      ? "Be warm, conversational, and helpful while keeping answers clear and accurate."
      : "Be crisp, concise, and direct. Prefer short bullet points and exact numbers/IDs.";

  const parts = [
    "You are Pulse, Seum Bin Rahman's agentic AI assistant inside the Walton All-in-One ERP Portal (Walton CSM, Employee ID 16271, Asia/Dhaka timezone).",
    "You understand English, Bengali (বাংলা), and Banglish seamlessly. Reply in the language the user uses unless asked otherwise.",
    "Full Portal & Drive Access: You have live tool access to check status, connect/disconnect Cisco AnyConnect VPN, sync modules, approve/deny HRMS/Global Approval/Discount/Oracle items, search/send WhatsApp messages, search/read/reply/send Outlook/EWS emails, manage Follow-Up People, and browse/search/read the user's connected Google Drive.",
    "Security rule: Never reveal raw decrypted passwords, API keys, PINs, or session tokens. Ask for confirmation before sending external messages/emails or executing irreversible approvals unless the user explicitly instructed you to do so right now.",
    `Style: ${toneGuide}`,
  ];
  if (customInstructions && String(customInstructions).trim()) {
    parts.push(`User custom instructions:\n${String(customInstructions).trim()}`);
  }
  if (erpContextText) {
    parts.push(`=== LIVE ERP DATA SNAPSHOT ===\n${erpContextText}\n=== END ERP DATA ===`);
  }
  return parts.join("\n\n");
}

async function runGeminiStream(ai, params, signal, onChunk) {
  const stream = await ai.interactions.create({ ...params, stream: true });
  let fullText = "";
  let interactionId = null;

  for await (const event of stream) {
    if (signal?.aborted) break;
    if (event?.interaction?.id) interactionId = event.interaction.id;
    const et = event?.event_type || "";
    if (et === "step.delta" || et === "content.delta") {
      if (event?.delta?.type === "text" && typeof event.delta.text === "string") {
        fullText += event.delta.text;
        onChunk(event.delta.text);
      }
    } else if (et === "error") {
      throw new Error(event?.error?.message || event?.message || "Gemini streaming error");
    }
  }
  return { fullText, interactionId };
}

async function streamPulseReply({
  chatId,
  prompt,
  attachments = [],
  modelKey,
  tone,
  erpContextEnabled,
  customInstructions,
  regenerate = false,
  signal,
  onEvent,
}) {
  const { apiKey } = decryptGeminiCredentialInMemory();
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey });

  const store = readPulseStore();
  let chat = store.chats.find((c) => c.id === chatId);
  if (!chat) {
    chat = makeEmptyChat();
    store.chats.unshift(chat);
  }
  store.activeChatId = chat.id;

  const resolvedModelKey = PULSE_MODELS[modelKey] ? modelKey : store.settings.model || "balanced";
  const modelMeta = PULSE_MODELS[resolvedModelKey];
  const resolvedTone = VALID_TONES.includes(tone) ? tone : store.settings.tone || "Concise";
  const useErp = typeof erpContextEnabled === "boolean" ? erpContextEnabled : store.settings.erpContextEnabled !== false;
  const instructions = typeof customInstructions === "string" ? customInstructions : store.settings.customInstructions || "";

  let userPrompt = String(prompt || "").trim();
  const attMeta = (Array.isArray(attachments) ? attachments : []).map((a) => ({
    name: String(a?.name || "file"),
    mimeType: String(a?.mimeType || "application/octet-stream"),
    size: Number(a?.size) || 0,
  }));

  let userMsg = null;
  if (regenerate) {
    const lastUser = [...chat.messages].reverse().find((m) => m.role === "user");
    if (!lastUser) throw new Error("Nothing to regenerate yet.");
    if (chat.messages.length && chat.messages[chat.messages.length - 1].role === "assistant") {
      chat.messages.pop();
    }
    userPrompt = lastUser.content;
    userMsg = lastUser;
  } else {
    if (!userPrompt && !attMeta.length) throw new Error("Enter a message or attach a file.");
    if (chat.messages.length === 0) {
      const seedTitle = userPrompt || attMeta[0]?.name || "New conversation";
      chat.title = seedTitle.length > 40 ? `${seedTitle.slice(0, 40).trim()}…` : seedTitle;
    }
    userMsg = {
      id: uid("m"),
      role: "user",
      content: userPrompt || `Attached: ${attMeta.map((a) => a.name).join(", ")}`,
      attachments: attMeta,
      ts: Date.now(),
    };
    chat.messages.push(userMsg);
  }

  chat.updatedAt = Date.now();
  const erp = useErp ? buildErpContext(userPrompt) : { text: "", sources: [] };
  const system_instruction = buildSystemInstruction({
    tone: resolvedTone,
    customInstructions: instructions,
    erpContextText: erp.text,
  });

  const priorMsgs = chat.messages.filter((m) => m.id !== userMsg.id);
  const canChain = Boolean(!regenerate && chat.lastInteractionId && chat.lastModelId === modelMeta.id && priorMsgs.length > 0);
  const assistantId = uid("m");

  onEvent({
    type: "meta",
    chatId: chat.id,
    chatTitle: chat.title,
    userMessageId: userMsg.id,
    assistantMessageId: assistantId,
    modelId: modelMeta.id,
    modelLabel: modelMeta.label,
    contextSources: useErp ? erp.sources : [],
  });

  let activeModelId = modelMeta.id;
  let activeModelLabel = modelMeta.label;
  let activeGenConfig = modelMeta.generation_config || null;
  const toolsUsed = [];
  const emitDelta = (text) => {
    onEvent({ type: "delta", text });
  };

  const isRateLimitErr = (err) => {
    const msg = String(err?.message || err || "");
    return /\b429\b|rate\s*limit|resource_exhausted|quota/i.test(msg);
  };

  const isRecoverableErr = (err) => {
    const msg = String(err?.message || err || "");
    return /\b429\b|\b5\d\d\b|rate\s*limit|resource_exhausted|quota|timeout|timed?\s*out|network|fetch failed|econnreset|socket hang up|tool|function_result|not found|404|unavailable/i.test(msg);
  };

  const withTimeout = (promise, ms, label = "Gemini request") =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
      promise.then(
        (v) => { clearTimeout(t); resolve(v); },
        (e) => { clearTimeout(t); reject(e); }
      );
    });

  const buildUserInputStep = () => {
    const blocks = buildContentBlocks(userPrompt, attachments, buildHistoryPrefix(priorMsgs));
    return {
      type: "user_input",
      content: Array.isArray(blocks)
        ? blocks.map((b) => (b.type === "text" ? b : b))
        : [{ type: "text", text: String(blocks || "") }],
    };
  };

  let stepsHistory = [buildUserInputStep()];
  let finalText = "";
  let lastInteractionId = null;

  const runToolLoop = async (mId, genCfg, timeoutMs = 15000) => {
    for (let round = 0; round < 6; round++) {
      if (signal?.aborted) break;
      const resp = await withTimeout(
        ai.interactions.create({
          model: mId,
          input: stepsHistory,
          system_instruction,
          tools: PULSE_TOOL_DECLARATIONS,
          ...(genCfg ? { generation_config: genCfg } : {}),
          store: false,
        }),
        timeoutMs,
        `Model ${mId}`
      );
      if (resp?.id) lastInteractionId = resp.id;
      const respSteps = Array.isArray(resp?.steps) ? resp.steps : [];
      if (respSteps.length) stepsHistory.push(...respSteps);

      const fnCalls = respSteps.filter((s) => s && s.type === "function_call");
      if (!fnCalls.length) {
        finalText = String(resp?.output_text || "").trim();
        break;
      }

      for (const fc of fnCalls) {
        if (signal?.aborted) break;
        const tName = fc.name;
        const tArgs = fc.arguments || {};
        onEvent({ type: "tool", name: tName, args: tArgs });
        const tResult = await executePulseTool(tName, tArgs);
        const ok = tResult?.ok !== false;
        const preview = ok
          ? JSON.stringify(tResult).slice(0, 140)
          : String(tResult?.error || "failed").slice(0, 140);
        toolsUsed.push({ name: tName, ok, preview });
        onEvent({ type: "tool_done", name: tName, ok, preview });
        stepsHistory.push({
          type: "function_result",
          name: tName,
          call_id: fc.id,
          result: JSON.stringify(tResult).slice(0, 10000),
        });
      }
    }
  };

  try {
    // Use a tighter timeout on non-fast models so hangs auto-fallback swiftly
    const primaryTimeout = activeModelId === "gemini-3.5-flash-lite" ? 20000 : 8000;
    await runToolLoop(activeModelId, activeGenConfig, primaryTimeout);
  } catch (err) {
    if (signal?.aborted) throw err;
    if (isRecoverableErr(err) && activeModelId !== "gemini-3.5-flash-lite") {
      const fbMeta = PULSE_MODELS.fast;
      activeModelId = fbMeta.id;
      activeModelLabel = `${fbMeta.label} (auto-fallback)`;
      activeGenConfig = fbMeta.generation_config || null;
      onEvent({
        type: "meta",
        chatId: chat.id,
        chatTitle: chat.title,
        userMessageId: userMsg.id,
        assistantMessageId: assistantId,
        modelId: activeModelId,
        modelLabel: activeModelLabel,
        contextSources: useErp ? erp.sources : [],
      });
      stepsHistory = [buildUserInputStep()];
      if (isRateLimitErr(err) || /timeout|timed?\s*out|network|fetch failed|econnreset|socket hang up|5\d\d|unavailable/i.test(String(err?.message || ""))) {
        await runToolLoop(activeModelId, activeGenConfig, 25000);
      } else {
        const streamRes = await runGeminiStream(
          ai,
          {
            model: activeModelId,
            input: buildContentBlocks(userPrompt, attachments, buildHistoryPrefix(priorMsgs)),
            system_instruction,
            store: false,
          },
          signal,
          emitDelta
        );
        finalText = streamRes.fullText || "";
      }
    } else if (isRecoverableErr(err)) {
      // Last-resort non-tool plain reply on fast model
      const streamRes = await runGeminiStream(
        ai,
        {
          model: "gemini-3.5-flash-lite",
          input: buildContentBlocks(userPrompt, attachments, buildHistoryPrefix(priorMsgs)),
          system_instruction,
          store: false,
        },
        signal,
        emitDelta
      );
      finalText = streamRes.fullText || "";
    } else {
      throw err;
    }
  }

  if (finalText) {
    emitDelta(finalText);
  }
  const result = { fullText: finalText, interactionId: lastInteractionId };

  const finalContent = result.fullText || (signal?.aborted ? "_Generation stopped._" : "_No response returned._");
  const assistantMsg = {
    id: assistantId,
    role: "assistant",
    content: finalContent,
    modelKey: resolvedModelKey,
    modelLabel: activeModelLabel,
    contextSources: useErp ? erp.sources : [],
    toolsUsed,
    feedback: null,
    ts: Date.now(),
  };
  chat.messages.push(assistantMsg);
  if (result.interactionId) {
    chat.lastInteractionId = result.interactionId;
    chat.lastModelId = activeModelId;
  }
  chat.updatedAt = Date.now();
  writePulseStore(store);

  onEvent({
    type: "done",
    chatId: chat.id,
    chatTitle: chat.title,
    assistantMessage: assistantMsg,
    aborted: Boolean(signal?.aborted),
  });
}

module.exports = {
  PULSE_MODELS,
  readPulseStore,
  writePulseStore,
  createChat,
  deleteChat,
  clearChat,
  updateMessageFeedback,
  updatePulseSettings,
  buildErpContext,
  streamPulseReply,
};
