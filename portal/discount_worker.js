const { chromium } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");
const { decryptWebsCredentialInMemory } = require("./credentials");
const { logWork } = require("./work_log");

const CRM_BASE_URL = "https://crm.waltonbd.com";
const CRM_DISCOUNT_URL = `${CRM_BASE_URL}/DiscountAprvl/discount_approval`;
const DATA_DIR = path.join(__dirname, "data");
const DISC_SNAPSHOT = path.join(DATA_DIR, "discounts.json");

function parseNum(raw) {
  const s = String(raw || "").replace(/[^0-9.-]/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function classifyDiscountRule(item) {
  const dType = String(item.discountType || "").trim().toUpperCase();
  const willApprove = String(item.willApprove || "").trim();
  const status = String(item.stageStatus || "").trim().toUpperCase();
  const has16271 = /\(\s*16271\s*\)/.test(willApprove) || willApprove === "16271";
  const has4498 = /\(\s*4498\s*\)/.test(willApprove) || willApprove === "4498";

  if (dType === "SPECIAL_CASES") {
    return {
      ruleId: "rule1_special_cases",
      ruleLabel: "Rule 1 · SPECIAL_CASES",
      suggestedAction: "deny",
      suggestedRemarks: "নতুন করে রেইজ করুন।",
    };
  }
  if (has16271) {
    return {
      ruleId: "rule2_will_approve_16271",
      ruleLabel: "Rule 2 · Will Approve (16271)",
      suggestedAction: "deny",
      suggestedRemarks: "",
    };
  }
  if (has4498 && /HOM_RECOMMENDATION|HOD/i.test(status)) {
    return {
      ruleId: "rule3_hod_4498",
      ruleLabel: "Rule 3 · HOD / Will Approve (4498)",
      suggestedAction: "deny",
      suggestedRemarks: "",
    };
  }
  return {
    ruleId: "rule5_approve",
    ruleLabel: "Standard Approve",
    suggestedAction: "approve",
    suggestedRemarks: "",
  };
}

async function loginCrm(page, creds) {
  await page.goto(CRM_BASE_URL, { waitUntil: "domcontentloaded" });
  const passInput = page.locator('input[type="password"]').first();
  if (await passInput.waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false)) {
    const userInput = page.locator('input[type="text"], input[name*="user" i], input[name*="emp" i]').first();
    await userInput.fill(creds.username);
    await passInput.fill(creds.password);
    const loginBtn = page.locator('button[type="submit"], input[type="submit"], button:has-text("Login"), button:has-text("Sign in")').first();
    await Promise.all([
      page.waitForLoadState("domcontentloaded"),
      loginBtn.click(),
    ]);
    await page.waitForTimeout(2000);
  }
}

async function scrapeDiscountTable(page) {
  await page.goto(CRM_DISCOUNT_URL, { waitUntil: "domcontentloaded" });
  await page.locator("table#replace_id tbody tr").first().waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1000);

  const { rawRows, colMap } = await page.evaluate(() => {
    const tbl = document.querySelector("table#replace_id");
    if (!tbl) return { rawRows: [], colMap: {} };
    const ths = Array.from(tbl.querySelectorAll("thead th, thead td")).map((th) =>
      (th.innerText || "").replace(/\s+/g, " ").trim().toLowerCase()
    );
    const find = (preds, fallback) => {
      const idx = ths.findIndex((h) => preds.some((p) => p(h)));
      return idx >= 0 ? idx : fallback;
    };
    const colMap = {
      sr: find([(h) => h.includes("service") && h.includes("no"), (h) => h === "sr" || h.includes("sr no")], 4),
      barcode: find([(h) => h.includes("barcode") || h.includes("imei") || h.includes("serial")], 5),
      product: find([(h) => h.includes("product") && !h.includes("type")], 6),
      discountType: find([(h) => h.includes("discount") && h.includes("type")], 7),
      customerType: find([(h) => h.includes("customer") && h.includes("type")], 8),
      stageStatus: find([(h) => h === "status" || h.includes("approval status") || h.includes("stage")], 9),
      finalPct: find([(h) => h.includes("final") || h.includes("%")], 10),
      bill: find([(h) => h.includes("bill") || h.includes("invoice")], 11),
      discAmt: find([(h) => (h.includes("discount") && h.includes("amt")) || (h.includes("discount") && h.includes("amount"))], 12),
      payable: find([(h) => h.includes("payable") || h.includes("taken") || h.includes("net")], 13),
      referenceId: find([(h) => h.includes("reference")], 14),
      specialReferer: find([(h) => h.includes("special") && h.includes("refer")], 15),
      createdAt: find([(h) => h.includes("date") || h.includes("created")], 16),
      csm: find([(h) => h === "csm" || h.includes("service point") || h.includes("branch")], 17),
      creatorId: find([(h) => h.includes("created by") || h.includes("creator")], 18),
    };
    const out = [];
    for (const tr of tbl.querySelectorAll("tbody tr")) {
      const tds = Array.from(tr.querySelectorAll("td")).map((td) => (td.innerText || "").replace(/\s+/g, " ").trim());
      if (tds.length < 10) continue;
      const detailLink = Array.from(tr.querySelectorAll("a")).find((a) => /show_approval/i.test(a.getAttribute("href") || ""));
      const href = detailLink ? (detailLink.getAttribute("href") || "") : "";
      const idMatch = href.match(/show_approval\/(\d+)/i);
      const reqId = idMatch ? idMatch[1] : "";
      out.push({ tds, href, reqId });
    }
    return { rawRows: out, colMap };
  });

  return rawRows.map((r, idx) => {
    const t = r.tds;
    const get = (k, fb) => String(t[colMap[k] !== undefined ? colMap[k] : fb] || "").trim();
    const sr = get("sr", 4);
    const barcode = get("barcode", 5);
    const product = get("product", 6);
    const discountType = get("discountType", 7);
    const customerType = get("customerType", 8);
    const stageStatus = get("stageStatus", 9);
    const finalPct = parseNum(get("finalPct", 10));
    const bill = parseNum(get("bill", 11));
    const discAmt = parseNum(get("discAmt", 12));
    const payable = parseNum(get("payable", 13));
    const referenceId = get("referenceId", 14);
    const specialReferer = get("specialReferer", 15);
    const createdAt = get("createdAt", 16);
    const csm = get("csm", 17);
    const creatorId = get("creatorId", 18);
    const detailUrl = r.href ? (r.href.startsWith("http") ? r.href : `${CRM_BASE_URL}${r.href}`) : "";

    const base = {
      id: r.reqId ? `wcrm-${r.reqId}` : `wcrm-row-${sr}-${idx}`,
      reqId: r.reqId,
      sr,
      barcode,
      product,
      discountType,
      customerType,
      stageStatus,
      detailUrl,
      customer: csm || product || sr,
      csm,
      creator: creatorId || "",
      referenceId,
      specialReferer,
      willApprove: "",
      createdAt,
      invoiceAmount: bill,
      billAmount: bill,
      discountAmount: discAmt,
      payableAmount: payable,
      proposedDiscount: finalPct,
      finalDiscountPct: finalPct,
      editedDiscount: discAmt,
      status: "pending",
      remarks: "",
    };
    const rule = classifyDiscountRule(base);
    return { ...base, ...rule, remarks: rule.suggestedRemarks || "" };
  }).filter((it) => it.sr);
}

