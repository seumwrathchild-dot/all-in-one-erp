const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { logWork } = require("./work_log");
const { decryptMailCredentialInMemory } = require("./credentials");

const DATA_DIR = path.join(__dirname, "data");
const OUTLOOK_CACHE = path.join(DATA_DIR, "outlook_cache.json");
const EWS_SCRIPT = path.join(__dirname, "ews_mail.ps1");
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

function parseRecipientList(input) {
  if (Array.isArray(input)) {
    return input.map((v) => String(v || "").trim()).filter(Boolean);
  }
  if (typeof input === "string") {
    return input
      .split(/[;,]/)
      .map((s) => {
        const m = s.match(/<([^>]+)>/);
        return (m ? m[1] : s).trim();
      })
      .filter(Boolean);
  }
  return [];
}

function runPsJson(scriptPath, stdinPayload, timeoutMs = 45000) {
  const raw = execFileSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
    {
      input: JSON.stringify(stdinPayload || {}),
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 25 * 1024 * 1024,
    }
  );
  const text = String(raw || "").trim();
  if (!text) return { ok: false, error: "Empty response from PowerShell mail helper." };
  return JSON.parse(text);
}

function isEwsItemId(id) {
  return /^AAMk/i.test(String(id || "").trim());
}

function readOutlookCache() {
  if (!fs.existsSync(OUTLOOK_CACHE)) {
    return {
      ok: false,
      source: "none",
      authMode: "",
      account: "",
      syncedAt: null,
      totalScanned: 0,
      inboxUnreadTotal: 0,
      items: [],
      sentItems: [],
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(OUTLOOK_CACHE, "utf8"));
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const sentItems = Array.isArray(parsed.sentItems) ? parsed.sentItems : [];
    return {
      ok: !!parsed.ok,
      source: parsed.source || "outlook_com",
      authMode: parsed.authMode || "",
      account: parsed.account || "",
      syncedAt: parsed.syncedAt || null,
      totalScanned: parsed.totalScanned || items.length,
      inboxUnreadTotal: typeof parsed.inboxUnreadTotal === "number"
        ? parsed.inboxUnreadTotal
        : items.filter((m) => m.unread).length,
      items,
      sentItems,
    };
  } catch {
    return {
      ok: false,
      source: "none",
      authMode: "",
      account: "",
      syncedAt: null,
      totalScanned: 0,
      inboxUnreadTotal: 0,
      items: [],
      sentItems: [],
    };
  }
}

function writeOutlookCache(payload) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(OUTLOOK_CACHE, JSON.stringify(payload, null, 2), "utf8");
}

function syncOutlookInbox({ maxItems = 250, maxSent = 150 } = {}) {
  const creds = decryptMailCredentialInMemory();
  let ewsErr = "";

  // 1. Primary: Direct Exchange EWS (works without Outlook Classic open)
  logWork("MAIL", "info", `Syncing Exchange EWS (${creds.authMode})...`);
  try {
    const parsed = runPsJson(EWS_SCRIPT, {
      action: "sync",
      serverUrl: creds.serverUrl,
      email: creds.email,
      username: creds.username,
      password: creds.password,
      maxItems,
      maxSent,
    }, 60000);
    if (parsed && parsed.ok) {
      writeOutlookCache(parsed);
      const sentCount = Array.isArray(parsed.sentItems) ? parsed.sentItems.length : (parsed.sentCount || 0);
      logWork("MAIL", "ok", `Exchange EWS synced · ${parsed.totalScanned || 0} inbox · ${sentCount} sent (${parsed.account || creds.email})`);
      return {
        ok: true,
        source: "ews",
        authMode: parsed.authMode || creds.authMode,
        account: parsed.account || creds.email,
        syncedAt: parsed.syncedAt,
        totalScanned: parsed.totalScanned || 0,
        sentCount,
        inboxUnreadTotal: parsed.inboxUnreadTotal || 0,
      };
    }
    ewsErr = parsed?.error || "Exchange EWS sync returned an error.";
    logWork("MAIL", "warn", `EWS sync failed (${ewsErr}) — trying Outlook COM fallback...`);
  } catch (err) {
    ewsErr = err?.message || "Exchange EWS invocation error.";
    logWork("MAIL", "warn", `EWS sync exception (${ewsErr}) — trying Outlook COM fallback...`);
  }

  // 2. Fallback: Outlook Classic COM (auto-starts silently in background)
  logWork("MAIL", "info", "Querying Outlook Classic COM Inbox & Sent Items...");
  try {
    const parsed = runPsJson(PS_SCRIPT, { action: "sync", maxItems, maxSent }, 60000);
    if (!parsed || !parsed.ok) {
      const comErr = parsed?.error || "Outlook Classic COM failed.";
      logWork("MAIL", "err", `Both EWS and Outlook COM failed: ${comErr}`);
      return { ok: false, error: `EWS: ${ewsErr} | Outlook COM: ${comErr}` };
    }
    writeOutlookCache(parsed);
    const sentCount = Array.isArray(parsed.sentItems) ? parsed.sentItems.length : (parsed.sentCount || 0);
    logWork("MAIL", "ok", `Outlook COM synced · ${parsed.totalScanned || 0} inbox · ${sentCount} sent (${parsed.account || ""})`);
    return {
      ok: true,
      source: "outlook_com",
      authMode: "outlook_com",
      account: parsed.account || "",
      syncedAt: parsed.syncedAt,
      totalScanned: parsed.totalScanned || 0,
      sentCount,
      inboxUnreadTotal: parsed.inboxUnreadTotal || 0,
    };
  } catch (err) {
    const comErr = err?.message || "Failed to query Outlook Classic COM.";
    logWork("MAIL", "err", `Outlook COM error: ${comErr}`);
    return {
      ok: false,
      error: `EWS: ${ewsErr} | Outlook COM: ${comErr}`,
    };
  }
}

