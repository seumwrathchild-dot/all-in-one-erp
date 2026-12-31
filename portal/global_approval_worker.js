const { chromium } = require("playwright-core");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { decryptWebsCredentialInMemory } = require("./credentials");
const { logWork } = require("./work_log");

const GA_LOGIN_URL = "https://gr.waltonbd.com/";
const GA_HOME_URL = "https://gr.waltonbd.com/index.php/operation";
const DATA_DIR = path.join(__dirname, "data");
const PDF_CACHE_ROOT = path.join(DATA_DIR, "pdf_cache");
const GA_SNAPSHOT = path.join(DATA_DIR, "global_approvals.json");
const RENDER_PY = path.join(__dirname, "render_pdf_pages.py");

function renderPdfBufferToCache(cacheId, pdfBuffer) {
  fs.mkdirSync(PDF_CACHE_ROOT, { recursive: true });
  const key = crypto.createHash("sha256").update(cacheId).digest("hex").slice(0, 16);
  const outDir = path.join(PDF_CACHE_ROOT, key);
  const metaPath = path.join(outDir, "meta.json");
  if (fs.existsSync(metaPath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (cached && cached.version === 3) return cached;
    } catch {}
  }
  fs.mkdirSync(outDir, { recursive: true });
  const localPdf = path.join(outDir, "source.pdf");
  fs.writeFileSync(localPdf, pdfBuffer);
  const out = execFileSync("python", [RENDER_PY, "--local", localPdf, outDir, key], {
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 5 * 1024 * 1024,
  });
  return JSON.parse(out);
}

function cacheRemotePdf(url) {
  try {
    const out = execFileSync("python", [RENDER_PY, url], { encoding: "utf8", timeout: 30000, maxBuffer: 5 * 1024 * 1024 });
    const res = JSON.parse(out);
    if (res && res.ok && Array.isArray(res.pages) && res.pages.length) return res;
  } catch {}
  return null;
}

async function ensureNotifPanel(page) {
  const badgeRow = page.locator('tr:has-text("Global Approval Notification")').first();
  const hasBadge = await badgeRow.waitFor({ state: "visible", timeout: 6000 }).then(() => true).catch(() => false);
  if (!hasBadge) {
    const notifLink = page.locator('a:has-text("Notification"), li:has-text("Notification") a').first();
    if (await notifLink.waitFor({ state: "visible", timeout: 4000 }).then(() => true).catch(() => false)) {
      await notifLink.click().catch(() => {});
      await badgeRow.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
    }
  }
}

async function openBadgeTable(page, typeLabel) {
  await ensureNotifPanel(page);
  const clicked = await page.evaluate((target) => {
    for (const tr of document.querySelectorAll("tr")) {
      const tds = tr.querySelectorAll("td");
      if (tds.length < 2) continue;
      const label = (tds[0].innerText || "").replace(/\s+/g, " ").trim();
      const match =
        (target === "Global Approval Notification" && label.includes("Global Approval Notification") && !label.includes("Forward")) ||
        (target === "Global Approval Forwarded by Me" && label.includes("Forwarded by Me")) ||
        (target === "Global Approval Forward Notification" && label.includes("Forward Notification"));
      if (match) {
        (tds[1].querySelector("span, a, button") || tds[1]).click();
        return label;
      }
    }
    return null;
  }, typeLabel);
  if (!clicked) return false;
  await page.locator("#dynamic-table").waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
  await page.locator("#dynamic-table tbody tr").first().waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
  const lenSel = page.locator('select[name="dynamic-table_length"]').first();
  if (await lenSel.waitFor({ state: "visible", timeout: 3000 }).then(() => true).catch(() => false)) {
    const opts = await lenSel.locator("option").evaluateAll((els) => els.map((o) => o.value));
    const best = opts.includes("-1") ? "-1" : opts.includes("100") ? "100" : opts[opts.length - 1];
    if (best) await lenSel.selectOption(best).catch(() => {});
    await page.waitForTimeout(1200);
  }
  return true;
}

function parseInsertBy(raw) {
  const s = String(raw || "").replace(/\s+/g, " ").trim();
  const m = s.match(/^(.*?)\s*\(\s*(\w+)\s*\)/);
  if (m) return { name: m[1].trim(), id: m[2].trim() };
  const m2 = s.match(/^(.*?)\s+(\d{4,})$/);
  if (m2) return { name: m2[1].trim(), id: m2[2].trim() };
  return { name: s, id: "" };
}

