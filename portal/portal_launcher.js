const { chromium } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");
const { decryptWebsCredentialInMemory, decryptOracleCredentialInMemory } = require("./credentials");

const DATA_DIR = path.join(__dirname, "data");
const PROFILE_DIR = path.join(DATA_DIR, "browser_profile");

const PORTAL_TARGETS = {
  hrms: {
    label: "HRMS Portal",
    loginUrl: "https://hrms.waltonbd.com/HRMS/",
    landingUrl: "https://hrms.waltonbd.com/HRMS/aclUsr/home",
    authType: "webs",
  },
  "global-approval": {
    label: "Global Approval",
    loginUrl: "https://gr.waltonbd.com/",
    landingUrl: "https://gr.waltonbd.com/index.php/operation",
    authType: "webs",
  },
  discount: {
    label: "Discount (WCRM)",
    loginUrl: "https://crm.waltonbd.com/DiscountAprvl/discount_approval",
    landingUrl: "https://crm.waltonbd.com/DiscountAprvl/discount_approval",
    authType: "webs",
  },
  oracle: {
    label: "Oracle EBS",
    loginUrl: "http://apps1.waltonbd.com:8000/OA_HTML/AppsLocalLogin.jsp",
    landingUrl: "http://apps1.waltonbd.com:8000/OA_HTML/AppsLocalLogin.jsp",
    authType: "oracle",
  },
  "move-order": {
    label: "Move Order (WEBS)",
    loginUrl: "https://erpservice.waltonbd.com/webs/1225/index.php",
    landingUrl: "https://erpservice.waltonbd.com/webs/1225/index.php",
    authType: "webs",
  },
  whatsapp: {
    label: "WhatsApp Web",
    loginUrl: "https://web.whatsapp.com/",
    landingUrl: "https://web.whatsapp.com/",
    authType: "persistent",
  },
  taskflow: {
    label: "TaskFlow",
    loginUrl: "https://taskflow-sites-clone.ai.studio",
    landingUrl: "https://taskflow-sites-clone.ai.studio",
    authType: "none",
  },
  "pq-cell": {
    label: "Product Quality (Cell)",
    loginUrl: "https://product-database-cellphone.seumwrathchild-dot.workers.dev",
    landingUrl: "https://product-database-cellphone.seumwrathchild-dot.workers.dev",
    authType: "none",
  },
  "pq-it": {
    label: "Product Quality (IT)",
    loginUrl: "https://product-database-it.seumwrathchild-dot.workers.dev",
    landingUrl: "https://product-database-it.seumwrathchild-dot.workers.dev",
    authType: "none",
  },
};

let sharedContext = null;
let launchingPromise = null;

async function getBrowserContext() {
  if (sharedContext) {
    try {
      // Probe if context is still alive
      sharedContext.pages();
      return sharedContext;
    } catch {
      sharedContext = null;
    }
  }
  if (launchingPromise) return launchingPromise;

  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  launchingPromise = chromium
    .launchPersistentContext(PROFILE_DIR, {
      headless: false,
      channel: "msedge",
      viewport: null,
      ignoreHTTPSErrors: true,
      args: ["--start-maximized"],
    })
    .then((ctx) => {
      sharedContext = ctx;
      ctx.on("close", () => {
        if (sharedContext === ctx) sharedContext = null;
      });
      return ctx;
    })
    .finally(() => {
      launchingPromise = null;
    });

  return launchingPromise;
}

function resolveKeyFromUrl(urlRaw) {
  const u = String(urlRaw || "").toLowerCase();
  if (!u) return "";
  if (u.includes("hrms.waltonbd.com")) return "hrms";
  if (u.includes("gr.waltonbd.com")) return "global-approval";
  if (u.includes("crm.waltonbd.com")) return "discount";
  if (u.includes("apps1.waltonbd.com")) return "oracle";
  if (u.includes("erpservice.waltonbd.com/webs")) return "move-order";
  if (u.includes("web.whatsapp.com")) return "whatsapp";
  if (u.includes("taskflow-sites-clone.ai.studio")) return "taskflow";
  return "";
}

