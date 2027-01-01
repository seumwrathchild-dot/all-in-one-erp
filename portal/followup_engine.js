const fs = require("node:fs");
const path = require("node:path");
const { readOutlookCache } = require("./outlook_worker");
const { getStoreSnapshot } = require("./whatsapp_baileys");
const { logWork } = require("./work_log");
const { ensurePhonebookLoaded, lookupNameByPhone } = require("./phonebook");
const { decryptGeminiCredentialInMemory } = require("./credentials");

const DATA_DIR = path.join(__dirname, "data");
const PEOPLE_FILE = path.join(DATA_DIR, "followup_people.json");
const DISMISSED_FILE = path.join(DATA_DIR, "followup_dismissed.json");
const AI_CACHE_FILE = path.join(DATA_DIR, "followup_ai_cache.json");

function normDigits(v) {
  return String(v || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}

function last10(digits) {
  const d = normDigits(digits);
  return d.length >= 10 ? d.slice(-10) : d;
}

function normSubj(s) {
  let out = String(s || "").trim();
  while (/^(re|fw|fwd)\s*:\s*/i.test(out)) {
    out = out.replace(/^(re|fw|fwd)\s*:\s*/i, "").trim();
  }
  return out.replace(/\s+/g, " ").toLowerCase();
}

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

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function readFollowUpPeople() {
  const list = readJsonSafe(PEOPLE_FILE, []);
  return Array.isArray(list) ? list : [];
}

function saveFollowUpPeople(list) {
  writeJsonSafe(PEOPLE_FILE, Array.isArray(list) ? list : []);
}

function readDismissedMap() {
  const obj = readJsonSafe(DISMISSED_FILE, {});
  return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
}

function saveDismissedMap(map) {
  writeJsonSafe(DISMISSED_FILE, map || {});
}

function readAiCache() {
  const obj = readJsonSafe(AI_CACHE_FILE, {});
  return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
}

function saveAiCache(map) {
  writeJsonSafe(AI_CACHE_FILE, map || {});
}

function addFollowUpPerson(data = {}) {
  const name = String(data.name || "").trim();
  if (!name) throw new Error("Name is required.");
  const list = readFollowUpPeople();
  const entry = {
    id: `fu-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    role: String(data.role || "").trim(),
    empId: String(data.empId || "").trim(),
    wpNumber: String(data.wpNumber || "").trim(),
    waLid: normDigits(data.waLid || ""),
    email: String(data.email || "").trim().toLowerCase(),
    overdueHours: Math.max(1, Number(data.overdueHours) || 24),
    createdAt: new Date().toISOString(),
  };
  list.push(entry);
  saveFollowUpPeople(list);
  logWork("FOLLOWUP", "write", `Added Follow-Up person: ${entry.name}`);
  return entry;
}

function updateFollowUpPerson(id, patch = {}) {
  const list = readFollowUpPeople();
  const idx = list.findIndex((p) => p.id === id);
  if (idx === -1) throw new Error("Person not found.");
  const cur = list[idx];
  if (patch.name !== undefined) {
    const nm = String(patch.name || "").trim();
    if (!nm) throw new Error("Name cannot be empty.");
    cur.name = nm;
  }
  if (patch.role !== undefined) cur.role = String(patch.role || "").trim();
  if (patch.empId !== undefined) cur.empId = String(patch.empId || "").trim();
  if (patch.wpNumber !== undefined) cur.wpNumber = String(patch.wpNumber || "").trim();
  if (patch.waLid !== undefined) cur.waLid = normDigits(patch.waLid || "");
  if (patch.email !== undefined) cur.email = String(patch.email || "").trim().toLowerCase();
  if (patch.overdueHours !== undefined) cur.overdueHours = Math.max(1, Number(patch.overdueHours) || 24);
  list[idx] = cur;
  saveFollowUpPeople(list);
  logWork("FOLLOWUP", "write", `Updated Follow-Up person: ${cur.name}`);
  return cur;
}

function deleteFollowUpPerson(id) {
  const list = readFollowUpPeople();
  const found = list.find((p) => p.id === id);
  if (!found) throw new Error("Person not found.");
  saveFollowUpPeople(list.filter((p) => p.id !== id));
  logWork("FOLLOWUP", "write", `Removed Follow-Up person: ${found.name}`);
  return found;
}

function dismissFollowUpItem(itemKey) {
  const k = String(itemKey || "").trim();
  if (!k) throw new Error("Missing itemKey.");
  const map = readDismissedMap();
  map[k] = Math.floor(Date.now() / 1000);
  saveDismissedMap(map);
  logWork("FOLLOWUP", "write", `Resolved follow-up item.`);
  return { ok: true, itemKey: k };
}

function restoreFollowUpItem(itemKey) {
  const k = String(itemKey || "").trim();
  if (!k) throw new Error("Missing itemKey.");
  const map = readDismissedMap();
  delete map[k];
  saveDismissedMap(map);
  return { ok: true, itemKey: k };
}

function buildPersonMatchers(person, waStore) {
  const phoneFull = normDigits(person.wpNumber);
  const phoneTail = last10(phoneFull);
  const lidSet = new Set();
  if (person.waLid) lidSet.add(normDigits(person.waLid));

  const p2l = waStore.phoneToLid || {};
  const l2p = waStore.lidToPhone || {};
  if (phoneFull && p2l[phoneFull]) lidSet.add(normDigits(p2l[phoneFull]));
  if (phoneTail && phoneTail.length >= 8) {
    for (const [ph, lid] of Object.entries(p2l)) {
      if (last10(ph) === phoneTail) lidSet.add(normDigits(lid));
    }
    for (const [lid, ph] of Object.entries(l2p)) {
      if (last10(ph) === phoneTail) lidSet.add(normDigits(lid));
    }
  }

  const nameLower = String(person.name || "").trim().toLowerCase();
  const nameTokens = nameLower
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !/^(md\.?|mr\.?|ms\.?|sir|bhai|vai|eng\.?|engr\.?)$/i.test(w));

  return {
    phoneFull,
    phoneTail,
    lidSet,
    empId: String(person.empId || "").trim(),
    nameLower,
    nameTokens,
    emailLower: String(person.email || "").trim().toLowerCase(),
  };
}

function isMessageFromPerson(msg, matchers) {
  if (!msg || msg.fromMe) return false;
  const senderJids = [msg.senderJid, msg.senderAlt].filter(Boolean);
  for (const j of senderJids) {
    const d = normDigits(j);
    if (!d) continue;
    if (matchers.lidSet.has(d)) return true;
    if (matchers.phoneTail && matchers.phoneTail.length >= 8 && last10(d) === matchers.phoneTail) return true;
  }
  const senderText = String(msg.sender || "").toLowerCase();
  const senderDigits = normDigits(senderText);
  if (senderDigits && matchers.lidSet.has(senderDigits)) return true;
  if (matchers.phoneTail && matchers.phoneTail.length >= 8 && senderDigits.endsWith(matchers.phoneTail)) return true;
  if (matchers.nameLower && matchers.nameLower.length >= 4 && senderText.includes(matchers.nameLower)) return true;
  return false;
}

function isPersonTaggedInMessage(msg, matchers) {
  if (!msg) return false;
  // 1. Exact Baileys mentionedJids
  if (Array.isArray(msg.mentionedJids)) {
    for (const j of msg.mentionedJids) {
      const d = normDigits(j);
      if (!d) continue;
      if (matchers.lidSet.has(d)) return true;
      if (matchers.phoneTail && matchers.phoneTail.length >= 8 && last10(d) === matchers.phoneTail) return true;
    }
  }
  const txt = String(msg.text || "");
  if (!txt.includes("@")) return false;
  // 2. Numeric @<digits> inside text (LID or phone)
  const atNums = txt.match(/@(\d{6,16})\b/g) || [];
  for (const tok of atNums) {
    const d = tok.slice(1);
    if (matchers.lidSet.has(d)) return true;
    if (matchers.phoneTail && matchers.phoneTail.length >= 8 && last10(d) === matchers.phoneTail) return true;
    if (matchers.empId && matchers.empId.length >= 4 && d === matchers.empId) return true;
  }
  // 3. @Name match (full name or distinctive token >= 4 chars)
  const lower = txt.toLowerCase();
  if (matchers.nameLower && matchers.nameLower.length >= 4 && lower.includes("@" + matchers.nameLower)) return true;
  for (const tok of matchers.nameTokens) {
    if (tok.length >= 5 && new RegExp(`@${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(lower)) {
      return true;
    }
  }
  return false;
}

function formatWaText(raw, waStore) {
  const txt = String(raw || "");
  if (!txt.includes("@")) return txt;
  const cn = waStore.contactNames || {};
  return txt.replace(/@(\d{8,16})\b/g, (match, digits) => {
    if (cn[`${digits}@lid`]) return `@${cn[`${digits}@lid`]}`;
    if (cn[`${digits}@s.whatsapp.net`]) return `@${cn[`${digits}@s.whatsapp.net`]}`;
    const byPhone = lookupNameByPhone(digits);
    if (byPhone) return `@${byPhone}`;
    const mappedPh = (waStore.lidToPhone || {})[digits];
    if (mappedPh) {
      const nm = cn[`${mappedPh}@s.whatsapp.net`] || lookupNameByPhone(mappedPh);
      if (nm) return `@${nm}`;
    }
    return match;
  });
}

function computeFollowUpReport({ overdueHoursDefault = 24, strictQuotedReply = true, includeCcMail = false } = {}) {
  ensurePhonebookLoaded();
  const people = readFollowUpPeople();
  const dismissed = readDismissedMap();
  const beforeCutoff = Number(dismissed["__beforeCutoff"]) || 0;
  const aiCache = readAiCache();
  const waStore = getStoreSnapshot() || { chats: {}, groupNames: {}, contactNames: {}, lidToPhone: {}, phoneToLid: {} };
  const ol = readOutlookCache();
  const allMails = [
    ...(Array.isArray(ol.items) ? ol.items : []),
    ...(Array.isArray(ol.sentItems) ? ol.sentItems : []),
  ];

  const groupEntries = Object.entries(waStore.chats || {}).filter(([jid]) => jid.endsWith("@g.us"));
  const items = [];
  const peopleWithCounts = [];

  for (const person of people) {
    const matchers = buildPersonMatchers(person, waStore);
    const threshold = Math.max(1, Number(person.overdueHours) || Number(overdueHoursDefault) || 24);
    let wpPending = 0;
    let wpOverdue = 0;
    let mailPending = 0;
    let mailOverdue = 0;

    // 1. WhatsApp group @tag detection
    if (matchers.phoneTail || matchers.lidSet.size > 0 || matchers.nameLower) {
      for (const [groupJid, chat] of groupEntries) {
        const msgs = Array.isArray(chat?.messages)
          ? [...chat.messages].sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
          : [];
        const groupName = (waStore.groupNames || {})[groupJid] || groupJid;

        for (let i = 0; i < msgs.length; i++) {
          const m = msgs[i];
          if (isMessageFromPerson(m, matchers)) continue;
          if (!isPersonTaggedInMessage(m, matchers)) continue;

          const itemKey = `wp:${person.id}:${groupJid}:${m.id}`;
          if (dismissed[itemKey]) continue;
          const mTsRaw = Number(m.ts) || 0;
          const mTsSec = mTsRaw > 1e12 ? Math.floor(mTsRaw / 1000) : mTsRaw;
          if (beforeCutoff && mTsSec > 0 && mTsSec < beforeCutoff) continue;

          let hasQuotedReply = false;
          let hasAnyLaterReply = false;
          for (let j = i + 1; j < msgs.length; j++) {
            const m2 = msgs[j];
            if ((Number(m2.ts) || 0) < (Number(m.ts) || 0)) continue;
            if (!isMessageFromPerson(m2, matchers)) continue;
            hasAnyLaterReply = true;
            if (m2.quotedStanzaId && m2.quotedStanzaId === m.id) {
              hasQuotedReply = true;
              break;
            }
          }

          const isReplied = strictQuotedReply ? hasQuotedReply : (hasQuotedReply || hasAnyLaterReply);
          if (isReplied) continue;

          const laterMsgs = msgs.slice(i + 1, Math.min(msgs.length, i + 13));
          let firstTrackedReply = null;
          for (const m2 of laterMsgs) {
            if ((Number(m2.ts) || 0) < (Number(m.ts) || 0)) continue;
            if (!isMessageFromPerson(m2, matchers)) continue;
            firstTrackedReply = {
              text: formatWaText(m2.text || "", waStore),
              by: m2.sender || person.name,
              time: formatTime(Number(m2.ts) || 0),
              ts: Number(m2.ts) || 0,
              source: "unquoted",
            };
            break;
          }

          const lastLater = laterMsgs.length ? laterMsgs[laterMsgs.length - 1] : null;
          const contextFingerprint = `wp:${m.id}:${laterMsgs.length}:${lastLater ? (lastLater.id || lastLater.ts || "") : "0"}`;
          const rawCachedAi = aiCache[itemKey];
          const cachedAi = rawCachedAi && rawCachedAi.fingerprint === contextFingerprint ? rawCachedAi : null;
          const unifiedReply =
            cachedAi && cachedAi.replyText
              ? {
                  text: cachedAi.replyText,
                  by: cachedAi.replyBy || "",
                  time: cachedAi.replyTime || "",
                  source: "ai",
                }
              : firstTrackedReply && firstTrackedReply.text
              ? firstTrackedReply
              : null;

          const hrs = hoursAgoFromTs(Number(m.ts) || 0);
          const isOverdue = hrs >= threshold;
          wpPending++;
          if (isOverdue) wpOverdue++;

          const ctx = msgs.slice(Math.max(0, i - 2), Math.min(msgs.length, i + 13)).map((cm) => ({
            id: cm.id,
            fromMe: !!cm.fromMe,
            sender: cm.fromMe ? "You" : (cm.sender || "Member"),
            text: formatWaText(cm.text || "", waStore),
            time: formatTime(Number(cm.ts) || 0),
            ts: Number(cm.ts) || 0,
            mediaUrl: cm.mediaUrl || "",
            thumbUrl: cm.thumbUrl || "",
            isTagged: cm.id === m.id,
            isFromTracked: isMessageFromPerson(cm, matchers),
          }));

          items.push({
            itemKey,
            channel: "wp",
            personId: person.id,
            personName: person.name,
            personEmail: person.email,
            personWp: person.wpNumber,
            groupJid,
            groupName,
            taggedBy: m.sender || "Group Member",
            text: formatWaText(m.text || "", waStore),
            mediaUrl: m.mediaUrl || "",
            thumbUrl: m.thumbUrl || "",
            ts: Number(m.ts) || 0,
            time: formatTime(Number(m.ts) || 0),
            hoursAgo: hrs,
            overdueThreshold: threshold,
            isOverdue,
            postedWithoutQuote: hasAnyLaterReply && !hasQuotedReply,
            contextMessages: ctx,
            contextFingerprint,
            ai: cachedAi,
            reply: unifiedReply,
          });
        }
      }
    }

    // 2. Mail unreplied detection (Inbox + Sent Items)
    if (matchers.emailLower || matchers.nameLower) {
      const sentByConv = new Map();
      const sentBySubj = new Map();
      const matchEmailField = (fieldStr) => {
        const lower = String(fieldStr || "").toLowerCase();
        if (!lower) return false;
        if (matchers.emailLower && lower.includes(matchers.emailLower)) return true;
        if (matchers.nameLower && matchers.nameLower.length >= 4 && lower.includes(matchers.nameLower)) return true;
        return false;
      };
      const isSentByPerson = (mail) => {
        const se = String(mail.senderEmail || "").trim().toLowerCase();
        const sn = String(mail.senderName || "").trim().toLowerCase();
        if (matchers.emailLower && se === matchers.emailLower) return true;
        if (matchers.nameLower && matchers.nameLower.length >= 4 && sn.includes(matchers.nameLower)) return true;
        return false;
      };

      for (const m of allMails) {
        if (!isSentByPerson(m)) continue;
        const ts = Number(m.ts) || 0;
        const cid = String(m.conversationId || "").trim();
        if (cid) sentByConv.set(cid, Math.max(sentByConv.get(cid) || 0, ts));
        const ns = normSubj(m.subject);
        if (ns.length >= 4) sentBySubj.set(ns, Math.max(sentBySubj.get(ns) || 0, ts));
      }

      // Group addressed messages by thread key, keeping latest message per thread
      const latestByThread = new Map();
      for (const m of allMails) {
        if (isSentByPerson(m)) continue;
        const inTo = matchEmailField(m.to);
        const inCc = !inTo && includeCcMail && matchEmailField(m.cc);
        if (!inTo && !inCc) continue;

        const cid = String(m.conversationId || "").trim();
        const ns = normSubj(m.subject);
        const threadKey = cid || ns || String(m.ewsId || m.entryId || "");
        const prev = latestByThread.get(threadKey);
        if (!prev || (Number(m.ts) || 0) > (Number(prev.m.ts) || 0)) {
          latestByThread.set(threadKey, { m, inTo, threadKey, cid, ns });
        }
      }

      for (const { m, inTo, threadKey, cid, ns } of latestByThread.values()) {
        const ts = Number(m.ts) || 0;
        const repliedByConv = cid && (sentByConv.get(cid) || 0) > ts;
        const repliedBySubj = ns.length >= 4 && (sentBySubj.get(ns) || 0) > ts;
        if (repliedByConv || repliedBySubj) continue;

        const itemKey = `mail:${person.id}:${threadKey}`;
        if (dismissed[itemKey]) continue;
        const tsSec = ts > 1e12 ? Math.floor(ts / 1000) : ts;
        if (beforeCutoff && tsSec > 0 && tsSec < beforeCutoff) continue;

        const threadMsgs = allMails
          .filter((cm) => {
            const cCid = String(cm.conversationId || "").trim();
            const cNs = normSubj(cm.subject);
            return (cid && cCid === cid) || (ns.length >= 4 && cNs === ns);
          })
          .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
        const mId = String(m.ewsId || m.entryId || "");
        const mIdx = threadMsgs.findIndex((cm) => String(cm.ewsId || cm.entryId || "") === mId && (Number(cm.ts) || 0) === ts);
        const startIdx = mIdx >= 0 ? Math.max(0, mIdx - 2) : Math.max(0, threadMsgs.length - 10);
        const ctxMail = threadMsgs.slice(startIdx, startIdx + 10).map((cm) => ({
          id: String(cm.ewsId || cm.entryId || ""),
          fromMe: false,
          sender: cm.senderName || cm.senderEmail || "Unknown",
          text: String(cm.snippet || cm.subject || ""),
          time: formatTime(Number(cm.ts) || 0),
          ts: Number(cm.ts) || 0,
          isTagged: String(cm.ewsId || cm.entryId || "") === mId,
          isFromTracked: isSentByPerson(cm),
        }));
        const laterThreadReplies = threadMsgs.filter((cm) => (Number(cm.ts) || 0) > ts);
        const latestReplyMsg = laterThreadReplies.length ? laterThreadReplies[laterThreadReplies.length - 1] : null;
        const detectedReply = latestReplyMsg
          ? {
              text: String(latestReplyMsg.snippet || latestReplyMsg.subject || ""),
              by: latestReplyMsg.senderName || latestReplyMsg.senderEmail || "",
              time: formatTime(Number(latestReplyMsg.ts) || 0),
              ts: Number(latestReplyMsg.ts) || 0,
              source: "thread",
            }
          : null;
        const lastThreadTs = threadMsgs.length ? (Number(threadMsgs[threadMsgs.length - 1].ts) || ts) : ts;
        const contextFingerprint = `mail:${mId || ts}:${threadMsgs.length}:${lastThreadTs}`;
        const rawCachedAi = aiCache[itemKey];
        const cachedAi = rawCachedAi && rawCachedAi.fingerprint === contextFingerprint ? rawCachedAi : null;
        const unifiedReply =
          cachedAi && cachedAi.replyText
            ? {
                text: cachedAi.replyText,
                by: cachedAi.replyBy || "",
                time: cachedAi.replyTime || "",
                source: "ai",
              }
            : detectedReply && detectedReply.text
            ? detectedReply
            : null;

        const hrs = hoursAgoFromTs(ts);
        const isOverdue = hrs >= threshold;
        mailPending++;
        if (isOverdue) mailOverdue++;

        items.push({
          itemKey,
          channel: "mail",
          mailId: mId,
          conversationId: cid,
          personId: person.id,
          personName: person.name,
          personEmail: person.email,
          personWp: person.wpNumber,
          folder: m.folder || "inbox",
          taggedBy: m.senderName || m.senderEmail || "Unknown",
          taggedByEmail: m.senderEmail || "",
          recipientField: inTo ? "To" : "CC",
          subject: m.subject || "(no subject)",
          text: m.snippet || "",
          hasAttachments: !!m.hasAttachments,
          ts,
          time: formatTime(ts),
          hoursAgo: hrs,
          overdueThreshold: threshold,
          isOverdue,
          contextMessages: ctxMail,
          contextFingerprint,
          ai: cachedAi,
          reply: unifiedReply,
        });
      }
    }

    peopleWithCounts.push({
      ...person,
      detectedLidCount: matchers.lidSet.size,
      wpPending,
      wpOverdue,
      mailPending,
      mailOverdue,
      totalPending: wpPending + mailPending,
      totalOverdue: wpOverdue + mailOverdue,
    });
  }

  items.sort((a, b) => (b.isOverdue - a.isOverdue) || (b.hoursAgo - a.hoursAgo) || (b.ts - a.ts));

  const summary = {
    peopleCount: people.length,
    totalPending: items.length,
    overdueCount: items.filter((x) => x.isOverdue).length,
    wpPending: items.filter((x) => x.channel === "wp").length,
    mailPending: items.filter((x) => x.channel === "mail").length,
    wpOverdue: items.filter((x) => x.channel === "wp" && x.isOverdue).length,
    mailOverdue: items.filter((x) => x.channel === "mail" && x.isOverdue).length,
    aiAnalyzed: items.filter((x) => !!x.ai).length,
    aiDone: items.filter((x) => x.ai && (x.ai.status === "done" || x.ai.status === "fyi")).length,
    aiInProgress: items.filter((x) => x.ai && x.ai.status === "in_progress").length,
    aiPending: items.filter((x) => x.ai && x.ai.status === "pending").length,
  };

  return {
    ok: true,
    people: peopleWithCounts,
    items,
    summary,
    syncedAt: new Date().toISOString(),
  };
}

const VALID_AI_STATUSES = new Set(["done", "in_progress", "pending", "fyi"]);

function parseAiJsonObject(rawText) {
  const s = String(rawText || "").trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  const objMatch = s.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try { return JSON.parse(objMatch[0]); } catch {}
  }
  const arrMatch = s.match(/\[[\s\S]*\]/);
  if (arrMatch) {
    try { return { results: JSON.parse(arrMatch[0]) }; } catch {}
  }
  return null;
}

