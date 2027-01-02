const fs = require("node:fs");
const path = require("node:path");
const pino = require("pino");
const QRCode = require("qrcode");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadContentFromMessage,
} = require("@whiskeysockets/baileys");
const { ensurePhonebookLoaded, formatContactDisplay, lookupNameByPhone } = require("./phonebook");

const DATA_DIR = path.join(__dirname, "data");
const AUTH_DIR = path.join(DATA_DIR, "baileys_auth");
const STORE_FILE = path.join(DATA_DIR, "wa_store.json");
const SNAPSHOT_FILE = path.join(DATA_DIR, "whatsapp_others.json");
const MEDIA_DIR = path.join(DATA_DIR, "wa_media");
const CLOSED_FILE = path.join(DATA_DIR, "wa_closed.json");

function loadClosedMap() {
  if (fs.existsSync(CLOSED_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CLOSED_FILE, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

function saveClosedMap(map) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CLOSED_FILE, JSON.stringify(map || {}, null, 2), "utf8");
}

function toBuf(v) {
  if (!v) return null;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === "object" && v.type === "Buffer" && Array.isArray(v.data)) return Buffer.from(v.data);
  if (typeof v === "string") {
    try { return Buffer.from(v, "base64"); } catch { return null; }
  }
  return null;
}

function safeMediaId(id) {
  return String(id || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
}

function mimeToExt(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("webp")) return "webp";
  return "jpg";
}

function extractMediaInfo(msg, entryId) {
  const m = unwrapMessage(msg?.message);
  if (!m) return { mediaUrl: "", thumbUrl: "", fileUrl: "", fileName: "", fileSize: 0, mediaDownload: null };
  const safeId = safeMediaId(entryId);
  if (!safeId) return { mediaUrl: "", thumbUrl: "", fileUrl: "", fileName: "", fileSize: 0, mediaDownload: null };

  // Handle documents (Excel, PDF, Word, etc.)
  if (m.documentMessage) {
    const doc = m.documentMessage;
    const fileName = String(doc.fileName || doc.title || "document").trim();
    const mimetype = String(doc.mimetype || "application/octet-stream").trim();
    const fileSize = Number(doc.fileLength) || 0;
    let fileUrl = "";
    let mediaDownload = null;
    if (doc.mediaKey && (doc.directPath || doc.url)) {
      const keyBuf = toBuf(doc.mediaKey);
      if (keyBuf && keyBuf.length > 0) {
        mediaDownload = {
          mediaType: "document",
          mimetype,
          fileName,
          url: doc.url || "",
          directPath: doc.directPath || "",
          mediaKey: keyBuf.toString("base64"),
        };
        fileUrl = `/api/others/wp/media/${safeId}`;
      }
    }
    return { mediaUrl: "", thumbUrl: "", fileUrl, fileName, fileSize, mediaDownload };
  }

  const mediaObj = m.imageMessage || m.stickerMessage || m.videoMessage;
  if (!mediaObj) return { mediaUrl: "", thumbUrl: "", fileUrl: "", fileName: "", fileSize: 0, mediaDownload: null };

  let thumbUrl = "";
  const thumbBuf = toBuf(mediaObj.jpegThumbnail);
  if (thumbBuf && thumbBuf.length > 0) {
    try {
      fs.mkdirSync(MEDIA_DIR, { recursive: true });
      const thumbPath = path.join(MEDIA_DIR, `${safeId}_thumb.jpg`);
      if (!fs.existsSync(thumbPath)) fs.writeFileSync(thumbPath, thumbBuf);
      thumbUrl = `/api/others/wp/media/${safeId}_thumb.jpg`;
    } catch {}
  }

  let mediaUrl = "";
  let mediaDownload = null;
  const mediaType = m.imageMessage ? "image" : (m.stickerMessage ? "sticker" : null);
  if (mediaType && mediaObj.mediaKey && (mediaObj.directPath || mediaObj.url)) {
    const keyBuf = toBuf(mediaObj.mediaKey);
    if (keyBuf && keyBuf.length > 0) {
      mediaDownload = {
        mediaType,
        mimetype: mediaObj.mimetype || (mediaType === "sticker" ? "image/webp" : "image/jpeg"),
        url: mediaObj.url || "",
        directPath: mediaObj.directPath || "",
        mediaKey: keyBuf.toString("base64"),
      };
      mediaUrl = `/api/others/wp/media/${safeId}`;
    }
  }
  return { mediaUrl: mediaUrl || thumbUrl, thumbUrl, fileUrl: "", fileName: "", fileSize: 0, mediaDownload };
}