function stripTagsToText(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|label)>/gi, "\n")
    .replace(/<\/(td|th)>/gi, " | ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n");
}

async function enrichDiscountDetail(page, item) {
  if (!item.detailUrl) return;
  try {
    const resp = await page.request.get(item.detailUrl, { timeout: 15000 });
    if (!resp.ok()) return;
    const html = await resp.text();
    const text = stripTagsToText(html);
    const pick = (re) => {
      const m = text.match(re);
      return m ? m[1].replace(/\|/g, "").replace(/\s+/g, " ").trim() : "";
    };
    const willApprove = pick(/Will\s+Approve:\s*([^\n]+)/i);
    const discountType = pick(/Discount\s+Type:\s*([^\n]+)/i);
    const stageStatus = pick(/Approval\s+Status:\s*([^\n]+)/i);
    const finalPctStr = pick(/Final\s+Approved\s+Discount\s+Percentage\s*\(%\):\s*([0-9.]+)/i);
    const refId = pick(/Reference\s+ID:\s*([^\n]+)/i);
    const specRef = pick(/Special\s+Referer\s+Name:\s*([^\n]+)/i);
    const bmRem = pick(/BM\s+Remarks:\s*([^\n]+)/i);
    const discReason = pick(/Discount\s+Reason:\s*([^\n]+)/i);
    const srDetail = pick(/(?:Service\s*(?:No|Number|Req\.?)|SR\s*(?:No|#)?)\s*:\s*([A-Z0-9-]{5,})/i);
    const prodDetail = pick(/Product(?:\s+Name)?\s*:\s*([^\n]+)/i);
    const custName = pick(/Customer\s+Name\s*:\s*([^\n]+)/i);
    const custPhone = pick(/(?:Customer\s+)?(?:Mobile|Phone|Contact)\s*:\s*([+0-9 -]{8,})/i);
    const billDetail = parseNum(pick(/(?:Total\s+)?(?:Bill|Invoice)\s*Amount\s*:\s*([0-9,.]+)/i));
    const discDetail = parseNum(pick(/Discount\s+Amount\s*:\s*([0-9,.]+)/i));
    const payDetail = parseNum(pick(/(?:Payable|Taken|Net)\s+Amount\s*:\s*([0-9,.]+)/i));
    const csmDetail = pick(/(?:Service\s+Point|CSM|Branch)\s*:\s*([^\n]+)/i);

    if (srDetail) item.sr = srDetail;
    if (prodDetail) item.product = prodDetail;
    if (custName) item.customer = custName;
    if (custPhone) item.phone = custPhone;
    if (billDetail > 0) { item.billAmount = billDetail; item.invoiceAmount = billDetail; }
    if (discDetail > 0) { item.discountAmount = discDetail; item.editedDiscount = discDetail; }
    if (payDetail > 0) item.payableAmount = payDetail;
    if (csmDetail) item.csm = csmDetail;
    if (willApprove) item.willApprove = willApprove;
    if (discountType) item.discountType = discountType;
    if (stageStatus) item.stageStatus = stageStatus;
    if (finalPctStr && Number.isFinite(Number(finalPctStr))) item.finalDiscountPct = Number(finalPctStr);
    if (refId) item.referenceId = refId;
    if (specRef) item.specialReferer = specRef;
    if (bmRem || discReason) item.detailReason = bmRem || discReason;

    // Parse Approval History rows
    const histRows = [];
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    let inHist = false;
    for (const line of lines) {
      if (/^Approval\s+History/i.test(line)) { inHist = true; continue; }
      if (inHist) {
        if (/^(PARTIAL|Approval\s+Remarks|Discount\s+Percentage)/i.test(line)) break;
        if (/^Group\s*\|/i.test(line)) continue;
        const parts = line.split("|").map((p) => p.trim()).filter(Boolean);
        if (parts.length >= 3 && /recommendation|approval/i.test(parts[0])) {
          histRows.push({
            group: parts[0],
            signBy: parts[1] || "",
            status: parts[2] || "",
            date: parts[3] || "",
            remarks: parts[4] || "",
          });
        }
      }
    }
    if (histRows.length) item.history = histRows;

    // Re-classify rule using the true Details-page Will Approve & Discount Type
    const rule = classifyDiscountRule(item);
    Object.assign(item, rule);
    if (!item.remarks && rule.suggestedRemarks) item.remarks = rule.suggestedRemarks;
  } catch {}
}

async function runDiscountSync({ queue = [], dryRun = true, headless = true } = {}) {
  const creds = decryptWebsCredentialInMemory();
  const browser = await chromium.launch({ channel: "msedge", headless });
  const results = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(25000);

    logWork("DISC", "info", "Authenticating @ crm.waltonbd.com...");
    await loginCrm(page, creds);
    logWork("DISC", "ok", `Authenticated as ${creds.username} · checking ${queue.length} queued discount(s)`);

    // 1. Process queued actions first (on each item's exact /discountAprvl/show_approval/<id> page)
    const pctOf = (i, n) => (n > 0 ? Math.round((i / n) * 100) : 100);
    for (let qi = 0; qi < queue.length; qi++) {
      const qItem = queue[qi];
      const idx = qi + 1;
      const pct = pctOf(idx, queue.length);
      const reqId = String(qItem.reqId || "").trim();
      const sr = String(qItem.sr || "").trim();
      const srLabel = sr || reqId || `#${idx}`;
      const action = String(qItem.action || "approve").toLowerCase();
      const remarks = String(qItem.remarks || "");
      const finalPct = qItem.finalPercentage !== undefined && qItem.finalPercentage !== "" ? Number(qItem.finalPercentage) : null;
      const detailUrl = qItem.detailUrl || (reqId ? `${CRM_BASE_URL}/discountAprvl/show_approval/${reqId}` : "");

      logWork("DISC", dryRun ? "info" : "write", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → ${action.toUpperCase()}${action === "approve" && finalPct !== null ? ` (${finalPct}%)` : ""}${dryRun ? " [DRY RUN]" : ""}...`);

      if (!detailUrl) {
        logWork("DISC", "warn", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → BLOCKED (missing detail URL)`);
        results.push({ sr, reqId, action, outcome: "blocked", message: "Missing detail URL for request." });
        continue;
      }

      await page.goto(detailUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1500);

      const pctInput = page.locator('input[name="finalPercentage"]').first();
      const remInput = page.locator('input[name="remarks"], textarea[name="remarks"]').first();
      const approveBtn = page.locator('input[name="apporved"], input[name="approved"], button:has-text("Approved")').first();
      const denyBtn = page.locator('input[name="denied"], button:has-text("Denied")').first();

      if (action === "approve") {
        const ready = await approveBtn.waitFor({ state: "visible", timeout: 6000 }).then(() => true).catch(() => false);
        if (!ready) {
          logWork("DISC", "warn", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → PERMISSION BLOCKED (Approved button not visible)`);
          results.push({ sr, reqId, action, outcome: "permission_blocked", message: "Approved button not visible on Details page." });
        } else if (dryRun) {
          const hasPct = await pctInput.isVisible().catch(() => false);
          logWork("DISC", "ok", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → DRY RUN READY${hasPct ? ` (${finalPct ?? "no %"}%)` : ""}`);
          results.push({
            sr, reqId, action, outcome: "dry_run_ready",
            message: `Verified Approved button${hasPct ? ` + finalPercentage=${finalPct ?? "(not set)"}` : ""} ready for SR ${sr} (Dry Run).`,
          });
        } else if (finalPct === null || !Number.isFinite(finalPct) || finalPct < 0 || finalPct > 100) {
          logWork("DISC", "warn", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → MISSING % (valid 0–100 required)`);
          results.push({ sr, reqId, action, outcome: "missing_information", message: `Valid finalPercentage (0-100) required before approving SR ${sr}.` });
        } else {
          if (await pctInput.isVisible().catch(() => false)) {
            await pctInput.fill(String(finalPct));
          }
          if (remarks && (await remInput.isVisible().catch(() => false))) {
            await remInput.fill(remarks);
          }
          const dialogMsgs = [];
          const onDialog = async (d) => { dialogMsgs.push(d.message()); await d.accept().catch(() => {}); };
          page.on("dialog", onDialog);
          try {
            await Promise.all([
              page.waitForLoadState("domcontentloaded").catch(() => {}),
              approveBtn.click(),
            ]);
            await page.waitForTimeout(2500);
          } finally {
            page.off("dialog", onDialog);
          }
          if (dialogMsgs.length > 0) {
            logWork("DISC", "ok", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → APPROVED (${finalPct}%) · ${dialogMsgs.join(" | ").slice(0, 80)}`);
            results.push({
              sr, reqId, action, outcome: "submitted",
              message: `WCRM: ${dialogMsgs.join(" | ")}`,
            });
          } else {
            logWork("DISC", "warn", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → BLOCKED (no confirm dialog)`);
            results.push({
              sr, reqId, action, outcome: "blocked",
              message: `Approval did not trigger confirm dialog for SR ${sr} (check required fields).`,
            });
          }
        }
      } else if (action === "deny") {
        const ready = await denyBtn.waitFor({ state: "visible", timeout: 6000 }).then(() => true).catch(() => false);
        if (!ready) {
          logWork("DISC", "warn", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → PERMISSION BLOCKED (Denied button not visible)`);
          results.push({ sr, reqId, action, outcome: "permission_blocked", message: "Denied button not visible on Details page." });
        } else if (dryRun) {
          logWork("DISC", "ok", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → DRY RUN READY (DENY)`);
          results.push({
            sr, reqId, action, outcome: "dry_run_ready",
            message: `Verified Denied button${remarks ? ` + remarks="${remarks}"` : ""} ready for SR ${sr} (Dry Run).`,
          });
        } else {
          // WCRM marks input[name="finalPercentage"] as HTML5 required=true even for Deny!
          if (await pctInput.isVisible().catch(() => false)) {
            const curPct = await pctInput.inputValue().catch(() => "");
            if (!curPct) {
              const fillPct = (finalPct !== null && Number.isFinite(finalPct)) ? finalPct : 0;
              await pctInput.fill(String(fillPct));
            }
          }
          if (remarks && (await remInput.isVisible().catch(() => false))) {
            await remInput.fill(remarks);
          }
          const dialogMsgs = [];
          const onDialog = async (d) => { dialogMsgs.push(d.message()); await d.accept().catch(() => {}); };
          page.on("dialog", onDialog);
          try {
            await Promise.all([
              page.waitForLoadState("domcontentloaded").catch(() => {}),
              denyBtn.click(),
            ]);
            await page.waitForTimeout(2500);
          } finally {
            page.off("dialog", onDialog);
          }
          if (dialogMsgs.length > 0) {
            logWork("DISC", "ok", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → DENIED · ${dialogMsgs.join(" | ").slice(0, 80)}`);
            results.push({
              sr, reqId, action, outcome: "submitted",
              message: `WCRM: ${dialogMsgs.join(" | ")}`,
            });
          } else {
            logWork("DISC", "warn", `[${idx}/${queue.length} · ${pct}%] SR ${srLabel} → BLOCKED (no confirm dialog)`);
            results.push({
              sr, reqId, action, outcome: "blocked",
              message: `Deny did not trigger confirm dialog for SR ${sr} (check required fields).`,
            });
          }
        }
      }
    }

    // 2. Refresh full pending list from table#replace_id + enrich Will Approve from Details pages
    const prevSnap = fs.existsSync(DISC_SNAPSHOT)
      ? JSON.parse(fs.readFileSync(DISC_SNAPSHOT, "utf8"))
      : { items: [] };
    const prevBySr = new Map((prevSnap.items || []).map((i) => [String(i.sr), i]));

    logWork("DISC", "info", "Scanning live WCRM pending table...");
    const items = await scrapeDiscountTable(page);
    const toEnrich = items.filter((it) => !(prevBySr.get(String(it.sr))?.willApprove)).length;
    logWork("DISC", "info", `Found ${items.length} pending discount(s) · ${toEnrich} new to enrich`);
    let ei = 0;
    for (const item of items) {
      const prev = prevBySr.get(String(item.sr));
      if (prev && prev.willApprove) {
        item.willApprove = prev.willApprove;
        item.discountType = prev.discountType || item.discountType;
        item.stageStatus = prev.stageStatus || item.stageStatus;
        if (Array.isArray(prev.history) && prev.history.length) item.history = prev.history;
        Object.assign(item, classifyDiscountRule(item));
      } else {
        ei++;
        logWork("DISC", "info", `[${ei}/${toEnrich} · ${pctOf(ei, toEnrich)}%] Enriching SR ${item.sr} details...`);
        await enrichDiscountDetail(page, item);
      }
    }
    const snap = {
      updatedAt: new Date().toISOString(),
      source: `${CRM_DISCOUNT_URL} (Live WCRM Snapshot)`,
      account: creds.username,
      total: items.length,
      items,
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DISC_SNAPSHOT, JSON.stringify(snap, null, 2), "utf8");
    logWork("DISC", "ok", `Discount sync complete · ${items.length} pending · ${results.length}/${queue.length} queued processed`);

    return {
      ok: true,
      dryRun,
      syncedAt: snap.updatedAt,
      account: creds.username,
      total: items.length,
      ruleCounts: {
        specialCases: items.filter((i) => i.ruleId === "rule1_special_cases").length,
        willApprove16271: items.filter((i) => i.ruleId === "rule2_will_approve_16271").length,
        hod4498: items.filter((i) => i.ruleId === "rule3_hod_4498").length,
        standardApprove: items.filter((i) => i.ruleId === "rule5_approve").length,
      },
      results,
    };
  } finally {
    await browser.close();
  }
}

module.exports = { runDiscountSync };
