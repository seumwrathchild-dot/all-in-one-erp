const MAX_ENTRIES = 800;
let seq = 0;
let entries = [];
const sseClients = new Set();

function formatDhakaTimeMs(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Dhaka",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(date);
    const get = (t) => parts.find((p) => p.type === t)?.value || "00";
    const ms = String(date.getMilliseconds()).padStart(3, "0");
    return `${get("hour")}:${get("minute")}:${get("second")}.${ms}`;
  } catch {
    return date.toISOString().slice(11, 23);
  }
}

function broadcast(payload) {
  if (!sseClients.size) return;
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of [...sseClients]) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      continue;
    }
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

function logWork(mod, level, text) {
  const safeMod = String(mod || "SYS").toUpperCase().replace(/[^A-Z0-9_]/g, "").slice(0, 8) || "SYS";
  const safeLevel = ["info", "ok", "write", "warn", "err"].includes(level) ? level : "info";
  const safeText = String(text ?? "").replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim().slice(0, 320);
  if (!safeText) return null;

  seq++;
  const now = new Date();
  const entry = {
    seq,
    seqStr: String(seq).padStart(4, "0"),
    time: formatDhakaTimeMs(now),
    ts: now.getTime(),
    mod: safeMod,
    level: safeLevel,
    text: safeText,
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES);
  }
  broadcast({ type: "entry", entry });
  return entry;
}

function getRecentLogs() {
  return [...entries];
}

function clearLogs() {
  entries = [];
  seq = 0;
  broadcast({ type: "cleared" });
}

function attachLogStream(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });
  res.write(`data: ${JSON.stringify({ type: "init", logs: getRecentLogs() })}\n\n`);
  sseClients.add(res);

  const pingTimer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(pingTimer);
      sseClients.delete(res);
      return;
    }
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(pingTimer);
      sseClients.delete(res);
    }
  }, 25000);

  req.on("close", () => {
    clearInterval(pingTimer);
    sseClients.delete(res);
  });
}

module.exports = {
  logWork,
  getRecentLogs,
  clearLogs,
  attachLogStream,
};