async function resolveAndGetMediaFile(rawId) {
  const base = path.basename(String(rawId || "")).replace(/[^a-zA-Z0-9_.-]/g, "");
  if (!base) return null;
  fs.mkdirSync(MEDIA_DIR, { recursive: true });

  if (base.endsWith("_thumb.jpg")) {
    const thumbPath = path.join(MEDIA_DIR, base);
    if (fs.existsSync(thumbPath)) return { filePath: thumbPath, mime: "image/jpeg", isDocument: false };
    return null;
  }

  const safeId = safeMediaId(base.replace(/\.(jpg|jpeg|png|webp|doc)$/i, ""));
  if (!safeId) return null;

  // Locate compact mediaDownload metadata in store.chats or store.mentions
  let md = null;
  for (const c of Object.values(store.chats)) {
    if (!Array.isArray(c.messages)) continue;
    const hit = c.messages.find((h) => h.mediaDownload && safeMediaId(h.id) === safeId);
    if (hit) { md = hit.mediaDownload; break; }
  }
  if (!md) {
    const mHit = store.mentions.find((m) => m.mediaDownload && safeMediaId(m.id) === safeId);
    if (mHit) md = mHit.mediaDownload;
  }

  if (md?.mediaType === "document") {
    const docPath = path.join(MEDIA_DIR, `${safeId}.doc`);
    if (fs.existsSync(docPath)) {
      return { filePath: docPath, mime: md.mimetype || "application/octet-stream", fileName: md.fileName || "document", isDocument: true };
    }
  } else {
    for (const [ext, mime] of [["jpg", "image/jpeg"], ["png", "image/png"], ["webp", "image/webp"]]) {
      const p = path.join(MEDIA_DIR, `${safeId}.${ext}`);
      if (fs.existsSync(p)) return { filePath: p, mime, isDocument: false };
    }
  }

  const fallbackThumb = path.join(MEDIA_DIR, `${safeId}_thumb.jpg`);
  if (!md) {
    if (fs.existsSync(fallbackThumb)) return { filePath: fallbackThumb, mime: "image/jpeg", isDocument: false };
    return null;
  }

  try {
    const stream = await downloadContentFromMessage(
      {
        url: md.url || undefined,
        directPath: md.directPath || undefined,
        mediaKey: Buffer.from(md.mediaKey, "base64"),
      },
      md.mediaType
    );
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    if (buf.length > 0) {
      if (md.mediaType === "document") {
        const outPath = path.join(MEDIA_DIR, `${safeId}.doc`);
        fs.writeFileSync(outPath, buf);
        return { filePath: outPath, mime: md.mimetype || "application/octet-stream", fileName: md.fileName || "document", isDocument: true };
      }
      const ext = mimeToExt(md.mimetype);
      const outPath = path.join(MEDIA_DIR, `${safeId}.${ext}`);
      fs.writeFileSync(outPath, buf);
      return { filePath: outPath, mime: md.mimetype || (ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg"), isDocument: false };
    }
  } catch {}

  if (fs.existsSync(fallbackThumb)) return { filePath: fallbackThumb, mime: "image/jpeg", isDocument: false };
  return null;
}

ensurePhonebookLoaded();

let cachedCredsMe = null;

let sock = null;
let status = {
  connected: false,
  connecting: false,
  linked: false,
  qrDataUrl: null,
  me: null,
  lastError: null,
  updatedAt: null,
};
let reconnectTimer = null;
let store = loadStore();

function loadStore() {
  if (fs.existsSync(STORE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
      return {
        chats: parsed.chats || {},
        groupNames: parsed.groupNames || {},
        contactNames: parsed.contactNames || {},
        lidToPhone: parsed.lidToPhone || {},
        phoneToLid: parsed.phoneToLid || {},
        mentions: Array.isArray(parsed.mentions) ? parsed.mentions : [],
        updatedAt: parsed.updatedAt || null,
      };
    } catch {}
  }
  return { chats: {}, groupNames: {}, contactNames: {}, lidToPhone: {}, phoneToLid: {}, mentions: [], updatedAt: null };
}

function recordLidMapping(jidA, jidB) {
  const a = String(jidA || "").trim();
  const b = String(jidB || "").trim();
  if (!a || !b) return;
  let lidDigits = "";
  let phoneDigits = "";
  if (a.endsWith("@lid") && (b.endsWith("@s.whatsapp.net") || b.endsWith("@c.us") || /^\+?\d{8,15}$/.test(b))) {
    lidDigits = normPhone(a);
    phoneDigits = normPhone(b);
  } else if (b.endsWith("@lid") && (a.endsWith("@s.whatsapp.net") || a.endsWith("@c.us") || /^\+?\d{8,15}$/.test(a))) {
    lidDigits = normPhone(b);
    phoneDigits = normPhone(a);
  }
  if (lidDigits && phoneDigits) {
    if (!store.lidToPhone) store.lidToPhone = {};
    if (!store.phoneToLid) store.phoneToLid = {};
    if (store.lidToPhone[lidDigits] !== phoneDigits) {
      store.lidToPhone[lidDigits] = phoneDigits;
      store.phoneToLid[phoneDigits] = lidDigits;
    }
  }
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      store.updatedAt = new Date().toISOString();
      fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), "utf8");
      writeOthersSnapshot();
    } catch {}
  }, 600);
}

function normPhone(jid) {
  return String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}

function isGroupJid(jid) {
  return typeof jid === "string" && jid.endsWith("@g.us");
}

function isDirectJid(jid) {
  return typeof jid === "string" && (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@c.us"));
}

function unwrapMessage(rawMsg) {
  let m = rawMsg;
  for (let i = 0; i < 6 && m; i++) {
    if (m.ephemeralMessage?.message) { m = m.ephemeralMessage.message; continue; }
    if (m.viewOnceMessage?.message) { m = m.viewOnceMessage.message; continue; }
    if (m.viewOnceMessageV2?.message) { m = m.viewOnceMessageV2.message; continue; }
    if (m.viewOnceMessageV2Extension?.message) { m = m.viewOnceMessageV2Extension.message; continue; }
    if (m.documentWithCaptionMessage?.message) { m = m.documentWithCaptionMessage.message; continue; }
    if (m.editedMessage?.message) { m = m.editedMessage.message; continue; }
    break;
  }
  return m;
}

function extractText(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return "";
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return `[Photo] ${m.imageMessage.caption}`;
  if (m.imageMessage) return "[Photo]";
  if (m.videoMessage?.caption) return `[Video] ${m.videoMessage.caption}`;
  if (m.videoMessage) return "[Video]";
  if (m.documentMessage?.fileName) return `[File] ${m.documentMessage.fileName}`;
  if (m.documentMessage) return "[File]";
  if (m.audioMessage) return "[Voice/Audio]";
  if (m.stickerMessage) return "[Sticker]";
  if (m.reactionMessage?.text) return `Reacted ${m.reactionMessage.text}`;
  return "";
}

function extractContextInfo(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return null;
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    null
  );
}

