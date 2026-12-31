const { execFileSync, spawnSync } = require("node:child_process");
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

function attemptConnectHost(cli, host, username, password) {
  // Pass credentials strictly via stdin (never on command line args!)
  const script = `connect ${host}\n${username}\n${password}\ny\n`;
  const res = spawnSync(cli, ["-s"], {
    input: script,
    encoding: "utf8",
    timeout: 35000,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out = `${res.stdout || ""}\n${res.stderr || ""}`;
  const connected = /state:\s*Connected/i.test(out) || readRawVpnState().connected;
  const authFailed = /login failed|authentication failed|invalid username|password/i.test(out);
  return {
    connected,
    authFailed,
    summary: connected
      ? `Connected to ${host}`
      : (authFailed ? "Authentication failed (check VPN username/password)" : `Could not connect to ${host}`),
  };
}

async function connectVpn({ useBackup = false } = {}) {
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

  let attempt = attemptConnectHost(cli, primaryHost, creds.username, creds.password);
  if (!attempt.connected && !attempt.authFailed && fallbackHost) {
    logWork("VPN", "warn", `Primary ${primaryHost} failed — trying backup ${fallbackHost}...`);
    attempt = attemptConnectHost(cli, fallbackHost, creds.username, creds.password);
  }

  const status = await getVpnStatus();
  if (status.connected) {
    logWork("VPN", "ok", `Cisco AnyConnect connected · ERP ${status.erpReachable ? `reachable (${status.erpLatencyMs}ms)` : "checking"}`);
    return status;
  }
  logWork("VPN", "err", attempt.summary);
  return { ...status, ok: false, error: attempt.summary };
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
};