async function evaluateFollowUpWithAi({
  itemKeys = null,
  force = false,
  limit = 40,
  autoClose = false,
  overdueHoursDefault = 24,
  strictQuotedReply = true,
  includeCcMail = false,
} = {}) {
  const { apiKey } = decryptGeminiCredentialInMemory();
  if (!apiKey) {
    throw new Error("Gemini API key not configured. Add it in Pulse AI settings first.");
  }

  const report = computeFollowUpReport({ overdueHoursDefault, strictQuotedReply, includeCcMail });
  const keySet = Array.isArray(itemKeys) && itemKeys.length ? new Set(itemKeys.map((k) => String(k))) : null;
  const maxItems = Math.min(Math.max(1, Number(limit) || 40), 60);
  const targets = keySet
    ? report.items.filter((x) => keySet.has(x.itemKey) && (force !== false || !x.ai)).slice(0, maxItems)
    : report.items.filter((x) => force || !x.ai).slice(0, maxItems);

  let activeModel = "gemini-3.5-flash-lite";
  if (!targets.length) {
    return { ...report, analyzedCount: 0, autoClosedCount: 0, model: activeModel };
  }

  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey });
  const aiCache = readAiCache();
  const dismissedNow = [];
  const chunkSize = 8;
  let analyzedCount = 0;

  for (let start = 0; start < targets.length; start += chunkSize) {
    const chunk = targets.slice(start, start + chunkSize);
    const doneBefore = start;
    const pct = Math.round((doneBefore / targets.length) * 100);
    logWork("FOLLOWUP", "info", `[${doneBefore}/${targets.length} · ${pct}%] AI analyzing ${chunk.length} follow-up item(s) via ${activeModel}`);

    const blockText = chunk.map((item, idx) => {
      const ctx = Array.isArray(item.contextMessages) ? item.contextMessages : [];
      const tagPos = ctx.findIndex((c) => c.isTagged);
      const subsequent = (tagPos >= 0 ? ctx.slice(tagPos + 1) : ctx.filter((c) => (c.ts || 0) > (item.ts || 0))).slice(0, 10);
      const subLines = subsequent.length
        ? subsequent.map((c, j) => `    (${j + 1}) [${c.time}] ${c.sender}${c.isFromTracked ? " [TRACKED]" : ""}: ${String(c.text || "").replace(/\s+/g, " ").slice(0, 220)}`).join("\n")
        : "    (no subsequent messages found)";
      const orig = String(item.channel === "mail" ? `${item.subject} | ${item.text}` : item.text).replace(/\s+/g, " ").slice(0, 320);
      return (
        `[${idx}] Channel:${item.channel.toUpperCase()} | TrackedPerson:${item.personName} | ` +
        `GroupOrSubject:${item.channel === "wp" ? item.groupName : item.subject} | ` +
        `TaggedBy:${item.taggedBy} | Time:${item.time}\n` +
        `  OriginalMsg: ${orig}\n` +
        `  SubsequentMessages:\n${subLines}`
      );
    }).join("\n\n");

    const prompt =
      `You are an operations assistant evaluating whether tracked follow-up items (English, Bangla, or Banglish) are genuinely done, in progress, FYI (no action needed), or still pending.\n` +
      `IMPORTANT: In older WhatsApp group logs, the sender field may show the group name instead of the individual's name. Read the wording and context of subsequent messages carefully to spot genuine replies, confirmations, or resolutions.\n\n` +
      `Status definitions:\n` +
      `- "done": Request/tag was answered, resolved, completed, or closed in the subsequent messages.\n` +
      `- "in_progress": Acknowledged or being checked (e.g. "Noted", "Checking", "Dekhchi", "Let me check"), not yet confirmed complete.\n` +
      `- "fyi": Purely informational report/daily status update (e.g. "All Pending Zero", daily summary, BIOS notice) where no action/reply from the tracked person is required.\n` +
      `- "pending": Still genuinely unanswered / awaiting response or action.\n\n` +
      `ITEMS:\n${blockText}\n\n` +
      `Return ONLY valid JSON with this exact shape:\n` +
      `{"results":[{"index":0,"status":"done|in_progress|pending|fyi","confidence":90,"replyText":"exact short quote or concise summary of reply found, or empty string if none","replyBy":"sender name if known else empty string","replyTime":"time string of reply if known else empty string","suggestedReply":"a polite ready-to-send follow-up reminder/reply in the thread's language (English/Bangla/Banglish), or empty string if status is done or fyi","reason":"one concise sentence explaining how you know the status"}]}\n` +
      `(confidence must be an integer percentage from 0 to 100, e.g. 85 or 95 — NOT 0.85 or 0.95).`;

    const schema = {
      type: "object",
      properties: {
        results: {
          type: "array",
          items: {
            type: "object",
            properties: {
              index: { type: "integer" },
              status: { type: "string", enum: ["done", "in_progress", "pending", "fyi"] },
              confidence: { type: "number", description: "Integer percentage 0 to 100" },
              replyText: { type: "string" },
              replyBy: { type: "string" },
              replyTime: { type: "string" },
              suggestedReply: { type: "string", description: "Concise polite ready-to-send follow-up reply in the thread language, or empty string if done/fyi" },
              reason: { type: "string" },
            },
            required: ["index", "status", "confidence", "replyText", "replyBy", "replyTime", "suggestedReply", "reason"],
          },
        },
      },
      required: ["results"],
    };

    let resp;
    try {
      resp = await ai.interactions.create({
        model: activeModel,
        input: prompt,
        response_format: { type: "text", mime_type: "application/json", schema },
        store: false,
      });
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (activeModel === "gemini-3.5-flash-lite" && /not found|404|unsupported|unavailable/i.test(msg)) {
        activeModel = "gemini-helium";
        logWork("FOLLOWUP", "warn", `Model fallback to ${activeModel}: ${msg.slice(0, 120)}`);
        resp = await ai.interactions.create({
          model: activeModel,
          input: prompt,
          response_format: { type: "text", mime_type: "application/json", schema },
          store: false,
        });
      } else {
        throw err;
      }
    }

    const parsed = parseAiJsonObject(resp?.output_text);
    const results = Array.isArray(parsed?.results) ? parsed.results : [];
    const nowIso = new Date().toISOString();

    for (const r of results) {
      const idx = Number(r?.index);
      const item = chunk[idx];
      if (!item) continue;
      const rawStatus = String(r.status || "pending").trim().toLowerCase();
      const status = VALID_AI_STATUSES.has(rawStatus) ? rawStatus : "pending";
      const rawConf = Number(r.confidence);
      const scaledConf = Number.isFinite(rawConf) ? (rawConf > 0 && rawConf <= 1 ? rawConf * 100 : rawConf) : 0;
      const confidence = Math.max(0, Math.min(100, Math.round(scaledConf)));
      aiCache[item.itemKey] = {
        status,
        confidence,
        replyText: String(r.replyText || "").trim().slice(0, 400),
        replyBy: String(r.replyBy || "").trim().slice(0, 120),
        replyTime: String(r.replyTime || "").trim().slice(0, 60),
        suggestedReply: String(r.suggestedReply || "").trim().slice(0, 420),
        reason: String(r.reason || "").trim().slice(0, 320),
        model: activeModel,
        fingerprint: item.contextFingerprint,
        analyzedAt: nowIso,
      };
      analyzedCount++;
      if (autoClose && (status === "done" || status === "fyi") && confidence >= 85) {
        dismissedNow.push(item.itemKey);
      }
    }
    saveAiCache(aiCache);
  }

  for (const k of dismissedNow) {
    try { dismissFollowUpItem(k); } catch {}
  }

  const updated = computeFollowUpReport({ overdueHoursDefault, strictQuotedReply, includeCcMail });
  logWork(
    "FOLLOWUP",
    "ok",
    `[${targets.length}/${targets.length} · 100%] AI check done · ${analyzedCount} verdict(s) (${updated.summary.aiDone} AI Done/FYI, ${updated.summary.aiInProgress} In Progress, ${updated.summary.aiPending} Pending)${dismissedNow.length ? ` · auto-closed ${dismissedNow.length}` : ""}`
  );
  return {
    ...updated,
    analyzedCount,
    autoClosedCount: dismissedNow.length,
    model: activeModel,
  };
}

