const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getRemoteAuthStatus, decryptTunnelTokenInMemory, getTunnelTokenStatus } = require("./credentials");
const { logWork } = require("./work_log");

const BIN_DIR = path.join(__dirname, "bin");
const LOCAL_CLOUDFLARED = path.join(BIN_DIR, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
const CF_WIN_URL = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";

let tunnelProc = null;
let tunnelState = {
  running: false,
  starting: false,
  mode: "quick", // quick | named
  publicUrl: "",
  lastError: "",
  startedAt: null,
};

function getLanUrls(port = 3480) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const addr of list || []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("169.254.")) continue;
      urls.push({ interface: name, ip: addr.address, url: `http://${addr.address}:${port}` });
    }
  }
  const score = (u) => {
    let s = 0;
    if (/wi-?fi|wlan/i.test(u.interface)) s += 100;
    if (u.ip.startsWith("192.168.")) s += 50;
    else if (u.ip.startsWith("172.")) s += 20;
    if (/ethernet 3|vpn|cisco|anyconnect/i.test(u.interface)) s -= 40;
    return s;
  };
  return urls.sort((a, b) => score(b) - score(a));
}

function findCloudflaredPath() {
  if (fs.existsSync(LOCAL_CLOUDFLARED)) return LOCAL_CLOUDFLARED;
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", ["cloudflared"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim().split(/\r?\n/)[0];
    if (out && fs.existsSync(out)) return out;
  } catch {}
  return null;
}

async function ensureCloudflaredBinary() {
  const existing = findCloudflaredPath();
  if (existing) return existing;
  if (process.platform !== "win32") {
    throw new Error("cloudflared is not installed. Please install cloudflared on this host.");
  }
  fs.mkdirSync(BIN_DIR, { recursive: true });
  logWork("REMOTE", "info", "Downloading official cloudflared binary for HTTPS tunnel...");
  const resp = await fetch(CF_WIN_URL, { redirect: "follow" });
  if (!resp.ok) {
    throw new Error(`Failed to download cloudflared (HTTP ${resp.status}).`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length < 5_000_000) {
    throw new Error("Downloaded cloudflared binary looks incomplete.");
  }
  fs.writeFileSync(LOCAL_CLOUDFLARED, buf);
  logWork("REMOTE", "ok", `cloudflared downloaded (${(buf.length / (1024 * 1024)).toFixed(1)} MB)`);
  return LOCAL_CLOUDFLARED;
}

function getTunnelStatus() {
  return {
    ...tunnelState,
    binaryInstalled: Boolean(findCloudflaredPath()),
    namedTokenConfigured: getTunnelTokenStatus().configured,
  };
}

async function startTunnel({ port = 3480 } = {}) {
  const auth = getRemoteAuthStatus();
  if (!auth.pinConfigured) {
    throw new Error("Set a Remote Access PIN first before starting the public HTTPS tunnel.");
  }
  if (tunnelProc && tunnelState.running) {
    return getTunnelStatus();
  }

  tunnelState = {
    running: false,
    starting: true,
    mode: "quick",
    publicUrl: "",
    lastError: "",
    startedAt: null,
  };

  try {
    const bin = await ensureCloudflaredBinary();
    const namedToken = decryptTunnelTokenInMemory();
    const args = namedToken
      ? ["tunnel", "--no-autoupdate", "run", "--token", namedToken]
      : ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`];
    tunnelState.mode = namedToken ? "named" : "quick";

    logWork("REMOTE", "info", namedToken ? "Starting named Cloudflare HTTPS tunnel..." : `Starting Cloudflare Quick Tunnel -> http://127.0.0.1:${port}...`);

    const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    tunnelProc = proc;

    const urlFound = await new Promise((resolve) => {
      let resolved = false;
      const done = (url) => {
        if (resolved) return;
        resolved = true;
        resolve(url);
      };
      const timer = setTimeout(() => done(""), 22000);
      const scan = (chunk) => {
        const s = String(chunk || "");
        const m = s.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m) {
          clearTimeout(timer);
          done(m[0]);
        }
        if (namedToken && /Registered tunnel connection/i.test(s)) {
          clearTimeout(timer);
          done("named-tunnel-active");
        }
      };
      proc.stdout?.on("data", scan);
      proc.stderr?.on("data", scan);
      proc.on("exit", (code) => {
        clearTimeout(timer);
        if (tunnelProc === proc) {
          tunnelProc = null;
          tunnelState.running = false;
          tunnelState.starting = false;
          if (!resolved) {
            tunnelState.lastError = `cloudflared exited (code ${code})`;
            done("");
          }
        }
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        tunnelState.lastError = err.message;
        done("");
      });
    });

    tunnelState.starting = false;
    if (proc && !proc.killed && (urlFound || namedToken)) {
      tunnelState.running = true;
      tunnelState.startedAt = new Date().toISOString();
      tunnelState.publicUrl = urlFound === "named-tunnel-active" ? "" : (urlFound || "");
      tunnelState.lastError = "";
      logWork("REMOTE", "ok", tunnelState.publicUrl ? `HTTPS Tunnel LIVE: ${tunnelState.publicUrl}` : "Named Cloudflare Tunnel connected.");
    } else {
      tunnelState.running = false;
      if (!tunnelState.lastError) tunnelState.lastError = "Timed out waiting for Cloudflare tunnel URL.";
      logWork("REMOTE", "err", tunnelState.lastError);
      stopTunnel();
    }
    return getTunnelStatus();
  } catch (err) {
    tunnelState.starting = false;
    tunnelState.running = false;
    tunnelState.lastError = err.message || "Failed to start tunnel.";
    logWork("REMOTE", "err", tunnelState.lastError);
    throw err;
  }
}

function stopTunnel() {
  if (tunnelProc) {
    try { tunnelProc.kill(); } catch {}
    tunnelProc = null;
  }
  const wasRunning = tunnelState.running;
  tunnelState = {
    ...tunnelState,
    running: false,
    starting: false,
    publicUrl: "",
    startedAt: null,
  };
  if (wasRunning) logWork("REMOTE", "info", "Cloudflare HTTPS tunnel stopped.");
  return getTunnelStatus();
}

process.on("exit", () => {
  if (tunnelProc) {
    try { tunnelProc.kill(); } catch {}
  }
});

module.exports = {
  getLanUrls,
  getTunnelStatus,
  startTunnel,
  stopTunnel,
  findCloudflaredPath,
};
