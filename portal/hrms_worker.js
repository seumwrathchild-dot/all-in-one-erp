const { chromium } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");
const { decryptWebsCredentialInMemory } = require("./credentials");
const { logWork } = require("./work_log");

const HRMS_BASE = "https://hrms.waltonbd.com";
const HRMS_LOGIN_URL = `${HRMS_BASE}/HRMS/`;
const HRMS_HOME_URL = `${HRMS_BASE}/HRMS/aclUsr/home`;
const DATA_DIR = path.join(__dirname, "data");
const HRMS_SNAPSHOT = path.join(DATA_DIR, "hrms_approvals.json");

function normUrl(href, base = HRMS_BASE) {
  if (!href) return "";
  try {
    return href.startsWith("http") ? href : new URL(href, base).href;
  } catch {
    return "";
  }
}

async function loginHrms(page, creds) {
  await page.goto(HRMS_LOGIN_URL, { waitUntil: "domcontentloaded" });
  const passInput = page.locator('input#password, input[type="password"]').first();
  if (await passInput.waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false)) {
    const userInput = page.locator('input#username, input[type="text"], input[name*="user" i]').first();
    await userInput.fill(creds.username);
    await passInput.fill(creds.password);
    await Promise.all([
      page.waitForLoadState("domcontentloaded").catch(() => {}),
      passInput.press("Enter"),
    ]);
    await page.waitForTimeout(1500);
  }
  await page.goto(HRMS_HOME_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  if (await page.locator('input#password').isVisible().catch(() => false)) {
    throw new Error("HRMS login failed — please check your saved Employee ID & HRMS password in Settings.");
  }
}

async function parseQueueHtml(parsePage, html, category, eventLabel, queueLocation) {
  await parsePage.setContent(html, { waitUntil: "domcontentloaded" });
  return parsePage.evaluate(({ cat, ev, qLoc, base }) => {
    const out = [];
    const tables = [...document.querySelectorAll("table")];
    for (const tbl of tables) {
      const ths = [...tbl.querySelectorAll("thead th, tr:first-child th")].map((th) =>
        (th.innerText || "").replace(/\s+/g, " ").trim().toLowerCase()
      );
      if (!ths.length) continue;
      const idx = (pred) => ths.findIndex(pred);
      const iApp = idx((h) => h.includes("application by"));
      const iCode = idx((h) => h === "code" || h.includes("ref"));
      const iOu = idx((h) => h.includes("operating unit"));
      const iProd = idx((h) => h.includes("product"));
      const iDept = idx((h) => h.includes("department"));
      const iSec = idx((h) => h === "section");
      const iSubSec = idx((h) => h.includes("sub section"));
      const iLoc = idx((h) => h.includes("location"));
      const iDate = idx((h) => h.includes("submit date"));
      const iShow = idx((h) => h.includes("show") || h.includes("detail"));
      const iStat = idx((h) => h.includes("request status"));
      const iRem = idx((h) => h.includes("remain day"));
      const iNote = idx((h) => h.includes("remark"));
      if (iCode < 0 && iShow < 0) continue;

      const trs = [...tbl.querySelectorAll("tbody tr")];
      for (const tr of trs) {
        const textAll = (tr.innerText || "").replace(/\s+/g, " ").trim();
        if (!textAll || /no data found/i.test(textAll)) continue;
        const tds = [...tr.querySelectorAll("td")];
        if (tds.length < 3) continue;
        const get = (i) => (i >= 0 && i < tds.length ? (tds[i].innerText || "").replace(/\s+/g, " ").trim() : "");
        let detailHref = "";
        if (iShow >= 0 && tds[iShow]) {
          const a = tds[iShow].querySelector("a[href]");
          if (a) detailHref = a.getAttribute("href") || "";
        }
        if (!detailHref) {
          const a = [...tr.querySelectorAll("a[href]")].find((x) => /show|detail/i.test((x.innerText || "") + " " + (x.getAttribute("href") || "")));
          if (a) detailHref = a.getAttribute("href") || "";
        }
        const refNo = get(iCode);
        if (!refNo && !detailHref) continue;
        const fullUrl = detailHref ? (detailHref.startsWith("http") ? detailHref : new URL(detailHref, base).href) : "";
        out.push({
          refNo: refNo || detailHref.split("/").pop(),
          applicant: get(iApp),
          operatingUnit: get(iOu),
          product: get(iProd),
          department: get(iDept),
          section: get(iSec),
          subSection: get(iSubSec),
          location: get(iLoc) || qLoc || "",
          submitDate: get(iDate),
          requestStatus: get(iStat),
          remainDays: get(iRem),
          queueRemarks: get(iNote),
          detailUrl: fullUrl,
          type: cat,
          event: ev || "",
        });
      }
    }
    return out;
  }, { cat: category, ev: eventLabel, qLoc: queueLocation, base: HRMS_BASE });
}