function testMailConnection() {
  const creds = decryptMailCredentialInMemory();
  logWork("MAIL", "info", `Testing Exchange EWS connection (${creds.authMode})...`);
  try {
    const parsed = runPsJson(EWS_SCRIPT, {
      action: "test",
      serverUrl: creds.serverUrl,
      email: creds.email,
      username: creds.username,
      password: creds.password,
    }, 25000);
    if (parsed && parsed.ok) {
      logWork("MAIL", "ok", `Exchange EWS OK · ${parsed.totalCount || 0} total (${parsed.unreadCount || 0} unread)`);
    } else {
      logWork("MAIL", "warn", `Exchange EWS test failed: ${parsed?.error || "unknown"}`);
    }
    return parsed;
  } catch (err) {
    const msg = err?.message || "EWS test failed.";
    logWork("MAIL", "err", `Exchange EWS test error: ${msg}`);
    return { ok: false, error: msg };
  }
}

function normalizeMailSubject(subj) {
  let s = String(subj || "").trim();
  while (/^(re|fw|fwd)\s*:\s*/i.test(s)) {
    s = s.replace(/^(re|fw|fwd)\s*:\s*/i, "").trim();
  }
  return s.replace(/\s+/g, " ").toLowerCase();
}

function attachThreadContext(item) {
  if (!item) return [];
  const cache = readOutlookCache();
  const combined = [
    ...(Array.isArray(cache.items) ? cache.items : []),
    ...(Array.isArray(cache.sentItems) ? cache.sentItems : []),
  ];
  const convId = String(item.conversationId || "").trim();
  const normSubj = normalizeMailSubject(item.subject);
  const currentId = String(item.id || item.ewsId || item.entryId || "");
  const seen = new Set();

  return combined
    .filter((m) => {
      const mConv = String(m.conversationId || "").trim();
      if (convId && mConv && mConv === convId) return true;
      if (!convId && normSubj.length >= 6 && normalizeMailSubject(m.subject) === normSubj) return true;
      return false;
    })
    .filter((m) => {
      const mid = String(m.ewsId || m.entryId || "");
      if (!mid || seen.has(mid)) return false;
      seen.add(mid);
      return true;
    })
    .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
    .map((m) => {
      const mid = String(m.ewsId || m.entryId || "");
      return {
        id: mid,
        folder: m.folder || "inbox",
        senderName: m.senderName || m.senderEmail || "Unknown",
        senderEmail: m.senderEmail || "",
        to: m.to || "",
        cc: m.cc || "",
        subject: m.subject || "(no subject)",
        snippet: m.snippet || "",
        hasAttachments: !!m.hasAttachments,
        receivedAt: m.receivedAt || m.sentAt || "",
        time: formatTime(Number(m.ts) || 0),
        ts: Number(m.ts) || 0,
        isCurrent: mid === currentId,
      };
    });
}

function getMailMessage(idRaw) {
  const id = String(idRaw || "").trim();
  if (!id) throw new Error("Missing mail id.");
  const cache = readOutlookCache();
  const useEws = isEwsItemId(id) || cache.source === "ews";

  let res;
  if (useEws) {
    const creds = decryptMailCredentialInMemory();
    res = runPsJson(EWS_SCRIPT, {
      action: "get_item",
      serverUrl: creds.serverUrl,
      email: creds.email,
      username: creds.username,
      password: creds.password,
      ewsId: id,
    }, 30000);
  } else {
    res = runPsJson(PS_SCRIPT, {
      action: "get_item",
      entryId: id,
    }, 30000);
  }

  if (!res || !res.ok || !res.item) {
    throw new Error(res?.error || "Failed to load full email message.");
  }

  const thread = attachThreadContext(res.item);
  return {
    ok: true,
    source: res.source || (useEws ? "ews" : "outlook_com"),
    item: res.item,
    thread,
  };
}