function dismissAiDoneItems({
  minConfidence = 75,
  includeFyi = true,
  overdueHoursDefault = 24,
  strictQuotedReply = true,
  includeCcMail = false,
} = {}) {
  const report = computeFollowUpReport({ overdueHoursDefault, strictQuotedReply, includeCcMail });
  const minConf = Math.max(0, Math.min(100, Number(minConfidence) || 75));
  let closedCount = 0;
  for (const item of report.items) {
    if (!item.ai) continue;
    const isDone = item.ai.status === "done" || (includeFyi && item.ai.status === "fyi");
    if (isDone && (Number(item.ai.confidence) || 0) >= minConf) {
      dismissFollowUpItem(item.itemKey);
      closedCount++;
    }
  }
  logWork("FOLLOWUP", "write", `Closed ${closedCount} AI-verified Done/FYI follow-up item(s) (>= ${minConf}% confidence).`);
  return {
    ...computeFollowUpReport({ overdueHoursDefault, strictQuotedReply, includeCcMail }),
    closedCount,
  };
}

function dismissFollowUpBefore(cutoffSec, { overdueHoursDefault = 24, strictQuotedReply = true, includeCcMail = false } = {}) {
  const cutoff = Number(cutoffSec) || 0;
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    throw new Error("Invalid cutoff timestamp.");
  }
  const report = computeFollowUpReport({ overdueHoursDefault, strictQuotedReply, includeCcMail });
  const map = readDismissedMap();
  const nowSec = Math.floor(Date.now() / 1000);
  let closedWp = 0;
  let closedMail = 0;
  for (const item of report.items) {
    const tsRaw = Number(item.ts) || 0;
    const tsSec = tsRaw > 1e12 ? Math.floor(tsRaw / 1000) : tsRaw;
    if (tsSec > 0 && tsSec < cutoff) {
      if (!map[item.itemKey]) {
        map[item.itemKey] = nowSec;
        if (item.channel === "wp") closedWp++;
        else closedMail++;
      }
    }
  }
  const prevCutoff = Number(map["__beforeCutoff"]) || 0;
  if (cutoff > prevCutoff) map["__beforeCutoff"] = cutoff;
  saveDismissedMap(map);
  const totalClosed = closedWp + closedMail;
  logWork("FOLLOWUP", "write", `Bulk closed ${totalClosed} follow-up item(s) before ${new Date(cutoff * 1000).toISOString().slice(0, 10)} (${closedWp} WP, ${closedMail} Mail)`);
  return {
    ...computeFollowUpReport({ overdueHoursDefault, strictQuotedReply, includeCcMail }),
    closedCount: totalClosed,
    closedWp,
    closedMail,
  };
}

module.exports = {
  readFollowUpPeople,
  addFollowUpPerson,
  updateFollowUpPerson,
  deleteFollowUpPerson,
  dismissFollowUpItem,
  dismissFollowUpBefore,
  restoreFollowUpItem,
  computeFollowUpReport,
  evaluateFollowUpWithAi,
  dismissAiDoneItems,
};
