const { chromium } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");
const { decryptWebsCredentialInMemory } = require("./credentials");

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

  const rawRows = await page.evaluate(() => {
    const tbl = document.querySelector("table#replace_id");
    if (!tbl) return [];
    const out = [];
    for (const tr of tbl.querySelectorAll("tbody tr")) {
      const tds = Array.from(tr.querySelectorAll("td")).map((td) => (td.innerText || "").replace(/\s+/g, " ").trim());
      if (tds.length < 15) continue;
      const detailLink = Array.from(tr.querySelectorAll("a")).find((a) => /show_approval/i.test(a.getAttribute("href") || ""));
      const href = detailLink ? (detailLink.getAttribute("href") || "") : "";
      const idMatch = href.match(/show_approval\/(\d+)/i);
      const reqId = idMatch ? idMatch[1] : "";
      out.push({ tds, href, reqId });
    }
    return out;
  });

  return rawRows.map((r, idx) => {
    const t = r.tds;
    // Observed live WCRM column layout in table#replace_id:
    // 0:SL, 4:SR, 5:Barcode/IMEI, 6:Product, 7:DiscountType(ALL_CSM/EXCEPT_CSM/SPECIAL_CASES), 8:CustomerType,
    // 9:Status(HOM_RECOMMENDATION), 10:Final%, 11:Bill, 12:DiscountAmt, 13:PayableAmt,
    // 14:ReferenceId, 15:SpecialReferer, 16:Date, 17:CSM, 18:CreatedById
    const sr = String(t[4] || "").trim();
    const barcode = String(t[5] || "").trim();
    const product = String(t[6] || "").trim();
    const discountType = String(t[7] || "").trim();
    const customerType = String(t[8] || "").trim();
    const stageStatus = String(t[9] || "").trim();
    const finalPct = parseNum(t[10]);
    const bill = parseNum(t[11]);
    const discAmt = parseNum(t[12]);
    const payable = parseNum(t[13]);
    const referenceId = String(t[14] || "").trim();
    const specialReferer = String(t[15] || "").trim();
    const createdAt = String(t[16] || "").trim();
    const csm = String(t[17] || "").trim();
    const creatorId = String(t[18] || "").trim();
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

    await loginCrm(page, creds);

    // 1. Process queued actions first (on each item's exact /discountAprvl/show_approval/<id> page)
    for (const qItem of queue) {
      const reqId = String(qItem.reqId || "").trim();
      const sr = String(qItem.sr || "").trim();
      const action = String(qItem.action || "approve").toLowerCase();
      const remarks = String(qItem.remarks || "");
      const finalPct = qItem.finalPercentage !== undefined && qItem.finalPercentage !== "" ? Number(qItem.finalPercentage) : null;
      const detailUrl = qItem.detailUrl || (reqId ? `${CRM_BASE_URL}/discountAprvl/show_approval/${reqId}` : "");

      if (!detailUrl) {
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
          results.push({ sr, reqId, action, outcome: "permission_blocked", message: "Approved button not visible on Details page." });
        } else if (dryRun) {
          const hasPct = await pctInput.isVisible().catch(() => false);
          results.push({
            sr, reqId, action, outcome: "dry_run_ready",
            message: `Verified Approved button${hasPct ? ` + finalPercentage=${finalPct ?? "(not set)"}` : ""} ready for SR ${sr} (Dry Run).`,
          });
        } else if (finalPct === null || !Number.isFinite(finalPct) || finalPct < 0 || finalPct > 100) {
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
            results.push({
              sr, reqId, action, outcome: "submitted",
              message: `WCRM: ${dialogMsgs.join(" | ")}`,
            });
          } else {
            results.push({
              sr, reqId, action, outcome: "blocked",
              message: `Approval did not trigger confirm dialog for SR ${sr} (check required fields).`,
            });
          }
        }
      } else if (action === "deny") {
        const ready = await denyBtn.waitFor({ state: "visible", timeout: 6000 }).then(() => true).catch(() => false);
        if (!ready) {
          results.push({ sr, reqId, action, outcome: "permission_blocked", message: "Denied button not visible on Details page." });
        } else if (dryRun) {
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
            results.push({
              sr, reqId, action, outcome: "submitted",
              message: `WCRM: ${dialogMsgs.join(" | ")}`,
            });
          } else {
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

    const items = await scrapeDiscountTable(page);
    for (const item of items) {
      const prev = prevBySr.get(String(item.sr));
      if (prev && prev.willApprove) {
        item.willApprove = prev.willApprove;
        item.discountType = prev.discountType || item.discountType;
        item.stageStatus = prev.stageStatus || item.stageStatus;
        if (Array.isArray(prev.history) && prev.history.length) item.history = prev.history;
        Object.assign(item, classifyDiscountRule(item));
      } else {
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