async function scrapeCurrentDynamicTable(page, typeLabel) {
  const headers = await page.evaluate(() =>
    Array.from(document.querySelectorAll("#dynamic-table thead th")).map((th) =>
      (th.innerText || "").replace(/\s+/g, " ").trim().toLowerCase()
    )
  ).catch(() => []);

  const idxOf = (re, fallback = -1) => {
    const i = headers.findIndex((h) => re.test(h));
    return i >= 0 ? i : fallback;
  };
  const codeIdx = idxOf(/\bcode\b/, 1);
  const prioIdx = idxOf(/priority/, -1);
  const subjIdx = idxOf(/subject/, 2);
  const insIdx = idxOf(/insert\s*by|created\s*by/, 3);
  const deptIdx = idxOf(/department/, -1);
  const deadIdx = idxOf(/deadline/, -1);
  const waitIdx = idxOf(/waiting|duration/, -1);

  const rawRows = await page.evaluate(() => {
    const out = [];
    for (const tr of document.querySelectorAll("#dynamic-table tbody tr")) {
      const tds = Array.from(tr.querySelectorAll("td"));
      if (tds.length < 3) continue;
      const texts = tds.map((td) => (td.innerText || "").replace(/\s+/g, " ").trim());
      if (texts.join(" ").toLowerCase().includes("no data available")) continue;
      const orderTd = tr.querySelector("td[data-order]");
      const orderVal = orderTd ? (orderTd.getAttribute("data-order") || "").trim() : "";
      out.push({ texts, orderVal });
    }
    return out;
  }).catch(() => []);

  const items = [];
  const defaultStatus = typeLabel === "Global Approval Forwarded by Me" ? "forwarded" : "pending";
  const prefix = typeLabel === "Global Approval Forwarded by Me" ? "ga-fbm" : typeLabel === "Global Approval Forward Notification" ? "ga-fn" : "ga-n";

  for (let i = 0; i < rawRows.length; i++) {
    const { texts, orderVal } = rawRows[i];
    const codeRaw = orderVal || (codeIdx >= 0 ? texts[codeIdx] : "");
    const m = String(codeRaw).match(/\b(\d{4,})\b/);
    const code = m ? m[1] : String(codeRaw).trim();
    if (!code) continue;

    const subject = subjIdx >= 0 && texts[subjIdx] ? texts[subjIdx] : (texts[2] || "");
    const ins = parseInsertBy(insIdx >= 0 ? texts[insIdx] : "");
    const priority = prioIdx >= 0 ? (texts[prioIdx] || "Regular") : "Regular";
    const department = deptIdx >= 0 ? (texts[deptIdx] || "") : "";
    const approvalDeadline = deadIdx >= 0 ? (texts[deadIdx] || "") : "";
    const waitingDuration = waitIdx >= 0 ? (texts[waitIdx] || "") : "";

    items.push({
      id: `${prefix}-${code}-${i}`,
      type: typeLabel,
      code,
      subject,
      insertedByName: ins.name,
      insertedById: ins.id,
      insertedAt: approvalDeadline || waitingDuration || "",
      priority,
      department,
      approvalDeadline,
      waitingDuration,
      status: defaultStatus,
      comment: "",
      detailText: [
        priority ? `Priority: ${priority}` : "",
        department ? `Dept: ${department}` : "",
        waitingDuration ? `Waiting: ${waitingDuration}` : "",
        approvalDeadline ? `Deadline: ${approvalDeadline}` : "",
      ].filter(Boolean).join(" · "),
      approvedBy: [],
      pendingBy: [{ name: "Seum Bin Rahman", id: "16271" }],
    });
  }
  return items;
}