function extractMentionedJids(msg) {
  const ci = extractContextInfo(msg);
  return Array.isArray(ci?.mentionedJid) ? ci.mentionedJid : [];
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

function resolveLidDisplayName(digits) {
  const byLid = store.contactNames[`${digits}@lid`];
  if (byLid) return byLid;
  const byJid = store.contactNames[`${digits}@s.whatsapp.net`];
  if (byJid) return byJid;
  const byPhone = lookupNameByPhone(digits);
  if (byPhone) return byPhone;
  const mappedPhone = (store.lidToPhone || {})[digits];
  if (mappedPhone) {
    const cleanPhone = String(mappedPhone).split("@")[0].split(":")[0].replace(/\D/g, "");
    const mappedName =
      store.contactNames[`${cleanPhone}@s.whatsapp.net`] ||
      store.contactNames[`${cleanPhone}@lid`] ||
      lookupNameByPhone(cleanPhone) ||
      store.chats?.[`${cleanPhone}@s.whatsapp.net`]?.name ||
      "";
    if (mappedName) return mappedName;
    if (cleanPhone) return `+${cleanPhone}`;
  }
  return "";
}

function displayNameFor(jid, fallback = "") {
  if (isGroupJid(jid)) return store.groupNames[jid] || fallback || jid;
  if (String(jid || "").endsWith("@lid")) {
    const digits = String(jid).split("@")[0].split(":")[0].replace(/\D/g, "");
    const mappedPhone = (store.lidToPhone || {})[digits];
    if (mappedPhone) {
      const cleanPhone = String(mappedPhone).split("@")[0].split(":")[0].replace(/\D/g, "");
      const saved =
        store.contactNames[jid] ||
        store.contactNames[`${cleanPhone}@s.whatsapp.net`] ||
        store.contactNames[`${cleanPhone}@lid`] ||
        fallback ||
        "";
      return formatContactDisplay(`${cleanPhone}@s.whatsapp.net`, saved);
    }
  }
  const savedName = store.contactNames[jid] || fallback || "";
  return formatContactDisplay(jid, savedName);
}

function stripGroupIdSuffix(label) {
  return String(label || "").replace(/\s*\(\+?\d{14,22}\)\s*$/g, "").trim();
}

function resolvePersonNameOnly(jid, fallback = "") {
  if (!jid) return stripGroupIdSuffix(fallback);
  const cleanFb = stripGroupIdSuffix(fallback);
  const directName = store.contactNames[jid];
  if (directName) return directName;
  const digits = String(jid).split("@")[0].split(":")[0].replace(/\D/g, "");
  if (digits) {
    const resolved = resolveLidDisplayName(digits);
    if (resolved && !resolved.startsWith("+")) return resolved;
    if (cleanFb) return cleanFb;
    if (resolved) return resolved;
    return `+${digits}`;
  }
  return cleanFb || jid;
}

function formatGroupSender(rawSender, senderJid, groupJid) {
  if (senderJid && !isGroupJid(senderJid)) {
    return resolvePersonNameOnly(senderJid, rawSender) || "Group member";
  }
  const clean = stripGroupIdSuffix(rawSender);
  const gname = String(store.groupNames[groupJid] || "").trim().toLowerCase();
  if (!clean || (gname && clean.toLowerCase() === gname)) return "Group member";
  return clean;
}

function getOwnIdentifiers() {
  if (sock?.user?.id || sock?.user?.lid) {
    return {
      id: sock.user.id || "",
      lid: sock.user.lid || "",
      name: sock.user.name || status.me?.name || cachedCredsMe?.name || "Seum CPSM",
    };
  }
  if (status.me?.id || status.me?.lid) {
    return {
      id: status.me.id || "",
      lid: status.me.lid || "",
      name: status.me.name || cachedCredsMe?.name || "Seum CPSM",
    };
  }
  if (cachedCredsMe) return cachedCredsMe;
  const credsPath = path.join(AUTH_DIR, "creds.json");
  if (fs.existsSync(credsPath)) {
    try {
      const creds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
      if (creds?.me) {
        cachedCredsMe = {
          id: creds.me.id || "",
          lid: creds.me.lid || "",
          name: creds.me.name || "Seum CPSM",
        };
        return cachedCredsMe;
      }
    } catch {}
  }
  return { id: "", lid: "", name: "Seum CPSM" };
}

function getOwnNumericIds() {
  const own = getOwnIdentifiers();
  return {
    myPhone: normPhone(own.id),
    myLid: String(own.lid || "").split("@")[0].split(":")[0].replace(/\D/g, ""),
    ownLabel: own.name || "Seum CPSM",
  };
}

function hasDirectTagInText(text) {
  const { myPhone, myLid } = getOwnNumericIds();
  const lower = String(text || "").toLowerCase();
  if (myPhone && lower.includes("@" + myPhone)) return true;
  if (myLid && lower.includes("@" + myLid)) return true;
  if (lower.includes("@seum") || lower.includes("@16271")) return true;
  return false;
}

function formatMentionTokens(text) {
  const raw = String(text || "");
  if (!raw || !raw.includes("@")) return raw;
  const { myPhone, myLid, ownLabel } = getOwnNumericIds();
  return raw.replace(/@(\d{8,16})\b/g, (match, digits) => {
    if ((myLid && digits === myLid) || (myPhone && digits === myPhone)) {
      return `@${ownLabel}`;
    }
    const resolved = resolveLidDisplayName(digits);
    if (resolved) return `@${resolved}`;
    return match;
  });
}

async function resolveGroupName(jid) {
  if (!sock || !isGroupJid(jid)) return;
  if (store.groupNames[jid]) return;
  try {
    const meta = await sock.groupMetadata(jid);
    if (meta?.subject) {
      store.groupNames[jid] = meta.subject;
      scheduleSave();
    }
  } catch {}
}

function isMessageMentioningMe(msg, text) {
  if (msg?.key?.fromMe) return false;
  const { myPhone, myLid } = getOwnNumericIds();
  const ci = extractContextInfo(msg);
  const mentioned = Array.isArray(ci?.mentionedJid) ? ci.mentionedJid : [];
  if (mentioned.some((j) => {
    const p = normPhone(j);
    const l = String(j || "").split("@")[0].split(":")[0].replace(/\D/g, "");
    return (myPhone && p === myPhone) || (myLid && l === myLid);
  })) return true;
  return hasDirectTagInText(text);
}

function ingestMessage(msg) {
  const jid = msg?.key?.remoteJid;
  if (!jid || jid === "status@broadcast" || jid.endsWith("@newsletter") || jid.endsWith("@broadcast")) return;
  if (!isGroupJid(jid) && !isDirectJid(jid)) return;

  const text = extractText(msg);
  if (!text) return;
  const ts = Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000);
  const fromMe = !!msg.key.fromMe;
  const pushName = (msg.pushName || "").trim();
  const rawParticipant = fromMe ? "" : (
    msg.key.participant ||
    msg.participant ||
    msg.key.participantPn ||
    msg.key.senderPn ||
    msg.participantPn ||
    msg.senderPn ||
    ""
  );
  const participantAlt = fromMe ? "" : (
    msg.key.participantAlt ||
    msg.participantAlt ||
    msg.key.participantPn ||
    msg.key.senderPn ||
    ""
  );
  if (rawParticipant && participantAlt && rawParticipant !== participantAlt) {
    recordLidMapping(rawParticipant, participantAlt);
  }
  const participantJid = (rawParticipant && !isGroupJid(rawParticipant)) ? rawParticipant : "";
  const validAlt = (participantAlt && !isGroupJid(participantAlt)) ? participantAlt : "";
  const senderJid = fromMe ? "" : (participantJid || validAlt || jid);

  const ci = extractContextInfo(msg);
  const mentionedJids = Array.isArray(ci?.mentionedJid) ? ci.mentionedJid : [];
  const quotedStanzaId = ci?.stanzaId ? String(ci.stanzaId) : "";
  const quotedParticipant = ci?.participant ? String(ci.participant) : "";

  if (!fromMe && isDirectJid(jid) && pushName && !store.contactNames[jid]) {
    store.contactNames[jid] = pushName;
  }
  if (!fromMe && isGroupJid(jid) && participantJid && pushName && !store.contactNames[participantJid]) {
    store.contactNames[participantJid] = pushName;
  }

  // Track conversation history (up to 60 most recent messages per chat)
  const prev = store.chats[jid];
  const historyList = Array.isArray(prev?.messages)
    ? [...prev.messages]
    : (prev?.lastText ? [{
        id: `legacy-${prev.ts || 0}`,
        fromMe: !!prev.fromMe,
        sender: prev.fromMe ? "You" : displayNameFor(jid, prev.senderName),
        text: prev.lastText,
        ts: prev.ts || 0,
      }] : []);

  const entryId = msg.key.id || `${ts}-${text.slice(0, 20)}`;
  const media = extractMediaInfo(msg, entryId);
  const existingIdx = historyList.findIndex((h) => h.id === entryId);
  const isRealId = !String(entryId).startsWith("legacy-") && !String(entryId).startsWith("last-");
  if (isRealId) {
    // Replace any synthetic legacy placeholder matching same timestamp (±2s) or identical text
    const cleanTxt = text.slice(0, 4000).trim();
    for (let li = historyList.length - 1; li >= 0; li--) {
      const h = historyList[li];
      if (!String(h.id || "").startsWith("legacy-")) continue;
      if (Math.abs((Number(h.ts) || 0) - ts) <= 2 || (cleanTxt && String(h.text || "").trim() === cleanTxt)) {
        historyList.splice(li, 1);
      }
    }
  }
  const refIdx = historyList.findIndex((h) => h.id === entryId);
  if (refIdx === -1) {
    historyList.push({
      id: entryId,
      fromMe,
      sender: fromMe ? "You" : (isGroupJid(jid) ? formatGroupSender(pushName, senderJid, jid) : displayNameFor(senderJid, store.contactNames[senderJid] || pushName)),
      senderJid: fromMe ? "" : senderJid,
      ...(participantAlt ? { senderAlt: participantAlt } : {}),
      ...(mentionedJids.length ? { mentionedJids } : {}),
      ...(quotedStanzaId ? { quotedStanzaId } : {}),
      ...(quotedParticipant ? { quotedParticipant } : {}),
      text: text.slice(0, 4000),
      ts,
      ...(media.mediaUrl ? { mediaUrl: media.mediaUrl } : {}),
      ...(media.thumbUrl ? { thumbUrl: media.thumbUrl } : {}),
      ...(media.fileUrl ? { fileUrl: media.fileUrl, fileName: media.fileName, fileSize: media.fileSize } : {}),
      ...(media.mediaDownload ? { mediaDownload: media.mediaDownload } : {}),
    });
    historyList.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  } else {
    if (mentionedJids.length && !historyList[refIdx].mentionedJids) {
      historyList[refIdx].mentionedJids = mentionedJids;
    }
    if (quotedStanzaId && !historyList[refIdx].quotedStanzaId) {
      historyList[refIdx].quotedStanzaId = quotedStanzaId;
      historyList[refIdx].quotedParticipant = quotedParticipant;
    }
    if (!fromMe && senderJid && !isGroupJid(senderJid) && (!historyList[refIdx].senderJid || isGroupJid(historyList[refIdx].senderJid))) {
      historyList[refIdx].senderJid = senderJid;
      historyList[refIdx].sender = isGroupJid(jid)
        ? formatGroupSender(pushName, senderJid, jid)
        : displayNameFor(senderJid, store.contactNames[senderJid] || pushName);
      if (participantAlt) historyList[refIdx].senderAlt = participantAlt;
    } else if (!fromMe && senderJid && !historyList[refIdx].senderJid) {
      historyList[refIdx].senderJid = senderJid;
    }
    if (media.fileUrl && !historyList[refIdx].fileUrl) {
      historyList[refIdx].fileUrl = media.fileUrl;
      historyList[refIdx].fileName = media.fileName;
      historyList[refIdx].fileSize = media.fileSize;
    }
    if (media.mediaUrl && !historyList[refIdx].mediaUrl) {
      historyList[refIdx].mediaUrl = media.mediaUrl;
      if (media.thumbUrl) historyList[refIdx].thumbUrl = media.thumbUrl;
    }
    if (media.mediaDownload && !historyList[refIdx].mediaDownload) {
      historyList[refIdx].mediaDownload = media.mediaDownload;
    }
  }
  const trimmedHistory = historyList.slice(-80);

  if (!prev || ts >= (prev.ts || 0)) {
    store.chats[jid] = {
      jid,
      isGroup: isGroupJid(jid),
      lastText: text.slice(0, 4000),
      fromMe,
      ts,
      unread: fromMe ? false : (prev ? prev.unread : true),
      senderName: fromMe ? "You" : (pushName || displayNameFor(senderJid)),
      ...(media.mediaUrl ? { lastMediaUrl: media.mediaUrl } : {}),
      ...(media.thumbUrl ? { lastThumbUrl: media.thumbUrl } : {}),
      ...(media.fileUrl ? { lastFileUrl: media.fileUrl, lastFileName: media.fileName, lastFileSize: media.fileSize } : {}),
      messages: trimmedHistory,
    };
  } else {
    store.chats[jid].messages = trimmedHistory;
  }

  if (isGroupJid(jid)) {
    resolveGroupName(jid);
    if (isMessageMentioningMe(msg, text)) {
      const mid = msg.key.id || `${jid}-${ts}`;
      if (!store.mentions.some((m) => m.id === mid)) {
        const sJid = msg.key.participant || "";
        const mMedia = extractMediaInfo(msg, mid);
        store.mentions.push({
          id: mid,
          groupJid: jid,
          senderJid: sJid,
          senderName: pushName || (sJid ? (store.contactNames[sJid] || "") : "") || "Member",
          text: text.slice(0, 4000),
          ts,
          unread: true,
          replied: false,
          directTag: true,
          ...(mMedia.mediaUrl ? { mediaUrl: mMedia.mediaUrl } : {}),
          ...(mMedia.thumbUrl ? { thumbUrl: mMedia.thumbUrl } : {}),
          ...(mMedia.mediaDownload ? { mediaDownload: mMedia.mediaDownload } : {}),
        });
        store.mentions.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        if (store.mentions.length > 150) store.mentions = store.mentions.slice(0, 150);
      }
    }
  }
  scheduleSave();
}

