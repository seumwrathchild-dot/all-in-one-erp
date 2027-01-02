const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { decryptGeminiCredentialInMemory } = require("./credentials");

const DATA_DIR = path.join(__dirname, "data");
const WA_STORE_FILE = path.join(DATA_DIR, "wa_store.json");
const OUTLOOK_CACHE_FILE = path.join(DATA_DIR, "outlook_cache.json");
const EXCLUDED_GROUPS_FILE = path.join(DATA_DIR, "meeting_excluded_groups.json");
const MEETING_STATE_FILE = path.join(DATA_DIR, "detected_meetings.json");

const MEETING_RX = /\b(meeting|zoom|teams\.microsoft|meet\.google\.com|google meet|webinar|invite|invitation|agenda|briefing|calendar|scheduled|schedule a call|online session|zoom link|meeting id|passcode)\b|মিটিং|বৈঠক|জুম|সেশন|আলোচনা সভা/i;
const URL_RX = /https?:\/\/(?:[\w.-]*(?:zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com)[^\s<>"')]*)/i;
const TIME_RX = /\b(\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i;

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

function getExcludedGroupJids() {
  const d = safeReadJson(EXCLUDED_GROUPS_FILE, { jids: [] });
  return Array.isArray(d?.jids) ? d.jids.filter(Boolean) : [];
}

function saveExcludedGroupJids(jids) {
  const clean = [...new Set((Array.isArray(jids) ? jids : []).map((j) => String(j || "").trim()).filter((j) => j.endsWith("@g.us")))];
  safeWriteJson(EXCLUDED_GROUPS_FILE, { jids: clean, updatedAt: new Date().toISOString() });
  return clean;
}

function getMeetingState() {
  return safeReadJson(MEETING_STATE_FILE, { dismissed: {}, addedOutlook: {}, items: {} });
}

function saveMeetingState(st) {
  safeWriteJson(MEETING_STATE_FILE, st);
}

function guessStartIso(fallbackTsSec, text) {
  const base = fallbackTsSec ? new Date(fallbackTsSec * 1000) : new Date();
  // Default next hour slot if no explicit time parsed
  const d = new Date(base.getTime());
  const tm = String(text || "").match(TIME_RX);
  if (tm) {
    const parts = tm[1].match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
    if (parts) {
      let hh = Number(parts[1]);
      const mm = Number(parts[2] || 0);
      const ap = parts[3].toLowerCase();
      if (ap === "pm" && hh < 12) hh += 12;
      if (ap === "am" && hh === 12) hh = 0;
      d.setHours(hh, mm, 0, 0);
      return d.toISOString();
    }
  }
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return d.toISOString();
}

function buildGoogleCalendarUrl(m) {
  const start = new Date(m.startIso || Date.now() + 3600_000);
  const end = new Date(m.endIso || start.getTime() + 3600_000);
  const fmt = (dt) => dt.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: m.title || "Meeting",
    dates: `${fmt(start)}/${fmt(end)}`,
    details: `${m.text || ""}${m.meetUrl ? `\n\nLink: ${m.meetUrl}` : ""}\n\nSource: ${m.sourceLabel || "Walton ERP"}`.slice(0, 1800),
    location: m.location || m.meetUrl || "",
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function detectMeetings({ daysBack = 14 } = {}) {
  const excluded = new Set(getExcludedGroupJids());
  const st = getMeetingState();
  const cutoffSec = Math.floor(Date.now() / 1000) - Math.max(1, Number(daysBack) || 14) * 86400;
  const results = [];

  // 1. Scan WhatsApp Groups (except excluded)
  const store = safeReadJson(WA_STORE_FILE, { chats: {}, groupNames: {} });
  for (const [jid, c] of Object.entries(store.chats || {})) {
    if (!jid.endsWith("@g.us") || excluded.has(jid)) continue;
    const gName = (store.groupNames && store.groupNames[jid]) || c.name || jid;
    for (const h of Array.isArray(c.messages) ? c.messages : []) {
      const ts = Number(h.ts) || 0;
      if (ts < cutoffSec) continue;
      const text = String(h.text || "").trim();
      if (!text || !MEETING_RX.test(text)) continue;
      const id = `wa:${jid}:${h.id || ts}`;
      if (st.dismissed[id]) continue;
      const urlMatch = text.match(URL_RX);
      const saved = st.items[id] || {};
      const startIso = saved.startIso || guessStartIso(ts, text);
      const endIso = saved.endIso || new Date(new Date(startIso).getTime() + 3600_000).toISOString();
      const firstLine = text.split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
      const item = {
        id,
        channel: "wp",
        sourceLabel: gName,
        sourceJid: jid,
        sender: h.fromMe ? "You" : (String(h.sender || "").replace(/\s*\(\+\d{10,}\)\s*$/g, "") || "Group member"),
        title: saved.title || (firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine),
        text: text.slice(0, 1200),
        meetUrl: saved.meetUrl || (urlMatch ? urlMatch[0] : ""),
        location: saved.location || (urlMatch ? urlMatch[0] : gName),
        ts,
        timeLabel: ts ? new Date(ts * 1000).toLocaleString("en-US", { hour12: true, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "",
        startIso,
        endIso,
        addedOutlook: Boolean(st.addedOutlook[id]),
        aiExtracted: Boolean(saved.aiExtracted),
      };
      item.googleCalendarUrl = buildGoogleCalendarUrl(item);
      results.push(item);
    }
  }

  // 2. Scan Exchange EWS Mail cache
  const mailCache = safeReadJson(OUTLOOK_CACHE_FILE, { inbox: [], items: [] });
  const mails = Array.isArray(mailCache.inbox) ? mailCache.inbox : (Array.isArray(mailCache.items) ? mailCache.items : []);
  for (const m of mails) {
    const subj = String(m.subject || "");
    const body = String(m.bodyPreview || m.snippet || m.body || "");
    const combined = `${subj}\n${body}`;
    if (!MEETING_RX.test(combined)) continue;
    const rawDate = m.receivedAt || m.date || m.receivedTime || m.ts;
    const ts = typeof rawDate === "number" ? (rawDate > 1e12 ? Math.floor(rawDate / 1000) : rawDate) : Math.floor(new Date(rawDate || Date.now()).getTime() / 1000);
    if (Number.isFinite(ts) && ts < cutoffSec) continue;
    const id = `mail:${m.id || m.entryId || subj.slice(0, 40)}`;
    if (st.dismissed[id]) continue;
    const urlMatch = combined.match(URL_RX);
    const saved = st.items[id] || {};
    const startIso = saved.startIso || guessStartIso(ts, combined);
    const endIso = saved.endIso || new Date(new Date(startIso).getTime() + 3600_000).toISOString();
    const item = {
      id,
      channel: "mail",
      sourceLabel: m.fromName || m.from || "Email",
      sender: m.fromName || m.fromEmail || m.from || "Email",
      title: saved.title || subj || "Email Meeting",
      text: body.slice(0, 1200),
      meetUrl: saved.meetUrl || (urlMatch ? urlMatch[0] : ""),
      location: saved.location || (urlMatch ? urlMatch[0] : "Outlook Mail"),
      ts: Number.isFinite(ts) ? ts : 0,
      timeLabel: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toLocaleString("en-US", { hour12: true, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "",
      startIso,
      endIso,
      addedOutlook: Boolean(st.addedOutlook[id]),
      aiExtracted: Boolean(saved.aiExtracted),
    };
    item.googleCalendarUrl = buildGoogleCalendarUrl(item);
    results.push(item);
  }

  results.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return {
    total: results.length,
    excludedCount: excluded.size,
    items: results.slice(0, 100),
  };
}

function dismissMeeting(id) {
  const st = getMeetingState();
  st.dismissed[String(id || "")] = Date.now();
  saveMeetingState(st);
  return { ok: true };
}

function dismissMeetingsBefore(cutoffSec) {
  const cutoff = Number(cutoffSec) || 0;
  if (!cutoff) return { ok: false, error: "Invalid cutoff date." };
  const all = detectMeetings({ daysBack: 365 }).items;
  const st = getMeetingState();
  let closed = 0;
  for (const m of all) {
    if ((Number(m.ts) || 0) > 0 && Number(m.ts) < cutoff) {
      st.dismissed[m.id] = Date.now();
      closed++;
    }
  }
  saveMeetingState(st);
  return { ok: true, closed };
}

function buildIcsString(m) {
  const dt = (iso) => new Date(iso || Date.now()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const esc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  const uid = `${String(m.id || Date.now()).replace(/[^a-zA-Z0-9_-]/g, "")}@waltonerp`;
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Walton All-in-One ERP//Meeting Detector//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${dt(new Date().toISOString())}`,
    `DTSTART:${dt(m.startIso)}`,
    `DTEND:${dt(m.endIso)}`,
    `SUMMARY:${esc(m.title || "Meeting")}`,
    `LOCATION:${esc(m.location || m.meetUrl || "")}`,
    `DESCRIPTION:${esc(`${m.text || ""}${m.meetUrl ? `\nLink: ${m.meetUrl}` : ""}`)}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

function addMeetingToOutlook(meeting) {
  return new Promise((resolve, reject) => {
    const title = String(meeting.title || "Walton ERP Meeting").replace(/'/g, "''");
    const loc = String(meeting.location || meeting.meetUrl || "").replace(/'/g, "''");
    const body = String(`${meeting.text || ""}${meeting.meetUrl ? `\n\nLink: ${meeting.meetUrl}` : ""}\n\nSource: ${meeting.sourceLabel || ""}`).replace(/'/g, "''").slice(0, 3000);
    const start = new Date(meeting.startIso || Date.now() + 3600_000);
    const end = new Date(meeting.endIso || start.getTime() + 3600_000);
    const mins = Math.max(15, Math.round((end.getTime() - start.getTime()) / 60000));
    const ps = `
$ErrorActionPreference = 'Stop'
$ol = New-Object -ComObject Outlook.Application
$appt = $ol.CreateItem(1)
$appt.Subject = '${title}'
$appt.Start = [DateTime]::Parse('${start.toISOString()}').ToLocalTime()
$appt.Duration = ${mins}
$appt.Location = '${loc}'
$appt.Body = '${body}'
$appt.ReminderMinutesBeforeStart = 15
$appt.Save()
Write-Output 'OUTLOOK_EVENT_SAVED'
`;
    execFile("powershell.exe", ["-NoProfile", "-Command", ps], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error((stderr || err.message || "Outlook COM error").trim()));
      }
      const st = getMeetingState();
      if (meeting.id) {
        st.addedOutlook[meeting.id] = Date.now();
        saveMeetingState(st);
      }
      resolve({ ok: true, output: String(stdout || "").trim() });
    });
  });
}

async function aiExtractMeetingDetails(meeting) {
  const { apiKey } = decryptGeminiCredentialInMemory();
  if (!apiKey) throw new Error("Gemini API key not configured.");
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey });
  const nowStr = new Date().toISOString();
  const prompt = [
    `Extract structured meeting details from this message. Current UTC time is ${nowStr} (user timezone is Asia/Dhaka UTC+6).`,
    `Return ONLY valid JSON: {"title":"...","startIso":"ISO-8601","endIso":"ISO-8601","location":"...","meetUrl":"..."}`,
    `Source: ${meeting.sourceLabel || ""} | Sent: ${meeting.timeLabel || ""}`,
    `Text: ${meeting.text || ""}`,
  ].join("\n");
  const resp = await ai.interactions.create({ model: "gemini-3.5-flash-lite", input: prompt, store: false });
  const raw = String(resp?.output_text || "").trim().replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  const parsed = JSON.parse(raw);
  const st = getMeetingState();
  st.items[meeting.id] = {
    title: parsed.title || meeting.title,
    startIso: parsed.startIso || meeting.startIso,
    endIso: parsed.endIso || meeting.endIso,
    location: parsed.location || meeting.location,
    meetUrl: parsed.meetUrl || meeting.meetUrl,
    aiExtracted: true,
  };
  saveMeetingState(st);
  return { ok: true, ...st.items[meeting.id], googleCalendarUrl: buildGoogleCalendarUrl(st.items[meeting.id]) };
}

module.exports = {
  getExcludedGroupJids,
  saveExcludedGroupJids,
  detectMeetings,
  dismissMeeting,
  dismissMeetingsBefore,
  buildIcsString,
  buildGoogleCalendarUrl,
  addMeetingToOutlook,
  aiExtractMeetingDetails,
};