async function scrapeModalDetails(page, snapItem) {
  const code = String(snapItem.code);
  try {
    // Capture metadata from modal text
    const meta = await page.evaluate(() => {
      const m = document.querySelector("#home4, .modal.in, .modal.show, .modal-body") || document.body;
      const text = (m.innerText || "").replace(/\r/g, "");
      const pick = (re) => {
        const hit = text.match(re);
        return hit ? hit[1].trim() : "";
      };
      const rows = [];
      for (const tbl of document.querySelectorAll("table")) {
        const hText = (tbl.querySelector("thead")?.innerText || "").toLowerCase();
        if (hText.includes("employee") || (hText.includes("name") && hText.includes("role") && hText.includes("status"))) {
          for (const tr of tbl.querySelectorAll("tbody tr")) {
            const tds = Array.from(tr.querySelectorAll("td")).map((td) => (td.innerText || "").replace(/\s+/g, " ").trim());
            if (tds.length >= 4) rows.push(tds);
          }
          break;
        }
      }
      return {
        le: pick(/\bLE:\s*([^\n]+)/i),
        ou: pick(/\bOU:\s*([^\n]+)/i),
        product: pick(/\bProduct:\s*([^\n]+)/i),
        costCenter: pick(/\bCost Center:\s*([^\n]+)/i),
        creatorMb: pick(/\bCreator Mobile:\s*([^\n]+)/i),
        description: pick(/\bRemarks\/Description:\s*([^\n]+)/i),
        approverRows: rows,
      };
    }).catch(() => null);

    if (meta) {
      if (meta.le) snapItem.le = meta.le;
      if (meta.ou) snapItem.ou = meta.ou;
      if (meta.product) snapItem.product = meta.product;
      if (meta.costCenter) snapItem.costCenter = meta.costCenter;
      if (meta.creatorMb) snapItem.creatorMb = meta.creatorMb;
      if (meta.description) {
        snapItem.description = meta.description;
        snapItem.detailText = meta.description;
      }
      if (Array.isArray(meta.approverRows) && meta.approverRows.length) {
        snapItem.approverInformation = meta.approverRows.map((tds, idx) => ({
          sl: tds[0] || String(idx + 1),
          name: tds[1] || "",
          role: tds[2] || "",
          seenStatus: tds.length >= 7 ? (tds[3] || "") : "",
          status: tds.length >= 7 ? (tds[4] || "") : (tds[3] || ""),
          approvedDate: tds.length >= 7 ? (tds[5] || "") : (tds[4] || ""),
          remarks: tds.length >= 7 ? (tds[6] || "") : (tds[5] || ""),
        }));
        snapItem.approvedBy = snapItem.approverInformation
          .filter((a) => /^(recommended|approved|auto approved)$/i.test(a.status.trim()))
          .map((a) => ({ name: a.name, id: a.status, time: a.approvedDate || "" }));
        snapItem.pendingBy = snapItem.approverInformation
          .filter((a) => /^pending/i.test(a.status.trim()))
          .map((a) => ({ name: a.name, id: a.role }));
      }
    }

    // Capture & cache #fred PDF locally (wait up to ~10s for Walton PDF generator)
    let fredUrl = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      fredUrl = await page.evaluate(() => {
        const el = document.querySelector("#fred") || document.querySelector('iframe[src*=".pdf" i], embed[src*=".pdf" i]');
        return el ? (el.getAttribute("src") || el.getAttribute("data") || null) : null;
      }).catch(() => null);
      if (fredUrl && /pdf/i.test(fredUrl)) break;
      await page.waitForTimeout(800);
    }

    if (fredUrl) {
      const absFred = fredUrl.startsWith("http") ? fredUrl : new URL(fredUrl, "https://gr.waltonbd.com/").href;
      try {
        const buf = await page.request.get(absFred, { ignoreHTTPSErrors: true, timeout: 20000 })
          .then(async (resp) => (resp.ok() ? await resp.body() : null))
          .catch(() => null);
        if (buf && buf.length > 500) {
          const rendered = renderPdfBufferToCache(`app-${code}`, buf);
          if (rendered && rendered.pages && rendered.pages.length) {
            snapItem.fredPdfUrl = absFred;
            snapItem.cachedAppPdf = {
              name: `Application (${code})`,
              url: absFred,
              pages: rendered.pages,
              skippedPages: rendered.skippedPages || [],
            };
            return 1;
          }
        }
      } catch {}
    }

    // Capture live Forward To dropdown options (#profile9 -> #req_forward_to)
    const fwdTab = page.locator('a[href="#profile9"], #forward_tab, a:has-text("Forward")').first();
    if (await fwdTab.isVisible({ timeout: 1200 }).catch(() => false)) {
      await fwdTab.click().catch(() => {});
      await page.waitForTimeout(500);
      const fwdOpts = await page.evaluate(() => {
        const sel = document.querySelector("#req_forward_to");
        if (!sel) return [];
        return Array.from(sel.options)
          .map((o) => ({ value: o.value, label: (o.text || o.value || "").trim() }))
          .filter((o) => o.value || o.label);
      }).catch(() => []);
      if (fwdOpts.length) snapItem.forwardOptions = fwdOpts;
    }

    // Reference attachments (#home8)
    const refTab = page.locator('a[href="#home8"], a:has-text("Reference")').first();
    if (await refTab.isVisible({ timeout: 1200 }).catch(() => false)) {
      await refTab.click().catch(() => {});
      await page.waitForTimeout(500);
      const refs = await page.evaluate(() => {
        const pane = document.querySelector("#home8") || document;
        const seen = new Set();
        return Array.from(pane.querySelectorAll('a[href*=".pdf" i], a[href*="attachment_requisition_system"]'))
          .map((a) => {
            const raw = a.getAttribute("href") || "";
            if (!raw || seen.has(raw)) return null;
            seen.add(raw);
            return raw;
          })
          .filter(Boolean);
      }).catch(() => []);
      if (refs.length) {
        const refList = [];
        for (const href of refs) {
          const abs = href.startsWith("http") ? href : new URL(href, "https://gr.waltonbd.com/index.php/").href;
          const name = abs.split("/").pop().split("?")[0] || "attachment.pdf";
          refList.push({ name, url: abs });
          cacheRemotePdf(abs);
        }
        snapItem.referenceAttachments = refList;
        snapItem.referenceBadge = `Reference ${refList.length}`;
      }
    }
  } catch {}
  return 0;
}