function formatChatHistory(chat, taggedMsgId = "") {
  if (!chat) return [];
  if (Array.isArray(chat.messages) && chat.messages.length) {
    return chat.messages.map((h) => {
      const hid = String(h.id || "");
      return {
        id: hid,
        fromMe: !!h.fromMe,
        sender: h.fromMe ? "You" : (chat.isGroup ? formatGroupSender(h.sender, h.senderJid, chat.jid) : displayNameFor(chat.jid, h.sender)),
        text: formatMentionTokens(h.text || ""),
        time: formatTime(h.ts),
        ts: h.ts || 0,
        mediaUrl: h.mediaUrl || "",
        thumbUrl: h.thumbUrl || "",
        fileUrl: h.fileUrl || "",
        fileName: h.fileName || "",
        fileSize: Number(h.fileSize) || 0,
        isTagged: !!(taggedMsgId && hid === taggedMsgId),
        isLegacy: hid.startsWith("legacy-") || hid.startsWith("last-"),
        hasRealKey: !!hid && !hid.startsWith("legacy-") && !hid.startsWith("last-"),
      };
    });
  }
  if (!chat.lastText) return [];
  return [{
    id: `last-${chat.ts || 0}`,
    fromMe: !!chat.fromMe,
    sender: chat.fromMe ? "You" : displayNameFor(chat.jid, chat.senderName),
    text: formatMentionTokens(chat.lastText),
    time: formatTime(chat.ts),
    ts: chat.ts || 0,
    mediaUrl: chat.lastMediaUrl || "",
    thumbUrl: chat.lastThumbUrl || "",
    isTagged: false,
    hasRealKey: false,
  }];
}