async function parseDetailsHtml(parsePage, html) {
  await parsePage.setContent(html, { waitUntil: "domcontentloaded" });
  return parsePage.evaluate(() => {
    const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const aliveEl = [...document.querySelectorAll("*")].find(
      (el) => el.children.length === 0 && /will alive/i.test(el.innerText || "")
    );
    const aliveText = aliveEl ? clean(aliveEl.innerText) : "";
    const aprvBtn = document.querySelector("#PROC_APRV");
    const denyBtn = document.querySelector("#PROC_DEND");
    const canApprove = !!aprvBtn;
    const approveLabel = aprvBtn ? clean(aprvBtn.getAttribute("value") || aprvBtn.innerText) || "Recommend" : "Recommend";
    const canDeny = !!denyBtn;

    const seenKeys = new Set();
    const fields = [];
    const pushField = (label, value) => {
      const l = clean(label).replace(/:$/, "");
      const v = clean(value);
      if (!l || !v || l.length > 60) return;
      if (/^null(\(null\))?$/i.test(v)) return;
      const key = l.toLowerCase();
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      fields.push({ label: l, value: v });
    };

    // Header summary lines: "Reference No: LV-..."
    document.querySelectorAll(".col-sm-12.text-right, .col-md-12.text-right").forEach((el) => {
      const txt = clean(el.innerText);
      const m = txt.match(/^([^:]{2,40}):\s*(.+)$/);
      if (m) pushField(m[1], m[2]);
    });

    // Two-column detail key/value pairs (.col-sm-4 + .col-sm-8 / .col-md-4 + .col-md-8)
    document.querySelectorAll(".row").forEach((row) => {
      const kids = [...row.children];
      for (let i = 0; i < kids.length - 1; i++) {
        const a = kids[i];
        const b = kids[i + 1];
        const ac = a.className || "";
        const bc = b.className || "";
        if (/(col-(sm|md|lg)-[234])/.test(ac) && /(col-(sm|md|lg)-[6789])/.test(bc)) {
          const lbl = clean(a.innerText);
          if (lbl && lbl.length <= 45) pushField(lbl, clean(b.innerText));
        }
      }
    });

    // Detail tables (Overtime line items, Leave Status, Approver Status, etc.)
    const tables = [];
    document.querySelectorAll("table").forEach((t) => {
      const allRows = [...t.querySelectorAll("tr")];
      if (allRows.length < 2) return;
      const headers = [...allRows[0].querySelectorAll("th, td")].map((c) => clean(c.innerText));
      const bodyRows = allRows
        .slice(1)
        .map((tr) => [...tr.querySelectorAll("th, td")].map((c) => clean(c.innerText)))
        .filter((r) => r.some((x) => x));
      if (!headers.some((x) => x) || !bodyRows.length) return;
      let title = "";
      let prev = t.previousElementSibling;
      for (let steps = 0; steps < 3 && prev; steps++, prev = prev.previousElementSibling) {
        const pt = clean(prev.innerText);
        if (pt && pt.length <= 50) { title = pt; break; }
      }
      tables.push({ title, headers, rows: bodyRows.slice(0, 30) });
    });

    const pickVal = (regex) => {
      const hit = fields.find((f) => regex.test(f.label));
      return hit ? hit.value : "";
    };
    const parts = [
      pickVal(/leave type/i),
      pickVal(/leave duration|tour duration|date/i),
      pickVal(/destination|place|visit/i),
      pickVal(/reason|purpose|remarks/i),
    ].filter(Boolean);

    let summary = parts.join(" · ");
    if (!summary) {
      const otTable = tables.find((t) => t.headers.some((h) => /ot|hour|reason|in time/i.test(h)));
      if (otTable && otTable.rows[0]) {
        summary = otTable.rows[0].filter((x) => x && x.length < 60).slice(0, 4).join(" · ");
      }
    }

    return {
      aliveText,
      canApprove,
      approveLabel,
      canDeny,
      fields: fields.slice(0, 30),
      tables: tables.slice(0, 6),
      summary: summary.slice(0, 260),
    };
  });
}