function getMailAttachment(attachmentIdRaw) {
  const attachmentId = String(attachmentIdRaw || "").trim();
  if (!attachmentId) throw new Error("Missing attachment id.");
  if (attachmentId.startsWith("com-att::")) {
    throw new Error("Attachment download is currently supported on Exchange EWS mode.");
  }
  const creds = decryptMailCredentialInMemory();
  const res = runPsJson(EWS_SCRIPT, {
    action: "get_attachment",
    serverUrl: creds.serverUrl,
    email: creds.email,
    username: creds.username,
    password: creds.password,
    attachmentId,
  }, 45000);
  if (!res || !res.ok || !res.contentBase64) {
    throw new Error(res?.error || "Failed to fetch attachment.");
  }
  return res;
}

function setMailReadState(idRaw, isRead) {
  const id = String(idRaw || "").trim();
  if (!id) throw new Error("Missing mail id.");
  const markRead = Boolean(isRead);
  const cache = readOutlookCache();
  const useEws = isEwsItemId(id) || cache.source === "ews";

  let res;
  if (useEws) {
    const creds = decryptMailCredentialInMemory();
    res = runPsJson(EWS_SCRIPT, {
      action: "mark_read",
      serverUrl: creds.serverUrl,
      email: creds.email,
      username: creds.username,
      password: creds.password,
      ewsId: id,
      isRead: markRead,
    }, 25000);
  } else {
    res = runPsJson(PS_SCRIPT, {
      action: "mark_read",
      entryId: id,
      isRead: markRead,
    }, 25000);
  }

  if (!res || !res.ok) {
    throw new Error(res?.error || "Failed to update read status.");
  }

  // Mirror immediately in local cache
  let changed = false;
  for (const m of cache.items) {
    const mid = String(m.ewsId || m.entryId || "");
    if (mid === id) {
      if (Boolean(m.unread) !== !markRead) {
        m.unread = !markRead;
        changed = true;
      }
      break;
    }
  }
  if (changed) {
    cache.inboxUnreadTotal = cache.items.filter((m) => m.unread).length;
    writeOutlookCache(cache);
  }
  logWork("MAIL", "ok", `Marked email as ${markRead ? "Read" : "Unread"}.`);
  return { ok: true, id, unread: !markRead };
}

function appendSyntheticSentItem({ to, cc, subject, body, hasAttachments = false }) {
  try {
    const cache = readOutlookCache();
    const creds = decryptMailCredentialInMemory();
    const nowSec = Math.floor(Date.now() / 1000);
    const iso = new Date().toISOString();
    cache.sentItems = [
      {
        entryId: `local-sent-${Date.now()}`,
        ewsId: "",
        changeKey: "",
        conversationId: "",
        folder: "sent",
        senderName: "Seum Bin Rahman",
        senderEmail: cache.account || creds.email,
        to: to.join("; "),
        cc: cc.join("; "),
        subject: subject || "(no subject)",
        snippet: String(body || "").replace(/\s+/g, " ").trim().slice(0, 500),
        unread: false,
        hasAttachments,
        receivedAt: iso,
        sentAt: iso,
        ts: nowSec,
      },
      ...(Array.isArray(cache.sentItems) ? cache.sentItems : []),
    ].slice(0, 180);
    writeOutlookCache(cache);
  } catch {}
}