function buildOthersSnapshot() {
  ensurePhonebookLoaded();
  const closedMap = loadClosedMap();
  const beforeCutoff = Number(closedMap["__beforeCutoff"]) || 0;
  const { myPhone, myLid } = getOwnNumericIds();

  // Stream 1: ONLY real @g.us group messages that genuinely @tagged me (from both store.mentions and store.chats history)
  const seenMentionKeys = new Set();
  const resolvedMentions = [];

  for (const m of store.mentions) {
    const grpChat = store.chats[m.groupJid];
    const fullHit = Array.isArray(grpChat?.messages)
      ? grpChat.messages.find((h) => h.id === m.id)
      : null;
    const fullText = (fullHit && String(fullHit.text || "").length > String(m.text || "").length)
      ? fullHit.text
      : (m.text || "");
    const mTs = (Number(m.ts) || 0) > 1e12 ? Math.floor(Number(m.ts) / 1000) : (Number(m.ts) || 0);
    if (closedMap["m:" + m.id]) continue;
    if (beforeCutoff && mTs > 0 && mTs < beforeCutoff) continue;
    if (!(m.directTag === true || hasDirectTagInText(fullText))) continue;
    seenMentionKeys.add(m.id);
    seenMentionKeys.add(`${m.groupJid}|${mTs}`);
    resolvedMentions.push({ m, grpChat, fullText });
  }

  for (const grpChat of Object.values(store.chats || {})) {
    if (!grpChat || !isGroupJid(grpChat.jid) || !Array.isArray(grpChat.messages)) continue;
    for (const h of grpChat.messages) {
      if (!h || h.fromMe || !h.text) continue;
      const hId = String(h.id || "");
      const hTs = (Number(h.ts) || 0) > 1e12 ? Math.floor(Number(h.ts) / 1000) : (Number(h.ts) || 0);
      if (closedMap["m:" + hId]) continue;
      if (beforeCutoff && hTs > 0 && hTs < beforeCutoff) continue;
      if (seenMentionKeys.has(hId) || seenMentionKeys.has(`${grpChat.jid}|${hTs}`)) continue;
      const taggedViaJid = Array.isArray(h.mentionedJids) && h.mentionedJids.some((j) => {
        const d = normPhone(j);
        return (myPhone && d === myPhone) || (myLid && d === myLid);
      });
      if (!taggedViaJid && !hasDirectTagInText(h.text)) continue;
      seenMentionKeys.add(hId);
      seenMentionKeys.add(`${grpChat.jid}|${hTs}`);
      resolvedMentions.push({
        m: {
          id: hId,
          groupJid: grpChat.jid,
          senderJid: h.senderJid || "",
          senderName: h.sender || "Member",
          text: h.text,
          ts: hTs,
          unread: !!grpChat.unread,
          replied: false,
          directTag: true,
          mediaUrl: h.mediaUrl || "",
          thumbUrl: h.thumbUrl || "",
        },
        grpChat,
        fullText: h.text,
      });
    }
  }

  resolvedMentions.sort((a, b) => (b.m.ts || 0) - (a.m.ts || 0));

  const tagItems = resolvedMentions.slice(0, 50).map(({ m, grpChat, fullText }) => {
    const resolvedSender = formatGroupSender(m.senderName, m.senderJid, m.groupJid);
    const displayText = formatMentionTokens(fullText);
    const history = formatChatHistory(grpChat, m.id);
    if (!history.some((h) => h.id === m.id)) {
      history.unshift({
        id: m.id,
        fromMe: false,
        sender: resolvedSender,
        text: displayText,
        time: formatTime(m.ts),
        ts: m.ts || 0,
        mediaUrl: m.mediaUrl || "",
        thumbUrl: m.thumbUrl || "",
        fileUrl: m.fileUrl || "",
        fileName: m.fileName || "",
        fileSize: Number(m.fileSize) || 0,
        isTagged: true,
        hasRealKey: true,
      });
    }
    return {
      id: `bailey-m-${m.id}`,
      msgId: m.id,
      groupJid: m.groupJid,
      group: store.groupNames[m.groupJid] || m.groupJid,
      sender: resolvedSender,
      text: displayText,
      time: formatTime(m.ts),
      hoursAgo: hoursAgoFromTs(m.ts),
      unread: !!m.unread,
      replied: !!m.replied,
      replies: [],
      mediaUrl: m.mediaUrl || "",
      thumbUrl: m.thumbUrl || "",
      history,
    };
  });

  // Stream 2: ONLY real @s.whatsapp.net 1:1 chats where the LAST message was NOT from me
  const allDirectUnreplied = Object.values(store.chats)
    .filter((c) => {
      if (c.isGroup || !isDirectJid(c.jid) || c.fromMe) return false;
      const closedTs = closedMap[c.jid];
      if (closedTs && (c.ts || 0) <= closedTs) return false;
      return true;
    })
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));

  const directUnreplied = allDirectUnreplied
    .slice(0, 60)
    .map((c) => ({
      id: `bailey-d-${normPhone(c.jid) || c.jid}`,
      jid: c.jid,
      group: "Direct",
      sender: displayNameFor(c.jid, store.contactNames[c.jid] || c.senderName),
      text: formatMentionTokens(c.lastText || ""),
      time: formatTime(c.ts),
      hoursAgo: hoursAgoFromTs(c.ts),
      unread: !!c.unread,
      replied: false,
      replies: [],
      mediaUrl: c.lastMediaUrl || "",
      thumbUrl: c.lastThumbUrl || "",
      fileUrl: c.lastFileUrl || "",
      fileName: c.lastFileName || "",
      fileSize: Number(c.lastFileSize) || 0,
      hasLegacyGap: Array.isArray(c.messages) && c.messages.some((m) => String(m.id || "").startsWith("legacy-")),
      canLoadOlder: Array.isArray(c.messages) && c.messages.some((m) => m.id && !String(m.id).startsWith("legacy-") && !String(m.id).startsWith("last-")),
      history: formatChatHistory(c),
    }));

  return {
    updatedAt: store.updatedAt || new Date().toISOString(),
    source: "Baileys WhatsApp Engine (100% Exact JID)",
    engine: "baileys",
    linked: hasBaileysAuth(),
    connected: status.connected,
    totalChatsScanned: Object.keys(store.chats).length,
    counts: {
      taggedMe: resolvedMentions.length,
      unreplied: allDirectUnreplied.length,
      total: resolvedMentions.length + allDirectUnreplied.length,
    },
    streams: [
      {
        id: "oth-tag",
        kind: "wp-tag",
        title: "Only Tag in WhatsApp (Groups)",
        subtitle: "Exact @mentions in WhatsApp groups (@g.us)",
        badgeLabel: "WP GROUP TAG",
        badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
        totalCount: resolvedMentions.length,
        items: tagItems,
      },
      {
        id: "oth-1to1",
        kind: "wp-1to1",
        title: "One-to-One WhatsApp",
        subtitle: "Exact 1:1 direct chats (@s.whatsapp.net) awaiting reply",
        badgeLabel: "WP 1:1",
        badgeClass: "bg-teal-50 text-teal-700 border-teal-200",
        totalCount: allDirectUnreplied.length,
        items: directUnreplied,
      },
    ],
  };
}