async function runHrmsSync({ queue = [], dryRun = true } = {}) {
  const creds = decryptWebsCredentialInMemory();
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const parsePage = await context.newPage();
  page.setDefaultTimeout(30000);
  parsePage.setDefaultTimeout(15000);

  const results = [];
  try {
    logWork("HRMS", "info", "Authenticating @ hrms.waltonbd.com...");
    await loginHrms(page, creds);
    logWork("HRMS", "ok", `Authenticated as ${creds.username} · checking ${queue.length} queued item(s)`);

    // 1. Process queued actions (Dry Run by default!)
    const pctOf = (i, n) => (n > 0 ? Math.round((i / n) * 100) : 100);
    for (let qi = 0; qi < queue.length; qi++) {
      const q = queue[qi];
      const qIdx = qi + 1;
      const qPct = pctOf(qIdx, queue.length);
      const refNo = String(q.refNo || "").trim();
      const action = String(q.action || "").trim().toLowerCase();
      const comment = String(q.comment || "").trim();
      const detailUrl = normUrl(q.detailUrl, HRMS_BASE);
      if (!refNo || !["approve", "deny"].includes(action)) continue;

      if (dryRun) {
        logWork("HRMS", "info", `[${qIdx}/${queue.length} · ${qPct}%] [DRY RUN] Would ${action === "deny" ? "Deny" : "Recommend"} ${refNo}`);
        results.push({
          refNo,
          action,
          outcome: "dry_run",
          message: `Dry Run — would ${action === "deny" ? "Deny" : "Recommend/Approve"}${comment ? ` with "${comment}"` : ""}`,
        });
        continue;
      }

      logWork("HRMS", "write", `[${qIdx}/${queue.length} · ${qPct}%] ${refNo} → Opening Details & clicking ${action === "deny" ? "#PROC_DEND (Deny)" : "#PROC_APRV (Recommend)"}`);

      if (!detailUrl) {
        logWork("HRMS", "warn", `[${qIdx}/${queue.length} · ${qPct}%] ${refNo} → SKIPPED (missing Details URL)`);
        results.push({ refNo, action, outcome: "skipped", message: "Missing Details URL." });
        continue;
      }

      try {
        await page.goto(detailUrl, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(800);
        const btnSel = action === "deny" ? "#PROC_DEND" : "#PROC_APRV";
        const btn = page.locator(btnSel).first();
        if (!(await btn.isVisible().catch(() => false))) {
          logWork("HRMS", "warn", `[${qIdx}/${queue.length} · ${qPct}%] ${refNo} → SKIPPED (no approval button)`);
          results.push({
            refNo,
            action,
            outcome: "skipped",
            message: "No approval button available (own request or already processed).",
          });
          continue;
        }
        if (comment) {
          const ta = page.locator('textarea#remarks, textarea[name="remarks"]').first();
          if (await ta.isVisible().catch(() => false)) await ta.fill(comment);
        }
        page.once("dialog", (d) => d.accept().catch(() => {}));
        await Promise.all([
          page.waitForLoadState("domcontentloaded").catch(() => {}),
          btn.click(),
        ]);
        await page.waitForTimeout(1500);
        const verify = await page.evaluate((empId) => {
          const txt = (document.body.innerText || "").replace(/\s+/g, " ");
          const hasSuccess = /\bsuccess\b/i.test(txt);
          const hasAprvBtn = !!document.querySelector("#PROC_APRV");
          const hasEmpApproved = new RegExp(`\\b${empId}\\b[^|]{0,80}(APPROVED|DENIED|REJECTED|RECOMMENDED)`, "i").test(txt);
          return { hasSuccess, hasAprvBtn, hasEmpApproved };
        }, creds.username);

        if (verify.hasSuccess || verify.hasEmpApproved || !verify.hasAprvBtn) {
          logWork("HRMS", "ok", `[${qIdx}/${queue.length} · ${qPct}%] ${refNo} verified ${action.toUpperCase()} on HRMS`);
          results.push({
            refNo,
            action,
            outcome: "submitted",
            message: verify.hasEmpApproved ? "Verified on HRMS approver table." : "Submitted.",
          });
        } else {
          logWork("HRMS", "warn", `[${qIdx}/${queue.length} · ${qPct}%] ${refNo} clicked, but approval button still visible — check HRMS`);
          results.push({
            refNo,
            action,
            outcome: "uncertain",
            message: "Action clicked, but approval button is still present — verify in HRMS before retrying.",
          });
        }
      } catch (err) {
        logWork("HRMS", "err", `[${qIdx}/${queue.length} · ${qPct}%] ${refNo} error: ${err.message || "failed"}`);
        results.push({ refNo, action, outcome: "error", message: err.message || "Execution error." });
      }
    }

    // 2. Crawl Home Notification Panel across all categories
    await page.goto(HRMS_HOME_URL, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1500);

    const notifPanel = page.locator(".panel", { hasText: "Notification Panel" }).first();
    const catLinks = notifPanel.locator(".panel .panel-heading a");
    const catCount = await catLinks.count();
    logWork("HRMS", "info", `Scanning ${catCount} notification categories...`);
    const subQueues = [];

    for (let i = 0; i < catCount; i++) {
      const a = catLinks.nth(i);
      const category = (await a.innerText()).replace(/\s+/g, " ").trim();
      const href = (await a.getAttribute("href")) || "";
      const targetId = href.replace(/^#/, "");
      await a.click();
      await page.waitForTimeout(400);
      if (targetId) {
        await page.locator(`#${targetId} table`).first().waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
      }
      await page.waitForTimeout(300);

      const rows = await page.evaluate((tid) => {
        const box = tid ? document.getElementById(tid) : null;
        if (!box) return [];
        const out = [];
        box.querySelectorAll("table tr").forEach((tr) => {
          const tds = [...tr.querySelectorAll("td")].map((td) => (td.innerText || "").replace(/\s+/g, " ").trim());
          const link = tr.querySelector("a[href]");
          const h = link ? link.getAttribute("href") : "";
          if (h && h !== "#" && !/^javascript:/i.test(h)) {
            out.push({
              location: tds[0] || "",
              event: (link.innerText || tds[1] || "").replace(/\s+/g, " ").trim(),
              limit: tds[2] || "",
              href: h,
            });
          }
        });
        return out;
      }, targetId);

      logWork("HRMS", "info", `[${i + 1}/${catCount} · ${pctOf(i + 1, catCount)}%] ${category} (${rows.length} queue link(s))`);
      for (const r of rows) {
        subQueues.push({ category, ...r, url: normUrl(r.href, HRMS_HOME_URL) });
      }
    }

    // Fetch unique sub-queue pages
    const seenQueueUrls = new Set();
    const rawItems = [];
    for (const sq of subQueues) {
      if (!sq.url || seenQueueUrls.has(sq.url)) continue;
      seenQueueUrls.add(sq.url);
      try {
        const resp = await page.request.get(sq.url);
        if (!resp.ok()) continue;
        const html = await resp.text();
        if (/id="password"/i.test(html) && /_action_authenticate/i.test(html)) continue;
        const parsed = await parseQueueHtml(parsePage, html, sq.category, sq.event, sq.location);
        rawItems.push(...parsed);
      } catch {}
    }

    // Deduplicate pending items by refNo + detailUrl
    const seenItemKeys = new Set();
    const items = [];
    for (const it of rawItems) {
      const k = `${it.type}|${it.refNo}|${it.detailUrl}`;
      if (seenItemKeys.has(k)) continue;
      seenItemKeys.add(k);
      items.push(it);
    }

    // Fetch Details pages in parallel batches of 6 for speed
    const BATCH = 6;
    const htmlByIdx = new Array(items.length).fill("");
    logWork("HRMS", "info", `Found ${items.length} pending HRMS item(s) · fetching details...`);
    for (let i = 0; i < items.length; i += BATCH) {
      const slice = items.slice(i, i + BATCH);
      await Promise.all(
        slice.map(async (it, off) => {
          if (!it.detailUrl) return;
          try {
            const resp = await page.request.get(it.detailUrl);
            if (!resp.ok()) return;
            const html = await resp.text();
            if (/id="password"/i.test(html) && /_action_authenticate/i.test(html)) return;
            htmlByIdx[i + off] = html;
          } catch {}
        })
      );
      const done = Math.min(i + slice.length, items.length);
      const refs = slice.map((x) => x.refNo).filter(Boolean);
      logWork("HRMS", "info", `HRMS details [${done}/${items.length} · ${pctOf(done, items.length)}%] (${refs.slice(0, 3).join(", ")}${refs.length > 3 ? "…" : ""})`);
    }

    // Parse Details HTML sequentially on scratch parsePage
    const finalItems = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      let details = {
        aliveText: "",
        canApprove: false,
        approveLabel: "Recommend",
        canDeny: false,
        fields: [],
        tables: [],
        summary: "",
      };
      if (htmlByIdx[i]) {
        try {
          details = await parseDetailsHtml(parsePage, htmlByIdx[i]);
        } catch {}
      }
      finalItems.push({
        id: `hrms-${it.refNo}-${i}`,
        ...it,
        ...details,
      });
    }

    const typeCounts = {};
    for (const it of finalItems) {
      typeCounts[it.type] = (typeCounts[it.type] || 0) + 1;
    }
    const types = Object.entries(typeCounts).map(([name, count]) => ({ name, count }));

    const snapshot = {
      ok: true,
      updatedAt: new Date().toISOString(),
      totalCount: finalItems.length,
      types,
      items: finalItems,
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(HRMS_SNAPSHOT, JSON.stringify(snapshot, null, 2), "utf8");
    logWork("HRMS", "ok", `HRMS sync complete · ${finalItems.length} pending · ${results.length}/${queue.length} queued processed`);

    return { ...snapshot, dryRun, results };
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { runHrmsSync };
