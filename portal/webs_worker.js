const { chromium } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");
const { decryptWebsCredentialInMemory } = require("./credentials");
const { logWork } = require("./work_log");

const WEBS_LOGIN_URL = "https://erpservice.waltonbd.com/webs/1225/index.php";
const WEBS_NOTIF_URL = "https://erpservice.waltonbd.com/webs/1225/home_notifications.php";
const DATA_DIR = path.join(__dirname, "data");
const MOVE_ORDERS_FILE = path.join(DATA_DIR, "move_orders.json");

function slugify(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "mo";
}

function mapActionToStatus(action) {
  const a = String(action || "").toLowerCase();
  if (a.includes("accept") || a.includes("approve")) return "accept";
  if (a.includes("hold")) return "hold";
  if (a.includes("forward")) return "forward";
  if (a.includes("reject") || a.includes("deny")) return "reject";
  return "pending";
}

async function scrapePosition(page, positionId, positionName, queueMap, dryRun, results) {
  await page.goto(WEBS_NOTIF_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(800);

  // Expand Move Order Approval section if collapsed
  const moSection = page.locator('text=/Move Order Approval/i').first();
  if (await moSection.count()) {
    const tblVisible = await page.locator(`#example1 tr:has-text("${positionId}")`).isVisible().catch(() => false);
    if (!tblVisible) {
      await moSection.click().catch(() => {});
      await page.waitForTimeout(500);
    }
  }

  // Locate the VIEW form for this positionId (or positionName) and remove target="_blank" so POST payload stays in same tab
  const formRow = page.locator(`#example1 tbody tr:has-text("${positionId}"), #example1 tbody tr:has-text("${positionName}")`).first();
  if (!(await formRow.count())) {
    return [];
  }

  await formRow.evaluate((tr) => {
    const form = tr.querySelector('form[name="view"], form');
    if (form) form.removeAttribute("target");
  });

  const viewBtn = formRow.locator('input[type="submit"], button[type="submit"], input[value*="VIEW" i]').first();
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {}),
    viewBtn.click({ noWaitAfter: true, timeout: 60000 }),
  ]);
  await page.locator("#example1, #example, table.dataTable, table").first().waitFor({ state: "visible", timeout: 25000 }).catch(() => {});
  await page.waitForTimeout(1500);

  // Extract rows from the DataTable on all_move_order_approval.php
  const rawRows = await page.evaluate(() => {
    const tbl = document.querySelector("#example1, #example, table.dataTable, table");
    if (!tbl) return [];
    const trs = Array.from(tbl.querySelectorAll("tbody tr"));
    return trs
      .map((tr) => {
        const tds = Array.from(tr.querySelectorAll("td"));
        if (tds.length < 5) return null;
        const text = tds.map((td) => (td.innerText || "").replace(/\s+/g, " ").trim());
        if (text.join(" ").toLowerCase().includes("no data available")) return null;
        const sel = tr.querySelector("select");
        const options = sel ? Array.from(sel.options).map((o) => ({ value: o.value, label: o.text.trim() })) : [];
        return { cells: text, options };
      })
      .filter(Boolean);
  });

  const items = [];
  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    const c = r.cells;
    // Expected columns: SL(0), Last Status Date(1), Move Order(2), Transaction Type(3), LE(4), OU(5), Product(6), Cost Center(7), Store & Location(8), Value(9), Created By(10), Policy & Status(11), Action & Remarks(12)
    const moNo = c[2] || `MO-${positionId}-${i + 1}`;
    const qItem = queueMap.get(String(moNo)) || null;
    const item = {
      id: `mo-${slugify(positionId)}-${slugify(moNo)}`,
      moveOrderNo: moNo,
      positionId,
      positionName,
      txType: c[3] || "Move Order",
      le: c[4] || "",
      ou: c[5] || "",
      product: c[6] || "",
      costCenter: c[7] || "",
      storeLocation: c[8] || "",
      value: c[9] || "",
      createdBy: c[10] || "",
      createdById: (String(c[10] || "").match(/\b(\d{4,6})\b/) || [null, ""])[1],
      createdAt: c[1] || "",
      policyStatus: c[11] || "",
      status: "pending",
      selectedAction: qItem ? qItem.action : "ACCEPT",
      availableActions: r.options.map((o) => o.label).filter(Boolean),
      note: qItem ? qItem.note || "" : "",
      lines: [
        {
          line: 1,
          item: c[6] || moNo,
          desc: `${c[3] || "Move Order"}${c[7] ? ` · CC: ${c[7]}` : ""}${c[9] ? ` · Value: ${c[9]}` : ""}`,
          qty: 1,
          fromStore: c[8] || "",
          toStore: c[5] || "",
        },
      ],
      messages: c[11]
        ? [{ sender: "Policy & Status", time: c[1] || "", text: c[11], mine: false }]
        : [],
    };

    if (qItem) {
      logWork("MO", dryRun ? "info" : "write", `MO #${moNo} (${positionName}) → ${String(qItem.action || "").toUpperCase()}${dryRun ? " [DRY RUN]" : ""}...`);
      // Strictly match row using exact WEBS controls (action_code, note, submit_btn)
      const targetRow = page.locator(`table tbody tr:has-text("${moNo}")`).first();
      const sel = targetRow.locator('select[name="action_code"], select').first();
      const submitBtn = targetRow.locator('input[id^="submit_btn"], input[name="submit"][value="SUBMIT"], input[value*="SUBMIT" i]').first();
      const hasSel = await sel.isVisible({ timeout: 3000 }).catch(() => false);
      const hasSubmit = await submitBtn.isVisible({ timeout: 3000 }).catch(() => false);

      if (!hasSel || !hasSubmit) {
        results.push({
          moveOrderNo: moNo,
          positionName,
          action: qItem.action,
          outcome: "blocked",
          message: `Could not locate exact Action dropdown or SUBMIT button for ${moNo}.`,
        });
      } else if (dryRun) {
        results.push({
          moveOrderNo: moNo,
          positionName,
          action: qItem.action,
          outcome: "dry_run_ready",
          message: `Verified action_code + SUBMIT controls for ${moNo} (${positionName}) — Dry Run, nothing submitted.`,
        });
      } else {
        const matchOpt = r.options.find(
          (o) =>
            o.label.toLowerCase() === String(qItem.action).toLowerCase() ||
            o.value.toLowerCase() === String(qItem.action).toLowerCase()
        );
        if (!matchOpt) {
          results.push({
            moveOrderNo: moNo,
            positionName,
            action: qItem.action,
            outcome: "blocked",
            message: `Action "${qItem.action}" not found in dropdown options.`,
          });
          items.push(item);
          continue;
        }
        await sel.selectOption(matchOpt.value);
        await page.waitForTimeout(300);

        const remarksInput = targetRow.locator('textarea[name="note"], textarea').first();
        if (qItem.note && (await remarksInput.isVisible({ timeout: 1000 }).catch(() => false))) {
          await remarksInput.fill(qItem.note);
        }

        await submitBtn.scrollIntoViewIfNeeded();
        const beforeCount = await page.locator(`table tbody tr:has-text("${moNo}")`).count();
        const dialogMsgs = [];
        const onDialog = async (d) => {
          dialogMsgs.push(d.message());
          await d.accept().catch(() => {});
        };
        page.on("dialog", onDialog);
        try {
          await submitBtn.click();
          await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
          await page.waitForTimeout(2000);
        } finally {
          page.off("dialog", onDialog);
        }

        // Verify whether WEBS actually accepted/removed the row (including dialog confirmation!)
        const afterCount = await page.locator(`table tbody tr:has-text("${moNo}")`).count().catch(() => beforeCount);
        const dialogText = dialogMsgs.join(" | ");
        const confirmAccepted = /are you confirm to submit/i.test(dialogText);
        const looksOk = afterCount < beforeCount || confirmAccepted || /success|approved|accepted|rejected|hold|forwarded|updated|done/i.test(dialogText);

        if (looksOk) {
          item.status = mapActionToStatus(qItem.action);
          logWork("MO", "ok", `MO #${moNo} → ${String(qItem.action || "").toUpperCase()} submitted`);
          results.push({
            moveOrderNo: moNo,
            positionName,
            action: qItem.action,
            outcome: "submitted",
            message: confirmAccepted
              ? `Confirmed & submitted "${qItem.action}" for ${moNo}.`
              : (dialogText ? `WEBS: ${dialogText}` : `Submitted "${qItem.action}" for ${moNo}.`),
          });
        } else {
          const hint = (!qItem.note && /^reject|hold$/i.test(qItem.action))
            ? " WEBS usually requires a Note for REJECT/HOLD."
            : "";
          logWork("MO", "warn", `MO #${moNo} → UNCERTAIN (no confirm dialog)`);
          results.push({
            moveOrderNo: moNo,
            positionName,
            action: qItem.action,
            outcome: "uncertain",
            message: dialogText
              ? `WEBS dialog: ${dialogText}.${hint}`
              : `No confirmation dialog for ${moNo}.${hint}`,
          });
        }
      }
    }

    items.push(item);
  }

  return items;
}