async function performAutoLogin(page, target) {
  if (!target || target.authType === "none" || target.authType === "persistent") {
    return { autoLoggedIn: false, note: target?.authType === "persistent" ? "Opened in persistent Edge profile (stays signed in after first QR scan)." : "" };
  }

  let creds;
  if (target.authType === "oracle") {
    creds = decryptOracleCredentialInMemory();
  } else {
    creds = decryptWebsCredentialInMemory();
  }

  await page.goto(target.loginUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  const passSel = target.authType === "oracle"
    ? 'input[name="passwordField"], input#passwordField, input[type="password"]'
    : 'input#password, input[type="password"]';
  const userSel = target.authType === "oracle"
    ? 'input[name="usernameField"], input#usernameField, input[type="text"]'
    : 'input#username, input[type="text"], input[name*="user" i], input[name*="emp" i]';

  const passInput = page.locator(passSel).first();
  const needsLogin = await passInput.waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
  if (needsLogin) {
    const userInput = page.locator(userSel).first();
    await userInput.fill(creds.username);
    await passInput.fill(creds.password);
    if (target.authType === "oracle") {
      const btn = page.locator('button[type="submit"], input[type="submit"], button:has-text("Login"), a:has-text("Login")').first();
      if (await btn.isVisible().catch(() => false)) {
        await Promise.all([page.waitForLoadState("domcontentloaded").catch(() => {}), btn.click()]);
      } else {
        await Promise.all([page.waitForLoadState("domcontentloaded").catch(() => {}), passInput.press("Enter")]);
      }
    } else if (target.loginUrl.includes("hrms.waltonbd.com")) {
      await Promise.all([page.waitForLoadState("domcontentloaded").catch(() => {}), passInput.press("Enter")]);
    } else {
      const btn = page.locator('button[type="submit"], input[type="submit"], button:has-text("Login"), button:has-text("Sign in")').first();
      if (await btn.isVisible().catch(() => false)) {
        await Promise.all([page.waitForLoadState("domcontentloaded").catch(() => {}), btn.click()]);
      } else {
        await Promise.all([page.waitForLoadState("domcontentloaded").catch(() => {}), passInput.press("Enter")]);
      }
    }
    await page.waitForTimeout(1800);
    if (target.landingUrl && !page.url().startsWith(target.landingUrl)) {
      await page.goto(target.landingUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    }
    return { autoLoggedIn: true, note: `Signed in as ${creds.username}.` };
  }

  if (target.landingUrl && !page.url().startsWith(target.landingUrl)) {
    await page.goto(target.landingUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  }
  return { autoLoggedIn: true, note: "Already signed in (saved session)." };
}

async function openPortalWithAutoLogin({ key = "", url = "" } = {}) {
  const resolvedKey = String(key || "").trim().toLowerCase() || resolveKeyFromUrl(url);
  const target = resolvedKey ? PORTAL_TARGETS[resolvedKey] : null;
  const fallbackUrl = String(url || "").trim();
  const openUrl = target ? target.loginUrl : fallbackUrl;
  if (!openUrl || !/^https?:\/\//i.test(openUrl)) {
    throw new Error("Invalid portal URL.");
  }

  const ctx = await getBrowserContext();

  // Reuse existing tab if WhatsApp Web (or same exact origin) is already open
  let page = null;
  if (resolvedKey === "whatsapp") {
    page = ctx.pages().find((p) => p.url().includes("web.whatsapp.com")) || null;
  }
  if (!page) {
    // Reuse initial blank tab if present
    const blank = ctx.pages().find((p) => p.url() === "about:blank");
    page = blank || (await ctx.newPage());
  }

  await page.bringToFront().catch(() => {});

  if (target && (target.authType === "webs" || target.authType === "oracle")) {
    const res = await performAutoLogin(page, target);
    return {
      ok: true,
      key: resolvedKey,
      label: target.label,
      url: target.landingUrl,
      ...res,
    };
  }

  if (resolvedKey === "whatsapp" && page.url().includes("web.whatsapp.com")) {
    return {
      ok: true,
      key: resolvedKey,
      label: target.label,
      url: target.landingUrl,
      autoLoggedIn: false,
      note: "Focused existing WhatsApp Web tab (persistent profile).",
    };
  }

  await page.goto(openUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  return {
    ok: true,
    key: resolvedKey || "custom",
    label: target?.label || openUrl,
    url: openUrl,
    autoLoggedIn: false,
    note: resolvedKey === "whatsapp"
      ? "Opened WhatsApp Web in persistent Edge profile (stays signed in after first QR scan)."
      : "Opened in persistent Edge window.",
  };
}

module.exports = {
  openPortalWithAutoLogin,
  PORTAL_TARGETS,
};