function getChatForPhone(phoneRaw) {
  ensurePhonebookLoaded();
  const digits = String(phoneRaw || "").replace(/\D/g, "");
  if (digits.length < 8) return [];
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  const out = [];

  for (const c of Object.values(store.chats)) {
    if (c.isGroup || !isDirectJid(c.jid)) continue;
    const p = normPhone(c.jid);
    if (p && p.endsWith(last10)) {
      out.push({
        id: `tt-wp-${p}`,
        source: "1:1 Chat",
        text: formatMentionTokens(c.lastText || ""),
        time: formatTime(c.ts),
        hoursAgo: hoursAgoFromTs(c.ts),
        done: !!c.fromMe,
        unread: !!c.unread && !c.fromMe,
        replies: [],
        mediaUrl: c.lastMediaUrl || "",
        thumbUrl: c.lastThumbUrl || "",
        history: formatChatHistory(c),
        ts: c.ts || 0,
      });
    }
  }

  for (const m of store.mentions) {
    const mp = normPhone(m.senderJid);
    if (mp && mp.endsWith(last10)) {
      out.push({
        id: `tt-wpm-${m.id}`,
        source: store.groupNames[m.groupJid] || "Group Mention",
        text: formatMentionTokens(m.text || ""),
        time: formatTime(m.ts),
        hoursAgo: hoursAgoFromTs(m.ts),
        done: !!m.replied,
        unread: !!m.unread,
        replies: [],
        history: formatChatHistory(store.chats[m.groupJid], m.id),
        ts: m.ts || 0,
      });
    }
  }

  return out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

function writeOthersSnapshot() {
  const snap = buildOthersSnapshot();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snap, null, 2), "utf8");
  return snap;
}

function hasBaileysAuth() {
  return fs.existsSync(AUTH_DIR) && fs.existsSync(path.join(AUTH_DIR, "creds.json"));
}

async function startWaConnection() {
  if (status.connecting || (sock && status.connected)) {
    return getWaStatus();
  }
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

  status.connecting = true;
  status.lastError = null;
  status.qrDataUrl = null;
  fs.mkdirSync(AUTH_DIR, { recursive: true });

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch {}

    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: ["Unified Portal", "Chrome", "1.0.0"],
      syncFullHistory: true,
      markOnlineOnConnect: false,
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        try {
          status.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 240 });
          status.connecting = true;
          status.connected = false;
        } catch {}
      }
      if (connection === "open") {
        status.connected = true;
        status.connecting = false;
        status.linked = true;
        status.qrDataUrl = null;
        status.lastError = null;
        status.me = sock.user ? { id: sock.user.id, lid: sock.user.lid || "", name: sock.user.name || "" } : null;
        cachedCredsMe = status.me;
        status.updatedAt = new Date().toISOString();
        // Pull participating group subjects & LID->phone mappings
        await refreshGroupParticipantMaps();
        writeOthersSnapshot();
      } else if (connection === "close") {
        status.connected = false;
        status.connecting = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        status.linked = !loggedOut && hasBaileysAuth();
        status.lastError = loggedOut ? "Logged out from phone — scan QR again." : (lastDisconnect?.error?.message || "Connection closed.");
        sock = null;
        if (!loggedOut && hasBaileysAuth()) {
          reconnectTimer = setTimeout(() => startWaConnection().catch(() => {}), 5000);
        }
      }
    });

    sock.ev.on("contacts.upsert", (contacts) => {
      for (const c of contacts || []) {
        const name = (c.name || c.notify || c.verifiedName || "").trim();
        if (c.id && name) store.contactNames[c.id] = name;
        if (c.id && c.lid) recordLidMapping(c.id, c.lid);
        if (c.id && c.phoneNumber) recordLidMapping(c.id, c.phoneNumber);
      }
      scheduleSave();
    });

    sock.ev.on("contacts.update", (contacts) => {
      for (const c of contacts || []) {
        const name = (c.name || c.notify || c.verifiedName || "").trim();
        if (c.id && name) store.contactNames[c.id] = name;
        if (c.id && c.lid) recordLidMapping(c.id, c.lid);
        if (c.id && c.phoneNumber) recordLidMapping(c.id, c.phoneNumber);
      }
      scheduleSave();
    });

    sock.ev.on("chats.upsert", (chats) => {
      for (const ch of chats || []) {
        const jid = ch?.id;
        if (!jid || jid === "status@broadcast" || jid.endsWith("@newsletter") || jid.endsWith("@broadcast")) continue;
        if (!isGroupJid(jid) && !isDirectJid(jid)) continue;
        if (ch.name && isGroupJid(jid) && !store.groupNames[jid]) store.groupNames[jid] = ch.name;
        if (ch.name && isDirectJid(jid) && !store.contactNames[jid]) store.contactNames[jid] = ch.name;
        const ts = Number(ch.conversationTimestamp) || 0;
        const unread = (ch.unreadCount || 0) > 0;
        if (isDirectJid(jid) && unread && !store.chats[jid]) {
          store.chats[jid] = {
            jid,
            isGroup: false,
            lastText: "(unread message — open WhatsApp for earlier history)",
            fromMe: false,
            ts,
            unread: true,
            senderName: displayNameFor(jid, ch.name || ""),
          };
        } else if (store.chats[jid] && typeof ch.unreadCount === "number") {
          store.chats[jid].unread = ch.unreadCount > 0;
        }
      }
      scheduleSave();
    });

    sock.ev.on("chats.update", (updates) => {
      for (const u of updates || []) {
        const jid = u?.id;
        if (!jid || !store.chats[jid]) continue;
        if (typeof u.unreadCount === "number") store.chats[jid].unread = u.unreadCount > 0;
        if (u.conversationTimestamp) {
          const ts = Number(u.conversationTimestamp);
          if (ts > (store.chats[jid].ts || 0)) store.chats[jid].ts = ts;
        }
      }
      scheduleSave();
    });

    sock.ev.on("messaging-history.set", ({ chats, contacts, messages }) => {
      for (const c of contacts || []) {
        const name = (c.name || c.notify || c.verifiedName || "").trim();
        if (c.id && name) store.contactNames[c.id] = name;
        if (c.id && c.lid) recordLidMapping(c.id, c.lid);
        if (c.id && c.phoneNumber) recordLidMapping(c.id, c.phoneNumber);
      }
      for (const ch of chats || []) {
        const jid = ch?.id;
        if (jid && ch.name) {
          if (isGroupJid(jid) && !store.groupNames[jid]) store.groupNames[jid] = ch.name;
          if (isDirectJid(jid) && !store.contactNames[jid]) store.contactNames[jid] = ch.name;
        }
      }
      for (const msg of messages || []) ingestMessage(msg);
      scheduleSave();
    });

    sock.ev.on("messages.upsert", ({ messages }) => {
      for (const msg of messages || []) ingestMessage(msg);
    });

    return getWaStatus();
  } catch (err) {
    status.connecting = false;
    status.lastError = err.message || "Failed to start Baileys socket.";
    return getWaStatus();
  }
}

function getWaStatus() {
  return {
    ok: true,
    engine: "baileys",
    linked: hasBaileysAuth(),
    connected: status.connected,
    connecting: status.connecting,
    qrDataUrl: status.qrDataUrl,
    me: status.me,
    lastError: status.lastError,
    totalChats: Object.keys(store.chats).length,
    totalGroups: Object.keys(store.groupNames).length,
    totalMentions: store.mentions.length,
    updatedAt: store.updatedAt,
  };
}

async function logoutWa() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (sock) {
    try { await sock.logout(); } catch {}
    try { sock.end(); } catch {}
    sock = null;
  }
  if (fs.existsSync(AUTH_DIR)) {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  }
  store = { chats: {}, groupNames: {}, contactNames: {}, lidToPhone: {}, phoneToLid: {}, mentions: [], updatedAt: new Date().toISOString() };
  cachedCredsMe = null;
  status = { connected: false, connecting: false, linked: false, qrDataUrl: null, me: null, lastError: null, updatedAt: store.updatedAt };
  writeOthersSnapshot();
  return getWaStatus();
}