async function closeModal(page) {
  const cancelBtn = page.locator('.modal.in button:has-text("Cancel"), .modal.show button:has-text("Cancel"), .modal.in button.close, .modal.show button.close, .modal button[data-dismiss="modal"]').first();
  if (await cancelBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await cancelBtn.click().catch(() => {});
  } else {
    await page.keyboard.press("Escape").catch(() => {});
  }
  await page.locator(".modal.in, .modal.show").first().waitFor({ state: "hidden", timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(500);
}

async function refreshMainPendingTable(page) {
  await page.goto(GA_HOME_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForTimeout(1500);
  return await openBadgeTable(page, "Global Approval Notification");
}

async function runGlobalApprovalSync({ queue = [], dryRun = true, headless = true } = {}) {
  const creds = decryptWebsCredentialInMemory();
  const browser = await chromium.launch({ channel: "msedge", headless });
  const results = [];
  let pdfsCached = 0;

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(25000);

    const pctOf = (i, n) => (n > 0 ? Math.round((i / n) * 100) : 100);
    logWork("GA", "info", "Authenticating @ gr.waltonbd.com...");
    await page.goto(GA_LOGIN_URL, { waitUntil: "domcontentloaded" });
    const passInput = page.locator('input[type="password"]').first();
    if (await passInput.isVisible({ timeout: 5000 }).catch(() => false)) {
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

    if (!page.url().includes("operation")) {
      await page.goto(GA_HOME_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
      await page.waitForTimeout(2000);
    }

    const bodyText = await page.locator("body").innerText().catch(() => "");
    if (!bodyText.includes(creds.username)) {
      throw new Error(`Could not verify Global Approval login as ${creds.username}. Check HRMS login in Settings.`);
    }
    logWork("GA", "ok", `Authenticated as ${creds.username} · checking ${queue.length} queued approval(s)`);

    // Load previous snapshot to preserve cached PDFs & approver details for unchanged items
    const prevSnap = fs.existsSync(GA_SNAPSHOT)
      ? JSON.parse(fs.readFileSync(GA_SNAPSHOT, "utf8"))
      : { items: [] };
    const prevMap = new Map((prevSnap.items || []).map((i) => [`${i.type}::${i.code}`, i]));

    // 1. Open "Global Approval Notification" and execute queued actions FIRST
    const notInMainQueue = [];
    let openedMain = await openBadgeTable(page, "Global Approval Notification");
    if (openedMain) {
      for (let qi = 0; qi < queue.length; qi++) {
        const qItem = queue[qi];
        const code = String(qItem.code || "").trim();
        const action = String(qItem.action || "approve").toLowerCase();
        const comment = String(qItem.comment || "");
        if (!code) continue;
        logWork("GA", dryRun ? "info" : "write", `[${qi + 1}/${queue.length} · ${pctOf(qi + 1, queue.length)}%] GA #${code} → ${action.toUpperCase()}${dryRun ? " [DRY RUN]" : ""}...`);

        if (!openedMain) {
          logWork("GA", "warn", `[${qi + 1}/${queue.length} · ${pctOf(qi + 1, queue.length)}%] GA #${code} → BLOCKED (could not reopen table)`);
          results.push({ code, action, outcome: "blocked", message: "Could not reopen Global Approval Notification table." });
          continue;
        }

        const row = page.locator(`#dynamic-table tbody tr:has-text("${code}")`).first();
        if (!(await row.waitFor({ state: "visible", timeout: 4500 }).then(() => true).catch(() => false))) {
          notInMainQueue.push(qItem);
          continue;
        }

        const codeLink = row.locator(`a:has-text("${code}"), td[data-order] a`).first();
        await codeLink.click();
        const activeModal = page.locator(".modal.in, .modal.show").first();
        await activeModal.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(1200);

        let submittedLive = false;

        if (action === "approve" || action === "not_recommended") {
          const btn = activeModal.locator("#approver_btn").first();
          const opinion = activeModal.locator("#approver_opinion").first();
          const remarks = activeModal.locator("#approver_remarks").first();
          const desiredOpinion = action === "not_recommended" ? "Not Recommended" : "Recommended";
          const ready = await btn.waitFor({ state: "visible", timeout: 12000 }).then(() => true).catch(() => false);
          if (!ready) {
            results.push({ code, action, outcome: "blocked", message: "#approver_btn not visible on modal." });
          } else if (dryRun) {
            results.push({ code, action, outcome: "dry_run_ready", message: `Verified #approver_opinion="${desiredOpinion}" + #approver_btn ready for ${code} (Dry Run).` });
          } else {
            if (await opinion.isVisible().catch(() => false)) {
              await opinion.selectOption(desiredOpinion).catch(() => {});
            }
            if (comment && (await remarks.isVisible().catch(() => false))) {
              await remarks.fill(comment);
            }
            const dialogMsgs = [];
            const onDialog = async (d) => { dialogMsgs.push(d.message()); await d.accept().catch(() => {}); };
            page.on("dialog", onDialog);
            try { await btn.click(); await page.waitForTimeout(2800); } finally { page.off("dialog", onDialog); }
            submittedLive = true;
            results.push({
              code,
              action,
              outcome: "submitted",
              message: dialogMsgs.length ? `GA: ${dialogMsgs.join(" | ")}` : `Submitted ${desiredOpinion} for ${code}.`,
            });
          }
        } else if (action === "forward") {
          const forwardTo = String(qItem.forwardTo || "creator").trim();
          const fwdTab = activeModal.locator('a[href="#profile9"], #forward_tab, a:has-text("Forward")').first();
          if (await fwdTab.waitFor({ state: "visible", timeout: 4000 }).then(() => true).catch(() => false)) {
            await fwdTab.click();
            await page.waitForTimeout(800);
          }
          const fwdTo = activeModal.locator("#req_forward_to").first();
          const fwdRem = activeModal.locator("#forward_remarks").first();
          const fwdBtn = activeModal.locator("#forward_btn").first();
          const ready = await fwdBtn.waitFor({ state: "visible", timeout: 10000 }).then(() => true).catch(() => false);
          if (!ready) {
            results.push({ code, action, outcome: "blocked", message: "#forward_btn not visible on Forward tab." });
          } else if (!comment.trim()) {
            results.push({ code, action, outcome: "blocked", message: "Forward requires a comment/remarks on Global Approval." });
          } else {
            // Ensure #emp_name30 is populated (getEmployeeInfo AJAX can finish after tab click)
            let empReady = await page.evaluate(() => {
              const idEl = document.querySelector("#first_field30");
              const nmEl = document.querySelector("#emp_name30");
              return !!(idEl && idEl.value && nmEl && nmEl.value.trim());
            }).catch(() => false);
            if (!empReady) {
              await page.evaluate(() => {
                if (typeof window.getEmployeeInfo === "function") {
                  try { window.getEmployeeInfo(0, 3); } catch {}
                }
                if (window.$ && document.querySelector("#first_field30")) {
                  window.$("#first_field30").trigger("click").trigger("focus").trigger("blur").trigger("change");
                }
              }).catch(() => {});
              for (let w = 0; w < 10; w++) {
                await page.waitForTimeout(500);
                empReady = await page.evaluate(() => {
                  const idEl = document.querySelector("#first_field30");
                  const nmEl = document.querySelector("#emp_name30");
                  return !!(idEl && idEl.value && nmEl && nmEl.value.trim());
                }).catch(() => false);
                if (empReady) break;
              }
            }

            if (dryRun) {
              const opts = await fwdTo.locator("option").evaluateAll((els) => els.map((o) => ({ value: o.value, label: (o.text || "").trim() }))).catch(() => []);
              const empName = await page.evaluate(() => document.querySelector("#emp_name30")?.value || "").catch(() => "");
              results.push({
                code,
                action,
                outcome: empReady ? "dry_run_ready" : "blocked",
                message: empReady
                  ? `Verified #req_forward_to (${opts.map(o => o.label).join(", ") || "creator"}) -> "${forwardTo}" (emp="${empName}") ready for ${code} (Dry Run).`
                  : `Could not populate #emp_name30 for ${code} on Forward tab.`,
              });
            } else if (!empReady) {
              results.push({ code, action, outcome: "blocked", message: `#emp_name30 stayed empty on Forward tab for ${code}; stopped before submit.` });
            } else {
              if (await fwdTo.isVisible().catch(() => false)) {
                await fwdTo.selectOption(forwardTo).catch(async () => {
                  await fwdTo.selectOption({ label: forwardTo }).catch(() => {});
                });
                await page.waitForTimeout(400);
              }
              await fwdRem.fill(comment);
              const dialogMsgs = [];
              const onDialog = async (d) => { dialogMsgs.push(d.message()); await d.accept().catch(() => {}); };
              page.on("dialog", onDialog);
              try {
                await fwdBtn.click();
                await page.waitForTimeout(3000);
              } finally {
                page.off("dialog", onDialog);
              }
              const fwdMsg = await page.evaluate(() => (document.querySelector("#forward_message")?.innerText || "").replace(/\s+/g, " ").trim()).catch(() => "");
              const okForward = /forward success/i.test(fwdMsg) || (dialogMsgs.length > 0 && !/enter |select |error|fail|required|please/i.test(fwdMsg));
              if (okForward) {
                submittedLive = true;
                results.push({
                  code,
                  action,
                  outcome: "submitted",
                  message: [dialogMsgs.length ? `GA: ${dialogMsgs.join(" | ")}` : "", fwdMsg].filter(Boolean).join(" — ") || `Forwarded ${code} to ${forwardTo}.`,
                });
              } else {
                results.push({
                  code,
                  action,
                  outcome: "blocked",
                  message: fwdMsg ? `GA blocked forward: ${fwdMsg}` : "Forward did not show confirm dialog or success message.",
                });
              }
            }
          }
        } else if (action === "upload") {
          const filePath = qItem.filePath ? path.resolve(qItem.filePath) : "";
          const refTab = activeModal.locator('a[href="#home8"], a:has-text("Reference")').first();
          if (await refTab.waitFor({ state: "visible", timeout: 4000 }).then(() => true).catch(() => false)) {
            await refTab.click();
            await page.waitForTimeout(600);
          }
          const fileInput = activeModal.locator("#file").first();
          const noteInput = activeModal.locator("#attachment_file_type").first();
          const saveBtn = activeModal.locator("#attachmentbtn").first();
          if (!filePath || !fs.existsSync(filePath)) {
            results.push({ code, action, outcome: "blocked", message: "Queued attachment file not found on disk." });
          } else if (!(await saveBtn.waitFor({ state: "visible", timeout: 10000 }).then(() => true).catch(() => false))) {
            results.push({ code, action, outcome: "blocked", message: "#attachmentbtn not visible on Reference tab." });
          } else if (dryRun) {
            results.push({ code, action, outcome: "dry_run_ready", message: `Verified Reference upload ready for ${code}: ${qItem.fileName || path.basename(filePath)} (Dry Run).` });
          } else {
            await fileInput.setInputFiles(filePath);
            if (comment && (await noteInput.isVisible().catch(() => false))) {
              await noteInput.fill(comment);
            }
            const dialogMsgs = [];
            const onDialog = async (d) => { dialogMsgs.push(d.message()); await d.accept().catch(() => {}); };
            page.on("dialog", onDialog);
            try { await saveBtn.click(); await page.waitForTimeout(2800); } finally { page.off("dialog", onDialog); }
            submittedLive = true;
            results.push({
              code,
              action,
              outcome: "submitted",
              message: dialogMsgs.length ? `GA Upload: ${dialogMsgs.join(" | ")}` : `Uploaded ${qItem.fileName || path.basename(filePath)} to ${code}.`,
            });
          }
        }

        // After a live submit, do a full clean table reload before the next queued item
        if (submittedLive && qi < queue.length - 1) {
          openedMain = await refreshMainPendingTable(page);
        } else {
          await closeModal(page);
        }
      }
    } else if (queue.length) {
      notInMainQueue.push(...queue);
    }

    // 1b. Check "Global Approval Forward Notification" for any queued items not in main list (uses #accept_opinion + #accept_remarks + #accept_btn)
    if (notInMainQueue.length > 0) {
      await page.goto(GA_HOME_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
      await page.waitForTimeout(1500);
      let openedFwd = await openBadgeTable(page, "Global Approval Forward Notification");
      for (let fi = 0; fi < notInMainQueue.length; fi++) {
        const qItem = notInMainQueue[fi];
        const code = String(qItem.code || "").trim();
        const action = String(qItem.action || "approve").toLowerCase();
        const comment = String(qItem.comment || "");
        if (!code) continue;
        logWork("GA", dryRun ? "info" : "write", `[FWD ${fi + 1}/${notInMainQueue.length} · ${pctOf(fi + 1, notInMainQueue.length)}%] GA #${code} → ${action.toUpperCase()}${dryRun ? " [DRY RUN]" : ""}...`);

        if (!openedFwd) {
          logWork("GA", "warn", `[FWD ${fi + 1}/${notInMainQueue.length} · ${pctOf(fi + 1, notInMainQueue.length)}%] GA #${code} → NOT FOUND`);
          results.push({ code, action, outcome: "not_found", message: `Code ${code} not found in pending lists.` });
          continue;
        }

        const row = page.locator(`#dynamic-table tbody tr:has-text("${code}")`).first();
        if (!(await row.waitFor({ state: "visible", timeout: 4500 }).then(() => true).catch(() => false))) {
          results.push({ code, action, outcome: "not_found", message: `Code ${code} not found in Approval or Forward Notification lists.` });
          continue;
        }

        await row.locator("a").first().click();
        const activeModal = page.locator(".modal.in, .modal.show").first();
        await activeModal.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(1200);

        let submittedFwdLive = false;
        if (action === "approve" || action === "not_recommended") {
          const btn = activeModal.locator("#accept_btn").first();
          const opinion = activeModal.locator("#accept_opinion").first();
          const remarks = activeModal.locator("#accept_remarks").first();
          const desiredOpinion = action === "not_recommended" ? "Not Recommended" : "Recommended";
          const ready = await btn.waitFor({ state: "visible", timeout: 10000 }).then(() => true).catch(() => false);
          if (!ready) {
            results.push({ code, action, outcome: "blocked", message: "#accept_btn not visible on Forward Notification modal." });
          } else if (!comment.trim()) {
            results.push({ code, action, outcome: "blocked", message: "Forward Notification requires a comment/remarks on gr.waltonbd.com." });
          } else if (dryRun) {
            results.push({ code, action, outcome: "dry_run_ready", message: `Verified Forward Notification #accept_opinion="${desiredOpinion}" + #accept_btn ready for ${code} (Dry Run).` });
          } else {
            if (await opinion.isVisible().catch(() => false)) {
              await opinion.selectOption(desiredOpinion).catch(() => {});
            }
            await remarks.fill(comment);
            const dialogMsgs = [];
            const onDialog = async (d) => { dialogMsgs.push(d.message()); await d.accept().catch(() => {}); };
            page.on("dialog", onDialog);
            try { await btn.click(); await page.waitForTimeout(2800); } finally { page.off("dialog", onDialog); }
            const accMsg = await page.evaluate(() => (document.querySelector("#message")?.innerText || "").replace(/\s+/g, " ").trim()).catch(() => "");
            const okAccept = /success/i.test(accMsg) && !/not success|already been completed/i.test(accMsg)
              || (dialogMsgs.length > 0 && !/enter remarks|not success|already been completed|error/i.test(accMsg));
            if (okAccept) {
              submittedFwdLive = true;
              results.push({
                code,
                action,
                outcome: "submitted",
                message: [dialogMsgs.length ? `GA Accept: ${dialogMsgs.join(" | ")}` : "", accMsg].filter(Boolean).join(" — ") || `Accepted (${desiredOpinion}) Forward Notification ${code}.`,
              });
            } else {
              results.push({
                code,
                action,
                outcome: "blocked",
                message: accMsg ? `GA blocked accept: ${accMsg}` : "Forward Notification did not show confirm dialog or Success message.",
              });
            }
          }
        } else {
          results.push({ code, action, outcome: "blocked", message: `Action "${action}" is not supported on Forward Notification modal.` });
        }

        if (submittedFwdLive && fi < notInMainQueue.length - 1) {
          await page.goto(GA_HOME_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
          await page.waitForTimeout(1500);
          openedFwd = await openBadgeTable(page, "Global Approval Forward Notification");
        } else {
          await closeModal(page);
        }
      }
    }

    // 2. FULL AUTO-REFRESH of ALL 3 lists (Global Approval Notification, Forwarded by Me, Forward Notification)
    const doneCodes = new Set(
      !dryRun
        ? results.filter((r) => r.outcome === "submitted" && r.action !== "upload").map((r) => String(r.code))
        : []
    );

    const compiledItems = [];
    const countsByType = {};
    const listTypes = [
      "Global Approval Notification",
      "Global Approval Forwarded by Me",
      "Global Approval Forward Notification",
    ];

    for (let li = 0; li < listTypes.length; li++) {
      const tLabel = listTypes[li];
      await page.goto(GA_HOME_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
      await page.waitForTimeout(1500);
      let ok = await openBadgeTable(page, tLabel);
      let rows = ok ? await scrapeCurrentDynamicTable(page, tLabel) : [];
      if (tLabel === "Global Approval Notification" && rows.length === 0) {
        await page.waitForTimeout(1500);
        ok = await openBadgeTable(page, tLabel);
        rows = ok ? await scrapeCurrentDynamicTable(page, tLabel) : [];
      }
      if (!ok) {
        countsByType[tLabel] = 0;
        logWork("GA", "warn", `[${li + 1}/${listTypes.length}] ${tLabel}: table unavailable`);
        continue;
      }
      countsByType[tLabel] = rows.length;
      logWork("GA", "info", `[${li + 1}/${listTypes.length}] ${tLabel}: ${rows.length} row(s)`);

      for (let ri = 0; ri < rows.length; ri++) {
        const r = rows[ri];
        if (tLabel === "Global Approval Notification" && doneCodes.has(String(r.code))) continue;
        const prev = prevMap.get(`${tLabel}::${r.code}`);
        const merged = prev ? { ...prev, ...r, id: r.id, status: r.status } : r;
        // Preserve previous enriched fields if they exist
        if (prev) {
          for (const k of ["le", "ou", "product", "costCenter", "creatorMb", "description", "detailText", "approverInformation", "approvedBy", "pendingBy", "fredPdfUrl", "cachedAppPdf", "referenceAttachments", "referenceBadge", "forwardHistory", "forwardOptions"]) {
            if (prev[k] !== undefined && prev[k] !== null && prev[k] !== "") {
              merged[k] = prev[k];
            }
          }
        }
        // For new/uncached Global Approval Notification items, open modal once to grab details + PDF
        if (tLabel === "Global Approval Notification" && (!merged.cachedAppPdf || !merged.approverInformation)) {
          logWork("GA", "info", `[${ri + 1}/${rows.length} · ${pctOf(ri + 1, rows.length)}%] Caching PDF & approvers for GA #${merged.code}...`);
          const rowEl = page.locator(`#dynamic-table tbody tr:has-text("${r.code}")`).first();
          if (await rowEl.isVisible({ timeout: 2000 }).catch(() => false)) {
            await rowEl.locator(`a:has-text("${r.code}"), td[data-order] a`).first().click().catch(() => {});
            await page.waitForTimeout(2200);
            pdfsCached += await scrapeModalDetails(page, merged);
            await closeModal(page);
          }
        }
        compiledItems.push(merged);
      }
    }

    const updatedSnap = {
      updatedAt: new Date().toISOString(),
      source: "https://gr.waltonbd.com/index.php/operation (Auto-Synced Compiled Snapshot)",
      account: creds.username,
      counts: countsByType,
      items: compiledItems,
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(GA_SNAPSHOT, JSON.stringify(updatedSnap, null, 2), "utf8");
    logWork("GA", "ok", `Global Approval sync complete · ${compiledItems.length} total · ${pdfsCached} PDF(s) cached · ${results.length}/${queue.length} queued processed`);

    return {
      ok: true,
      dryRun,
      syncedAt: updatedSnap.updatedAt,
      account: creds.username,
      totalCompiled: compiledItems.length,
      counts: countsByType,
      pdfsCached,
      results,
    };
  } finally {
    await browser.close();
  }
}

async function resyncSingleGaPdf({ code, type, headless = true } = {}) {
  const targetCode = String(code || "").trim();
  if (!targetCode) throw new Error("Missing requisition code.");
  const creds = decryptWebsCredentialInMemory();
  const browser = await chromium.launch({ channel: "msedge", headless });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(25000);

    const pctOf = (i, n) => (n > 0 ? Math.round((i / n) * 100) : 100);
    logWork("GA", "info", "Authenticating @ gr.waltonbd.com...");
    await page.goto(GA_LOGIN_URL, { waitUntil: "domcontentloaded" });
    const passInput = page.locator('input[type="password"]').first();
    if (await passInput.isVisible({ timeout: 5000 }).catch(() => false)) {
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
    if (!page.url().includes("operation")) {
      await page.goto(GA_HOME_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
      await page.waitForTimeout(2000);
    }

    const searchTypes = [
      type,
      "Global Approval Notification",
      "Global Approval Forwarded by Me",
      "Global Approval Forward Notification",
    ].filter((v, i, a) => v && a.indexOf(v) === i);

    const snap = fs.existsSync(GA_SNAPSHOT)
      ? JSON.parse(fs.readFileSync(GA_SNAPSHOT, "utf8"))
      : { items: [] };
    const snapItem = (snap.items || []).find((i) => String(i.code) === targetCode && (!type || i.type === type))
      || (snap.items || []).find((i) => String(i.code) === targetCode);
    if (!snapItem) throw new Error(`Code ${targetCode} not found in local snapshot.`);

    let found = false;
    let cachedCount = 0;
    for (const tLabel of searchTypes) {
      await page.goto(GA_HOME_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
      await page.waitForTimeout(1200);
      const ok = await openBadgeTable(page, tLabel);
      if (!ok) continue;
      const rowEl = page.locator(`#dynamic-table tbody tr:has-text("${targetCode}")`).first();
      if (!(await rowEl.waitFor({ state: "visible", timeout: 4000 }).then(() => true).catch(() => false))) {
        continue;
      }
      found = true;
      await rowEl.locator(`a:has-text("${targetCode}"), td[data-order] a`).first().click().catch(() => {});
      await page.locator(".modal.in, .modal.show").first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(1800);
      cachedCount = await scrapeModalDetails(page, snapItem);
      await closeModal(page);
      break;
    }

    if (!found) {
      return { ok: false, error: `Code ${targetCode} not found in live lists on gr.waltonbd.com.` };
    }
    fs.writeFileSync(GA_SNAPSHOT, JSON.stringify(snap, null, 2), "utf8");
    return {
      ok: true,
      code: targetCode,
      pdfsCached: cachedCount,
      cachedAppPdf: snapItem.cachedAppPdf || null,
      item: snapItem,
    };
  } finally {
    await browser.close();
  }
}

module.exports = { runGlobalApprovalSync, resyncSingleGaPdf };