async function runWebsMoveOrderSync({ queue = [], dryRun = true, headless = true, positions = null } = {}) {
  const creds = decryptWebsCredentialInMemory();
  const browser = await chromium.launch({ channel: "msedge", headless });
  const results = [];
  const allItems = [];

  const targetPositions = positions || [
    { id: "10047", name: "Head of Department" },
    { id: "10044", name: "In-Charge" },
  ];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(45000);

    const pctOf = (i, n) => (n > 0 ? Math.round((i / n) * 100) : 100);
    logWork("MO", "info", "Authenticating @ erpservice.waltonbd.com...");
    await page.goto(WEBS_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60000 });

    const passInput = page.locator('input[type="password"]').first();
    if (await passInput.isVisible({ timeout: 5000 }).catch(() => false)) {
      const userInput = page.locator('input[type="text"], input[name*="user" i], input[placeholder*="Employee" i]').first();
      await userInput.fill(creds.username);
      await passInput.fill(creds.password);
      const loginBtn = page.locator('button[type="submit"], input[type="submit"], button:has-text("Login")').first();
      await Promise.all([
        page.waitForLoadState("domcontentloaded"),
        loginBtn.click(),
      ]);
      await page.waitForTimeout(1500);
    }

    const currUrl = page.url();
    if (currUrl.includes("index.php") && (await page.locator('input[type="password"]').isVisible().catch(() => false))) {
      throw new Error("WEBS login failed — check your Employee ID / HRMS Password in Settings.");
    }

    logWork("MO", "ok", `Authenticated as ${creds.username} · checking ${queue.length} queued Move Order(s)`);
    const queueMap = new Map(queue.map((q) => [String(q.moveOrderNo), q]));
    for (let pi = 0; pi < targetPositions.length; pi++) {
      const pos = targetPositions[pi];
      logWork("MO", "info", `[${pi + 1}/${targetPositions.length} · ${pctOf(pi + 1, targetPositions.length)}%] Scanning position: ${pos.name}...`);
      const rows = await scrapePosition(page, pos.id, pos.name, queueMap, dryRun, results);
      logWork("MO", "info", `[${pi + 1}/${targetPositions.length} · ${pctOf(pi + 1, targetPositions.length)}%] ${pos.name}: ${rows.length} Move Order(s)`);
      allItems.push(...rows);
    }

    const snapshot = {
      updatedAt: new Date().toISOString(),
      source: "https://erpservice.waltonbd.com/webs/1225/ (Move Order Approval — Playwright)",
      account: creds.username,
      positions: targetPositions,
      items: allItems,
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(MOVE_ORDERS_FILE, JSON.stringify(snapshot, null, 2), "utf8");
    logWork("MO", "ok", `Move Order sync complete · ${allItems.length} item(s) · ${results.length}/${queue.length} queued processed`);

    return {
      ok: true,
      dryRun,
      syncedAt: snapshot.updatedAt,
      account: creds.username,
      count: allItems.length,
      results,
    };
  } finally {
    await browser.close();
  }
}

module.exports = { runWebsMoveOrderSync };