function closeWpItem(itemId) {
  const id = String(itemId || "").trim();
  if (!id) return { ok: false, error: "Missing itemId." };
  const closedMap = loadClosedMap();
  const nowSec = Math.floor(Date.now() / 1000);

  if (id.startsWith("bailey-d-")) {
    const chat = Object.values(store.chats).find(
      (c) => `bailey-d-${normPhone(c.jid) || c.jid}` === id
    );
    if (chat) {
      closedMap[chat.jid] = Math.max(chat.ts || 0, nowSec);
      chat.unread = false;
      saveClosedMap(closedMap);
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        store.updatedAt = new Date().toISOString();
        fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), "utf8");
      } catch {}
    } else {
      const key = id.slice("bailey-d-".length);
      closedMap[key.includes("@") ? key : `${key}@s.whatsapp.net`] = nowSec;
      saveClosedMap(closedMap);
    }
    return { ok: true, ...writeOthersSnapshot() };
  }

  if (id.startsWith("bailey-m-")) {
    const rawId = id.slice("bailey-m-".length);
    closedMap["m:" + rawId] = nowSec;
    saveClosedMap(closedMap);
    return { ok: true, ...writeOthersSnapshot() };
  }

  return { ok: false, error: "Unsupported item id." };
}

async function loadEarlierHistory(itemId) {
  const id = String(itemId || "").trim();
  let jid = "";
  if (id.startsWith("bailey-d-")) {
    const chat = Object.values(store.chats).find(
      (c) => `bailey-d-${normPhone(c.jid) || c.jid}` === id
    );
    if (chat) jid = chat.jid;
  } else if (id.startsWith("bailey-m-")) {
    const rawId = id.slice("bailey-m-".length);
    const mention = store.mentions.find((m) => m.id === rawId);
    if (mention) jid = mention.groupJid;
  }

  if (!sock || !status.connected) {
    return { ok: false, error: "WhatsApp is not connected." };
  }
  const chat = jid ? store.chats[jid] : null;
  const realMsgs = Array.isArray(chat?.messages)
    ? chat.messages
        .filter((h) => h.id && !String(h.id).startsWith("legacy-") && !String(h.id).startsWith("last-"))
        .sort((a, b) => (a.ts || 0) - (b.ts || 0))
    : [];
  const oldest = realMsgs[0];
  if (!jid || !oldest) {
    return {
      ok: false,
      needsRelink: true,
      error: "This older chat was cached before full history tracking. Click Disconnect -> Link WhatsApp (QR) in Settings once to pull 4–30 previous messages and photos for all chats (your closed list is preserved).",
    };
  }

  try {
    await sock.fetchMessageHistory(
      20,
      { remoteJid: jid, fromMe: !!oldest.fromMe, id: oldest.id },
      (oldest.ts || Math.floor(Date.now() / 1000)) * 1000
    );
    await new Promise((r) => setTimeout(r, 2500));
    const loadedCount = (store.chats[jid]?.messages || []).length;
    return { ok: true, loadedCount, ...writeOthersSnapshot() };
  } catch (err) {
    return { ok: false, error: err.message || "Failed to request earlier history from WhatsApp." };
  }
}

async function refreshGroupParticipantMaps() {
  if (!sock || !status.connected) {
    return { ok: false, groups: Object.keys(store.groupNames || {}).length, lidMappings: Object.keys(store.lidToPhone || {}).length };
  }
  try {
    const groups = await Promise.race([
      sock.groupFetchAllParticipating(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000)),
    ]);
    let groupCount = 0;
    for (const [jid, meta] of Object.entries(groups || {})) {
      groupCount++;
      if (meta?.subject) store.groupNames[jid] = meta.subject;
      if (Array.isArray(meta?.participants)) {
        for (const p of meta.participants) {
          if (p.id && p.lid) recordLidMapping(p.id, p.lid);
          if (p.id && p.jid) recordLidMapping(p.id, p.jid);
          if (p.id && p.phoneNumber) recordLidMapping(p.id, p.phoneNumber);
          if (p.lid && p.phoneNumber) recordLidMapping(p.lid, p.phoneNumber);
          if (p.lid && p.jid) recordLidMapping(p.lid, p.jid);
          const nm = (p.notify || p.name || "").trim();
          if (p.id && nm && !store.contactNames[p.id]) store.contactNames[p.id] = nm;
        }
      }
    }
    scheduleSave();
    return { ok: true, groups: groupCount, lidMappings: Object.keys(store.lidToPhone || {}).length };
  } catch {
    return { ok: false, groups: Object.keys(store.groupNames || {}).length, lidMappings: Object.keys(store.lidToPhone || {}).length };
  }
}

function getStoreSnapshot() {
  return store;
}

function closeWpBefore(cutoffSecRaw) {
  const cutoffSec = Number(cutoffSecRaw) > 1e12
    ? Math.floor(Number(cutoffSecRaw) / 1000)
    : Number(cutoffSecRaw);
  if (!Number.isFinite(cutoffSec) || cutoffSec <= 0) {
    return { ok: false, error: "Invalid cutoff date/timestamp." };
  }
  const closedMap = loadClosedMap();
  const nowSec = Math.floor(Date.now() / 1000);
  closedMap["__beforeCutoff"] = Math.max(Number(closedMap["__beforeCutoff"]) || 0, cutoffSec);
  let closedMentions = 0;
  let closedDirect = 0;

  for (const m of (store.mentions || [])) {
    const mTs = (Number(m.ts) || 0) > 1e12 ? Math.floor(Number(m.ts) / 1000) : (Number(m.ts) || 0);
    if (mTs < cutoffSec && !closedMap["m:" + m.id]) {
      closedMap["m:" + m.id] = Math.max(mTs, nowSec);
      m.unread = false;
      closedMentions++;
    }
  }

  const { myPhone, myLid } = getOwnNumericIds();
  for (const grpChat of Object.values(store.chats || {})) {
    if (!grpChat || !isGroupJid(grpChat.jid) || !Array.isArray(grpChat.messages)) continue;
    for (const h of grpChat.messages) {
      if (!h || h.fromMe || !h.text) continue;
      const hTs = (Number(h.ts) || 0) > 1e12 ? Math.floor(Number(h.ts) / 1000) : (Number(h.ts) || 0);
      if (hTs >= cutoffSec || closedMap["m:" + h.id]) continue;
      const taggedViaJid = Array.isArray(h.mentionedJids) && h.mentionedJids.some((j) => {
        const d = normPhone(j);
        return (myPhone && d === myPhone) || (myLid && d === myLid);
      });
      if (taggedViaJid || hasDirectTagInText(h.text)) {
        closedMap["m:" + h.id] = Math.max(hTs, nowSec);
        closedMentions++;
      }
    }
  }

  for (const c of Object.values(store.chats || {})) {
    if (c.isGroup || !isDirectJid(c.jid) || c.fromMe) continue;
    const cTs = (Number(c.ts) || 0) > 1e12 ? Math.floor(Number(c.ts) / 1000) : (Number(c.ts) || 0);
    if (cTs < cutoffSec) {
      const prev = closedMap[c.jid] || 0;
      if (!prev || cTs > prev) {
        closedMap[c.jid] = Math.max(cTs, nowSec);
        closedDirect++;
      }
      c.unread = false;
    }
  }

  saveClosedMap(closedMap);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    store.updatedAt = new Date().toISOString();
    fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), "utf8");
  } catch {}
  return {
    ok: true,
    closedMentions,
    closedDirect,
    totalClosed: closedMentions + closedDirect,
    ...writeOthersSnapshot(),
  };
}

