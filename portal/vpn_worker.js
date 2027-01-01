const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { getVpnCredentialStatus, decryptVpnCredentialInMemory } = require("./credentials");
const { logWork } = require("./work_log");

const VPNCLI_WIN = "C:\\Program Files (x86)\\Cisco\\Cisco AnyConnect Secure Mobility Client\\vpncli.exe";

function getVpnCliPath() {
  if (process.platform === "win32" && fs.existsSync(VPNCLI_WIN)) return VPNCLI_WIN;
  return null;
}

function isVpnUiRunning() {
  if (process.platform !== "win32") return false;
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq vpnui.exe", "/NH"], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return /vpnui\.exe/i.test(out);
  } catch {
    return false;
  }
}

function closeVpnUiIfRunning() {
  if (process.platform !== "win32") return;
  try {
    execFileSync("taskkill", ["/IM", "vpnui.exe", "/F"], {
      stdio: "ignore",
      timeout: 4000,
    });
  } catch {}
}

function probeTcp(host, port = 443, timeoutMs = 1800) {
  return new Promise((resolve) => {
    const start = Date.now();
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (reachable) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve({ reachable, latencyMs: reachable ? Date.now() - start : null, host });
    };
    sock.setTimeout(timeoutMs);
    sock.on("connect", () => finish(true));
    sock.on("timeout", () => finish(false));
    sock.on("error", () => finish(false));
  });
}

async function checkOfficeErpReachable() {
  const [mail, ga] = await Promise.all([
    probeTcp("192.168.119.160", 443, 1800),
    probeTcp("gr.waltonbd.com", 443, 1800),
  ]);
  if (mail.reachable) return mail;
  if (ga.reachable) return ga;
  return { reachable: false, latencyMs: null, host: "192.168.119.160" };
}