function replyToMail({ id, mode, to, cc, body, bodyHtml } = {}) {
  const cleanId = String(id || "").trim();
  const cleanMode = String(mode || "reply").trim().toLowerCase();
  if (!cleanId) throw new Error("Missing mail id.");
  if (!["reply", "replyall", "forward"].includes(cleanMode)) {
    throw new Error("Invalid mode. Expected reply, replyAll, or forward.");
  }
  const toArr = parseRecipientList(to);
  const ccArr = parseRecipientList(cc);
  const cleanBody = String(body || "").trim();
  if (!cleanBody && !bodyHtml) {
    throw new Error("Reply message body cannot be empty.");
  }
  if (cleanMode === "forward" && toArr.length === 0) {
    throw new Error("At least one recipient (To) is required to forward an email.");
  }

  const cache = readOutlookCache();
  const useEws = isEwsItemId(cleanId) || cache.source === "ews";
  let res;
  if (useEws) {
    const creds = decryptMailCredentialInMemory();
    res = runPsJson(EWS_SCRIPT, {
      action: "reply",
      serverUrl: creds.serverUrl,
      email: creds.email,
      username: creds.username,
      password: creds.password,
      ewsId: cleanId,
      mode: cleanMode,
      to: toArr,
      cc: ccArr,
      body: cleanBody,
      bodyHtml: bodyHtml || "",
    }, 45000);
  } else {
    res = runPsJson(PS_SCRIPT, {
      action: "reply",
      entryId: cleanId,
      mode: cleanMode,
      to: toArr,
      cc: ccArr,
      body: cleanBody,
      bodyHtml: bodyHtml || "",
    }, 45000);
  }

  if (!res || !res.ok) {
    throw new Error(res?.error || `Failed to send ${cleanMode}.`);
  }

  const orig = cache.items.find((m) => String(m.ewsId || m.entryId || "") === cleanId);
  const prefix = cleanMode === "forward" ? "FW: " : "RE: ";
  const subj = orig ? (orig.subject.startsWith(prefix.trim()) ? orig.subject : prefix + orig.subject) : `${prefix}(thread)`;
  appendSyntheticSentItem({
    to: toArr.length ? toArr : (orig ? parseRecipientList(orig.senderEmail) : []),
    cc: ccArr,
    subject: subj,
    body: cleanBody,
  });
  logWork("MAIL", "ok", `Sent ${cleanMode} · ${subj.slice(0, 60)}`);
  return { ok: true, mode: cleanMode, sentAt: res.sentAt || new Date().toISOString() };
}

function sendNewMail({ to, cc, subject, body, bodyHtml, attachments } = {}) {
  const toArr = parseRecipientList(to);
  const ccArr = parseRecipientList(cc);
  const cleanSubject = String(subject || "").trim();
  const cleanBody = String(body || "").trim();
  const attArr = Array.isArray(attachments)
    ? attachments
        .filter((a) => a && a.name && a.contentBase64)
        .map((a) => ({
          name: String(a.name).slice(0, 180),
          contentType: String(a.contentType || "application/octet-stream"),
          contentBase64: String(a.contentBase64),
        }))
    : [];

  if (toArr.length === 0) {
    throw new Error("At least one recipient (To) is required.");
  }
  if (!cleanSubject && !cleanBody && !bodyHtml) {
    throw new Error("Subject or message body is required.");
  }

  const cache = readOutlookCache();
  const useEws = cache.source === "ews" || cache.source === "none";
  let res;
  if (useEws) {
    const creds = decryptMailCredentialInMemory();
    res = runPsJson(EWS_SCRIPT, {
      action: "send",
      serverUrl: creds.serverUrl,
      email: creds.email,
      username: creds.username,
      password: creds.password,
      to: toArr,
      cc: ccArr,
      subject: cleanSubject,
      body: cleanBody,
      bodyHtml: bodyHtml || "",
      attachments: attArr,
    }, 60000);
  } else {
    res = runPsJson(PS_SCRIPT, {
      action: "send",
      to: toArr,
      cc: ccArr,
      subject: cleanSubject,
      body: cleanBody,
      bodyHtml: bodyHtml || "",
      attachments: attArr,
    }, 60000);
  }

  if (!res || !res.ok) {
    throw new Error(res?.error || "Failed to send email.");
  }

  appendSyntheticSentItem({
    to: toArr,
    cc: ccArr,
    subject: cleanSubject,
    body: cleanBody,
    hasAttachments: attArr.length > 0,
  });
  logWork("MAIL", "ok", `Sent new email to ${toArr.join(", ")} · ${cleanSubject.slice(0, 50)}`);
  return { ok: true, sentAt: res.sentAt || new Date().toISOString() };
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
    .map((m, idx) => {
      const rawId = String(m.ewsId || m.entryId || "");
      return {
        id: rawId ? `ol-${rawId.slice(-16)}` : `ol-${idx}-${m.ts || 0}`,
        mailId: rawId,
        subject: m.subject || "(no subject)",
        snippet: m.snippet || m.subject || "",
        time: formatTime(Number(m.ts) || 0),
        hoursAgo: hoursAgoFromTs(Number(m.ts) || 0),
        done: !m.unread,
        unread: !!m.unread,
        hasAttachments: !!m.hasAttachments,
        replies: [],
      };
    });
}

module.exports = {
  syncOutlookInbox,
  readOutlookCache,
  getEmailsForAddress,
  testMailConnection,
  getMailMessage,
  getMailAttachment,
  setMailReadState,
  replyToMail,
  sendNewMail,
};