function refreshOthersSnapshotNow() {
  return { ok: true, ...writeOthersSnapshot() };
}

function normalizeWaTargetJid(jidOrPhone) {
  let target = String(jidOrPhone || "").trim();
  if (!target) throw new Error("Missing WhatsApp recipient JID or phone number.");
  if (target.includes("@")) return target;
  let digits = target.replace(/\D/g, "");
  if (!digits) throw new Error("Invalid WhatsApp phone number.");
  // Fix common Bangladesh missing-zero typos: +881XXXXXXXXX (12 digits) -> 8801XXXXXXXXX (13 digits)
  if (digits.length === 12 && digits.startsWith("881")) digits = "880" + digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("01")) digits = "88" + digits;
  else if (digits.length === 10 && digits.startsWith("1")) digits = "880" + digits;
  return `${digits}@s.whatsapp.net`;
}

function getWaTargetCandidates(jidOrPhone) {
  const target = normalizeWaTargetJid(jidOrPhone);
  const candidates = [target];
  if (target.endsWith("@s.whatsapp.net")) {
    const pn = normPhone(target);
    for (const [lid, mappedPn] of Object.entries(store.lidToPhone || {})) {
      if (normPhone(mappedPn) === pn && lid && /^\d+$/.test(lid)) {
        candidates.push(`${lid}@lid`);
        break;
      }
    }
  }
  return { target, candidates };
}

async function sendWaText(jidOrPhone, text) {
  const cleanText = String(text || "").trim();
  if (!cleanText) throw new Error("Message text is empty.");
  if (!sock || !status.connected) {
    throw new Error("WhatsApp (Baileys) is not connected right now.");
  }
  const { target, candidates } = getWaTargetCandidates(jidOrPhone);
  let sent = null;
  let lastErr = null;
  for (const cand of candidates) {
    try {
      sent = await sock.sendMessage(cand, { text: cleanText });
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!sent) throw lastErr || new Error("WhatsApp send failed.");
  const tsSec = Math.floor(Date.now() / 1000);
  try {
    if (!store.chats) store.chats = {};
    if (!store.chats[target]) {
      store.chats[target] = {
        jid: target,
        isGroup: target.endsWith("@g.us"),
        name: (store.groupNames || {})[target] || (store.contactNames || {})[target] || target.split("@")[0],
        messages: [],
      };
    }
    const msgObj = {
      id: sent?.key?.id || `local-${Date.now()}`,
      fromMe: true,
      sender: "You",
      text: cleanText,
      ts: tsSec,
    };
    const arr = Array.isArray(store.chats[target].messages) ? store.chats[target].messages : [];
    arr.push(msgObj);
    store.chats[target].messages = arr.slice(-80);
    store.chats[target].lastMessage = cleanText;
    store.chats[target].ts = tsSec;
    store.chats[target].unread = false;
    store.updatedAt = new Date().toISOString();
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), "utf8");
    writeOthersSnapshot();
  } catch {}
  return {
    ok: true,
    jid: target,
    messageId: sent?.key?.id || "",
    text: cleanText,
    ts: tsSec,
  };
}

async function sendWaImage(jidOrPhone, imageBase64, caption = "") {
  if (!sock || !status.connected) {
    throw new Error("WhatsApp (Baileys) is not connected right now.");
  }
  const { target, candidates: targetCandidates } = getWaTargetCandidates(jidOrPhone);
  const rawStr = String(imageBase64 || "").trim();
  const isPng = /^data:image\/png/i.test(rawStr);
  const cleanB64 = rawStr.replace(/^data:image\/[a-zA-Z+]+;base64,/, "").trim();
  if (!cleanB64) throw new Error("Screenshot image data is empty.");
  const buf = Buffer.from(cleanB64, "base64");
  const isPngMagic = buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const mimetype = (isPng || isPngMagic) ? "image/png" : "image/jpeg";
  const ext = mimetype === "image/png" ? "png" : "jpg";
  const cleanCaption = String(caption || "").trim();
  let sent = null;
  let actualTarget = target;
  const errors = [];
  for (const cand of targetCandidates) {
    try {
      sent = await sock.sendMessage(cand, { image: buf, mimetype, caption: cleanCaption });
      actualTarget = cand;
      break;
    } catch (imgErr) {
      console.error(`[WA sendWaImage] image failed (${cand}):`, imgErr?.stack || imgErr);
      errors.push(`image(${cand}): ${imgErr?.message || imgErr}`);
    }
    try {
      sent = await sock.sendMessage(cand, {
        document: buf,
        mimetype,
        fileName: `followup-reminder.${ext}`,
        caption: cleanCaption,
      });
      actualTarget = cand;
      break;
    } catch (docErr) {
      console.error(`[WA sendWaImage] doc failed (${cand}):`, docErr?.stack || docErr);
      errors.push(`doc(${cand}): ${docErr?.message || docErr}`);
    }
  }
  if (!sent) {
    throw new Error(`${errors.join(" | ")} [mime=${mimetype}, bytes=${buf.length}]`);
  }
  const tsSec = Math.floor(Date.now() / 1000);
  try {
    if (!store.chats) store.chats = {};
    if (!store.chats[target]) {
      store.chats[target] = {
        jid: target,
        isGroup: target.endsWith("@g.us"),
        name: (store.groupNames || {})[target] || (store.contactNames || {})[target] || target.split("@")[0],
        messages: [],
      };
    }
    const msgObj = {
      id: sent?.key?.id || `local-img-${Date.now()}`,
      fromMe: true,
      sender: "You",
      text: cleanCaption ? `[Photo] ${cleanCaption}` : "[Photo]",
      ts: tsSec,
    };
    const arr = Array.isArray(store.chats[target].messages) ? store.chats[target].messages : [];
    arr.push(msgObj);
    store.chats[target].messages = arr.slice(-80);
    store.chats[target].lastMessage = msgObj.text;
    store.chats[target].ts = tsSec;
    store.chats[target].unread = false;
    store.updatedAt = new Date().toISOString();
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), "utf8");
    writeOthersSnapshot();
  } catch {}
  return {
    ok: true,
    jid: target,
    messageId: sent?.key?.id || "",
    caption: cleanCaption,
    ts: tsSec,
  };
}

function autoResumeIfLinked() {
  if (hasBaileysAuth()) {
    startWaConnection().catch(() => {});
  }
}

module.exports = {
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
  getStoreSnapshot,
  sendWaText,
  sendWaImage,
  autoResumeIfLinked,
};
