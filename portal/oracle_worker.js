const { chromium } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");
const { decryptOracleCredentialInMemory } = require("./credentials");
const { logWork } = require("./work_log");

const ORACLE_LOGIN_URL = "http://apps1.waltonbd.com:8000/OA_HTML/AppsLocalLogin.jsp";
const DATA_DIR = path.join(__dirname, "data");
const ORACLE_SNAPSHOT = path.join(DATA_DIR, "oracle.json");

function parseNtfId(url) {
  const m = String(url || "").match(/NtfId=(\d+)/i);
  return m ? m[1] : "";
}

async function runOracleSync({ queue = [], dryRun = true, headless = true } = {}) {
  const creds = decryptOracleCredentialInMemory();
  const browser = await chromium.launch({
    channel: "msedge",
    headless,
  });

  const results = [];
  let worklistItems = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 860 } });
    const page = await context.newPage();
    page.setDefaultTimeout(25000);

    const pctOf = (i, n) => (n > 0 ? Math.round((i / n) * 100) : 100);
    logWork("ORACLE", "info", "Authenticating @ apps1.waltonbd.com...");
    await page.goto(ORACLE_LOGIN_URL, { waitUntil: "domcontentloaded" });

    // Fill login form if present
    const userInput = page.locator('input[name="usernameField"], input#usernameField, input[type="text"]').first();
    const passInput = page.locator('input[name="passwordField"], input#passwordField, input[type="password"]').first();

    if (await passInput.isVisible({ timeout: 5000 }).catch(() => false)) {
      await userInput.fill(creds.username);
      await passInput.fill(creds.password);
      const loginBtn = page.locator('button:has-text("Login"), input[value="Login"], button:has-text("Log In")').first();
      await Promise.all([
        page.waitForLoadState("domcontentloaded"),
        loginBtn.click(),
      ]);
      await page.waitForTimeout(1500);
    }

    const bodyText = await page.locator("body").innerText().catch(() => "");
    if (/invalid.*password|login failed/i.test(bodyText)) {
      throw new Error("Oracle login failed — check your username/password in Settings.");
    }
    if (!bodyText.includes(creds.username)) {
      throw new Error(`Could not verify Oracle login as ${creds.username}.`);
    }
    logWork("ORACLE", "ok", `Authenticated as ${creds.username} · opening worklist...`);

    // Find Workflow Notifications bell link & navigate to Open Notifications worklist
    const bell = page.locator('#SNTF, a[title*="Notification"], a[aria-label*="Notification"], img[alt*="Notification"]').first();
    if (await bell.count()) {
      const parentHref = await bell.evaluate((el) => {
        const a = el.closest("a") || el;
        return a.getAttribute("href") || a.getAttribute("onclick") || "";
      }).catch(() => "");
      const wfMatch = parentHref.match(/OA\.jsp\?OAFunc=WF_WORKLIST[^'"\s)]+/i);
      if (wfMatch) {
        await page.goto(`http://apps1.waltonbd.com:8000/OA_HTML/${wfMatch[0]}`, { waitUntil: "domcontentloaded" });
      } else {
        await bell.click().catch(() => {});
        await page.waitForTimeout(1200);
      }
    }

    await page.waitForTimeout(1000);

    // Collect open notification links
    const links = await page.evaluate(() => {
      const anchors = Array.from(document.querySelectorAll('a[href*="FND_WFNTF_DETAILS"]'));
      const seen = new Set();
      return anchors
        .map((a) => {
          const href = a.href || a.getAttribute("href") || "";
          const m = href.match(/NtfId=(\d+)/i);
          const ntfId = m ? m[1] : "";
          if (!ntfId || seen.has(ntfId)) return null;
          seen.add(ntfId);
          const tr = a.closest("tr");
          const cells = tr ? Array.from(tr.querySelectorAll("td")).map((td) => td.innerText.trim()) : [];
          return {
            ntfId,
            subject: (a.innerText || "").trim(),
            href,
            cells,
          };
        })
        .filter(Boolean);
    });

    const queueMap = new Map(queue.map((q) => [String(q.ntfId || q.oracleId), q]));
    logWork("ORACLE", "info", `Found ${links.length} Oracle notification(s) · ${queue.length} queued`);
    let qi = 0;

    for (const row of links) {
      const qItem = queueMap.get(String(row.ntfId)) || null;
      const itemSummary = {
        id: `ora-${row.ntfId}`,
        ntfId: row.ntfId,
        oracleId: (row.subject.match(/\b(\d{6,})\b/) || [null, row.ntfId])[1],
        from: row.cells[1] || "Oracle EBS",
        description: row.subject,
        justification: "",
        attachments: [],
        approvedDone: [],
        approvalPending: [{ name: creds.username, id: creds.username }],
        status: "pending",
        selectedAction: qItem ? qItem.action : "Approve",
        lines: [],
        detailsUrl: row.href,
      };

      if (qItem) {
        qi++;
        const qPct = pctOf(qi, queue.length);
        const actionLabel = String(qItem.action || "Approve").trim();
        logWork("ORACLE", dryRun ? "info" : "write", `[${qi}/${queue.length} · ${qPct}%] PR/Ntf #${itemSummary.oracleId} → ${actionLabel}${dryRun ? " [DRY RUN]" : ""}...`);
        await page.goto(row.href, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(800);
        const isApprove = /^approve$/i.test(actionLabel);
        const isReject = /^reject$/i.test(actionLabel);

        if (!isApprove && !isReject) {
          logWork("ORACLE", "warn", `[${qi}/${queue.length} · ${qPct}%] PR/Ntf #${itemSummary.oracleId} → BLOCKED (${actionLabel})`);
          results.push({
            ntfId: row.ntfId,
            oracleId: itemSummary.oracleId,
            action: actionLabel,
            outcome: "blocked",
            message: `Action "${actionLabel}" requires manual review in Oracle.`,
          });
        } else {
          const btnName = isApprove ? "Approve" : "Reject";
          const actionBtn = page.getByRole("button", { name: new RegExp(`^${btnName}$`, "i") }).first();
          const hasBtn = await actionBtn.isVisible({ timeout: 4000 }).catch(() => false);
          if (!hasBtn) {
            logWork("ORACLE", "warn", `[${qi}/${queue.length} · ${qPct}%] PR/Ntf #${itemSummary.oracleId} → BLOCKED (button missing)`);
            results.push({
              ntfId: row.ntfId,
              oracleId: itemSummary.oracleId,
              action: actionLabel,
              outcome: "blocked",
              message: `Exact "${btnName}" button not visible on this notification.`,
            });
          } else if (dryRun) {
            logWork("ORACLE", "ok", `[${qi}/${queue.length} · ${qPct}%] PR/Ntf #${itemSummary.oracleId} → DRY RUN READY (${btnName})`);
            results.push({
              ntfId: row.ntfId,
              oracleId: itemSummary.oracleId,
              action: actionLabel,
              outcome: "dry_run_ready",
              message: `Verified "${btnName}" button is available (Dry Run — nothing submitted).`,
            });
          } else {
            await actionBtn.scrollIntoViewIfNeeded();
            await Promise.all([
              page.waitForLoadState("domcontentloaded"),
              actionBtn.click(),
            ]);
            await page.waitForTimeout(1500);
            itemSummary.status = isApprove ? "approved" : "rejected";
            logWork("ORACLE", "ok", `[${qi}/${queue.length} · ${qPct}%] PR/Ntf #${itemSummary.oracleId} → ${btnName.toUpperCase()} submitted`);
            results.push({
              ntfId: row.ntfId,
              oracleId: itemSummary.oracleId,
              action: actionLabel,
              outcome: isApprove ? "approved" : "rejected",
              message: `Submitted "${btnName}" to Oracle EBS.`,
            });
          }
        }
      }

      worklistItems.push(itemSummary);
    }

    // Preserve any existing rich detail fields from previous snapshot when refreshing
    const prev = fs.existsSync(ORACLE_SNAPSHOT)
      ? JSON.parse(fs.readFileSync(ORACLE_SNAPSHOT, "utf8"))
      : { items: [] };
    const prevByNtf = new Map((prev.items || []).map((i) => [String(i.ntfId), i]));
    const mergedItems = worklistItems.map((it) => {
      const old = prevByNtf.get(String(it.ntfId));
      if (!old) return it;
      return {
        ...old,
        ...it,
        from: old.from || it.from,
        applicant: old.applicant || "",
        ou: old.ou || "",
        description: old.description || it.description,
        justification: old.justification || it.justification,
        attachments: (old.attachments && old.attachments.length) ? old.attachments : it.attachments,
        approvedDone: (old.approvedDone && old.approvedDone.length) ? old.approvedDone : it.approvedDone,
        approvalPending: (old.approvalPending && old.approvalPending.length) ? old.approvalPending : it.approvalPending,
        lines: (old.lines && old.lines.length) ? old.lines : it.lines,
      };
    });

    const snapshot = {
      updatedAt: new Date().toISOString(),
      source: "http://apps1.waltonbd.com:8000 (Synced via Playwright)",
      account: creds.username,
      items: mergedItems,
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ORACLE_SNAPSHOT, JSON.stringify(snapshot, null, 2), "utf8");
    logWork("ORACLE", "ok", `Oracle sync complete · ${mergedItems.length} pending · ${results.length}/${queue.length} queued processed`);

    return {
      ok: true,
      dryRun,
      syncedAt: snapshot.updatedAt,
      account: creds.username,
      openCount: mergedItems.length,
      results,
    };
  } finally {
    await browser.close();
  }
}

module.exports = { runOracleSync };