function readRawVpnState() {
  const cli = getVpnCliPath();
  if (!cli) return { cliInstalled: false, state: "cli_missing", connected: false };
  try {
    const res = spawnSync(cli, ["state"], {
      encoding: "utf8",
      timeout: 6000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const text = `${res.stdout || ""}\n${res.stderr || ""}`;
    const matches = [...text.matchAll(/state:\s*([A-Za-z]+)/gi)];
    const stateStr = matches.length ? matches[matches.length - 1][1] : "Unknown";
    return {
      cliInstalled: true,
      state: stateStr,
      connected: /^connected$/i.test(stateStr),
    };
  } catch {
    return { cliInstalled: true, state: "Unknown", connected: false };
  }
}

async function getVpnStatus() {
  const raw = readRawVpnState();
  const erp = await checkOfficeErpReachable();
  const cred = getVpnCredentialStatus();
  return {
    ok: true,
    cliInstalled: raw.cliInstalled,
    state: raw.state,
    connected: raw.connected,
    vpnuiRunning: isVpnUiRunning(),
    erpReachable: erp.reachable,
    erpLatencyMs: erp.latencyMs,
    erpHost: erp.host,
    server: cred.server,
    backupServer: cred.backupServer,
    username: cred.username,
    hasPassword: cred.hasPassword,
    updatedAt: cred.updatedAt,
  };
}

let connectingPromise = null;

function sanitizeCiscoOutput(raw, username, password) {
  let s = String(raw || "");
  if (password) s = s.split(password).join("***");
  if (username) s = s.split(username).join("<user>");
  return s;
}

function attemptConnectHost(cli, host, username, password) {
  return new Promise((resolve) => {
    const p = spawn(cli, ["-s"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let settled = false;
    let sentConnect = false;
    let sentCertY = false;
    let sentGroup = false;
    let sentUser = false;
    let sentPass = false;
    let sentAccept = false;
    let seenConnectingOrPrompt = false;

    const finish = (connected, authFailed, detail = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (!p.killed && p.stdin && !p.stdin.destroyed) {
          p.stdin.write("exit\r\n");
          p.stdin.end();
        }
      } catch {}
      setTimeout(() => {
        try { if (!p.killed) p.kill(); } catch {}
      }, 400);
      const cleanDetail = sanitizeCiscoOutput(detail, username, password)
        .replace(/\r/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 180);
      resolve({
        connected,
        authFailed,
        summary: connected
          ? `Connected to ${host}`
          : (authFailed
            ? `Authentication failed on ${host} (check VPN username/password)`
            : `Could not connect to ${host}${cleanDetail ? ` (${cleanDetail})` : ""}`),
      });
    };

    const timer = setTimeout(() => {
      if (readRawVpnState().connected) return finish(true, false);
      const lastErr = out.split(/\r?\n/).reverse().find((l) => /error:|warning:|failed|timeout|unable|denied/i.test(l)) || "";
      finish(false, false, lastErr || "timed out waiting for Cisco AnyConnect");
    }, 35000);

    const handleChunk = (buf) => {
      const chunk = buf.toString("utf8");
      out += chunk;
      const safeOut = sanitizeCiscoOutput(out, username, password);

      if (!sentConnect && /VPN>|ready to connect|state:\s*Disconnected/i.test(out)) {
        sentConnect = true;
        try { p.stdin.write(`connect ${host}\r\n`); } catch {}
      }

      if (/Connect Anyway\?\s*\[y\/n\]:/i.test(out) && !sentCertY) {
        sentCertY = true;
        seenConnectingOrPrompt = true;
        try { p.stdin.write("y\r\n"); } catch {}
        return;
      }

      // Some gateways ask interactively "Group: [Anyconnect-VPN]"
      if (/Group:\s*\[[^\]]*\]/i.test(out) && !sentGroup) {
        sentGroup = true;
        seenConnectingOrPrompt = true;
        try { p.stdin.write("\r\n"); } catch {}
        return;
      }

      if (/Username:\s*(\[[^\]]*\])?\s*$/im.test(out) && !sentUser) {
        sentUser = true;
        seenConnectingOrPrompt = true;
        try { p.stdin.write(`${username}\r\n`); } catch {}
        return;
      }

      if (/Password:\s*$/im.test(out) && !sentPass) {
        sentPass = true;
        seenConnectingOrPrompt = true;
        try { p.stdin.write(`${password}\r\n`); } catch {}
        return;
      }

      if (sentPass && /(Accept|Continue)\?\s*\[y\/n\]:/i.test(out) && !sentAccept) {
        sentAccept = true;
        try { p.stdin.write("y\r\n"); } catch {}
        return;
      }

      if (/state:\s*Connected/i.test(out)) {
        setTimeout(() => finish(true, false), 800);
        return;
      }

      if (sentPass && /login failed|authentication failed|invalid username|bad password|unauthorized/i.test(safeOut)) {
        finish(false, true, "invalid credentials");
        return;
      }

      if (seenConnectingOrPrompt && sentPass && /connection attempt has failed|error:\s*.*unable to contact|error:\s*.*certificate/i.test(safeOut)) {
        const lastLine = safeOut.split(/\r?\n/).reverse().find((l) => /error:|failed/i.test(l)) || "";
        finish(false, false, lastLine);
      }
    };

    p.stdout.on("data", handleChunk);
    p.stderr.on("data", handleChunk);
    p.on("error", (err) => finish(false, false, err.message || "spawn error"));
    p.on("exit", () => {
      if (settled) return;
      const connected = /state:\s*Connected/i.test(out) || readRawVpnState().connected;
      const authFailed = /login failed|authentication failed|invalid username|bad password/i.test(sanitizeCiscoOutput(out, username, password));
      const lastLine = sanitizeCiscoOutput(out, username, password).split(/\r?\n/).reverse().find((l) => /error:|warning:|failed/i.test(l)) || "";
      finish(connected, authFailed, lastLine);
    });

    // Fallback kick if banner never emits VPN> within 1.5s
    setTimeout(() => {
      if (!sentConnect && !settled) {
        sentConnect = true;
        try { p.stdin.write(`connect ${host}\r\n`); } catch {}
      }
    }, 1500);
  });
}

async function connectVpn({ useBackup = false } = {}) {
  if (connectingPromise) return connectingPromise;
  connectingPromise = (async () => {
    const cli = getVpnCliPath();
    if (!cli) {
      throw new Error("Cisco AnyConnect vpncli.exe not found on this PC.");
    }
    const current = readRawVpnState();
    if (current.connected) {
      logWork("VPN", "ok", "Cisco AnyConnect VPN is already connected.");
      return getVpnStatus();
    }

    const creds = decryptVpnCredentialInMemory();
    const primaryHost = useBackup && creds.backupServer ? creds.backupServer : creds.server;
    const fallbackHost = !useBackup && creds.backupServer && creds.backupServer !== primaryHost ? creds.backupServer : "";

    logWork("VPN", "info", `Connecting Cisco AnyConnect (${primaryHost})...`);
    if (isVpnUiRunning()) {
      closeVpnUiIfRunning();
      await new Promise((r) => setTimeout(r, 700));
    }

    let attempt = await attemptConnectHost(cli, primaryHost, creds.username, creds.password);
    if (!attempt.connected && !attempt.authFailed && fallbackHost) {
      logWork("VPN", "warn", `Primary ${primaryHost} failed — trying backup ${fallbackHost}...`);
      attempt = await attemptConnectHost(cli, fallbackHost, creds.username, creds.password);
    }

    const status = await getVpnStatus();
    if (status.connected) {
      logWork("VPN", "ok", `Cisco AnyConnect connected · ERP ${status.erpReachable ? `reachable (${status.erpLatencyMs}ms)` : "checking"}`);
      return status;
    }
    logWork("VPN", "err", attempt.summary);
    return { ...status, ok: false, error: attempt.summary };
  })();
  try {
    return await connectingPromise;
  } finally {
    connectingPromise = null;
  }
}

async function ensureOfficeVpnConnected({ reason = "ERP sync" } = {}) {
  const erp = await checkOfficeErpReachable();
  if (erp.reachable) return { ok: true, alreadyReachable: true, latencyMs: erp.latencyMs };
  const cred = getVpnCredentialStatus();
  if (!cred.hasPassword) {
    return { ok: false, skipped: true, error: "Office ERP unreachable and no Cisco VPN password is saved in Settings." };
  }
  logWork("VPN", "info", `Auto-connecting Cisco VPN for ${reason}...`);
  try {
    const res = await connectVpn();
    return { ok: Boolean(res.connected), connected: Boolean(res.connected), error: res.error || "" };
  } catch (err) {
    logWork("VPN", "err", `Auto-VPN error (${reason}): ${err.message || err}`);
    return { ok: false, error: err.message || String(err) };
  }
}

async function disconnectVpn() {
  const cli = getVpnCliPath();
  if (!cli) {
    throw new Error("Cisco AnyConnect vpncli.exe not found on this PC.");
  }
  logWork("VPN", "write", "Disconnecting Cisco AnyConnect VPN...");
  if (isVpnUiRunning()) {
    closeVpnUiIfRunning();
    await new Promise((r) => setTimeout(r, 500));
  }
  try {
    spawnSync(cli, ["disconnect"], {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {}
  const status = await getVpnStatus();
  logWork("VPN", status.connected ? "warn" : "ok", status.connected ? "VPN still connected." : "Cisco AnyConnect disconnected.");
  return status;
}

module.exports = {
  getVpnStatus,
  connectVpn,
  disconnectVpn,
  checkOfficeErpReachable,
  ensureOfficeVpnConnected,
};
