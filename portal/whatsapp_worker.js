const { chromium } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");

const DATA_DIR = path.join(__dirname, "data");
const WA_PROFILE_DIR = path.join(DATA_DIR, "wa_profile");
const WA_SNAPSHOT = path.join(DATA_DIR, "whatsapp_others.json");
const WA_URL = "https://web.whatsapp.com/";

function hasWaProfile() {
  return fs.existsSync(WA_PROFILE_DIR) && fs.readdirSync(WA_PROFILE_DIR).length > 0;
}

async function launchWaContext({ headless = true } = {}) {
  fs.mkdirSync(WA_PROFILE_DIR, { recursive: true });
  return await chromium.launchPersistentContext(WA_PROFILE_DIR, {
    channel: "msedge",
    headless,
    viewport: { width: 1366, height: 860 },
  });
}

async function connectWhatsAppInteractive({ timeoutMs = 120000 } = {}) {
  const context = await launchWaContext({ headless: false });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(WA_URL, { waitUntil: "domcontentloaded" });
    await page.locator("#pane-side").waitFor({ state: "visible", timeout: timeoutMs });
    await page.waitForTimeout(2000);
    return { ok: true, linked: true, message: "WhatsApp Web linked and session saved locally." };
  } catch (err) {
    return { ok: false, linked: false, error: `QR scan timed out or window closed: ${err.message}` };
  } finally {
    await context.close().catch(() => {});
  }
}

const WA_GROUP_BLOCKLIST_FILE = path.join(DATA_DIR, "wa_group_blocklist.json");

function readGroupBlocklist() {
  if (!fs.existsSync(WA_GROUP_BLOCKLIST_FILE)) return new Set();
  try {
    const arr = JSON.parse(fs.readFileSync(WA_GROUP_BLOCKLIST_FILE, "utf8"));
    return new Set(Array.isArray(arr) ? arr.map((s) => String(s).trim().toLowerCase()) : []);
  } catch {
    return new Set();
  }
}

async function collectGroupTitles(page) {
  // Only accept group titles when WhatsApp Web actually activates the Groups tab (aria-pressed="true")
  const titles = new Set();
  const btn = page.locator("#label_item_3").first();
  if (!(await btn.isVisible({ timeout: 2000 }).catch(() => false))) return titles;
  await btn.click().catch(() => {});
  await page.waitForTimeout(800);
  const pressed = await btn.getAttribute("aria-pressed").catch(() => "false");
  if (pressed !== "true") return titles;

  for (let pass = 0; pass < 30; pass++) {
    const batch = await page.evaluate(() => {
      const out = [];
      for (const row of document.querySelectorAll('#pane-side [role="row"]')) {
        const el = row.querySelector("span[title]");
        const t = el ? (el.getAttribute("title") || "").trim() : "";
        if (t) out.push(t);
      }
      return out;
    }).catch(() => []);
    for (const t of batch) titles.add(t);
    await page.evaluate(() => {
      const pane = document.querySelector("#pane-side");
      if (pane) pane.scrollTop = Math.min(pane.scrollHeight, pane.scrollTop + 1000);
    }).catch(() => {});
    await page.waitForTimeout(200);
  }
  return titles;
}

async function scrapeChatsFromPane(page, myNames = ["Seum", "16271"]) {
  const nameLower = myNames.map((n) => String(n || "").toLowerCase()).filter(Boolean);
  await page.locator('#pane-side [role="listitem"], #pane-side [role="row"]').first().waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1200);

  // Step 1: Scan "All" chats FIRST (before switching tabs)
  const seen = new Map();
  for (let pass = 0; pass < 10; pass++) {
    const batch = await page.evaluate((names) => {
      const pane = document.querySelector("#pane-side");
      if (!pane) return [];
      const rows = pane.querySelectorAll('[role="listitem"], [role="row"]');
      const out = [];
      for (const row of rows) {
        const titleEl = row.querySelector("span[title]");
        const title = titleEl ? (titleEl.getAttribute("title") || "").trim() : "";
        if (!title) continue;

        const rawText = (row.innerText || "").replace(/\r/g, "");
        const lines = rawText.split("\n").map((l) => l.trim()).filter(Boolean);
        const timeMatch = rawText.match(/\b(\d{1,2}:\d{2}(?:\s?[AP]M)?|Yesterday|\d{1,2}\/\d{1,2}\/\d{2,4})\b/i);
        const time = timeMatch ? timeMatch[1] : "";

        const unreadEl = row.querySelector('span[aria-label*="unread" i]');
        let unreadCount = 0;
        if (unreadEl) {
          const m = (unreadEl.getAttribute("aria-label") || unreadEl.innerText || "").match(/(\d+)/);
          unreadCount = m ? Number(m[1]) : 1;
        }

        const iconLabels = [
          ...Array.from(row.querySelectorAll("[data-icon]")).map((el) => el.getAttribute("data-icon") || ""),
          ...Array.from(row.querySelectorAll("svg")).map((s) => (s.getAttribute("aria-label") || s.querySelector("title")?.textContent || "")),
        ].join(" ").toLowerCase();

        const hasOutgoingTick = /msg-check|msg-dblcheck|msg-time|status-check|status-dblcheck|ic-check|ic-double-check|ic-clock/.test(iconLabels);
        const hasMentionIcon = /mention/.test(iconLabels);
        const hasGroupIcon = /group/.test(iconLabels);

        const msgCandidates = lines.filter((l) => l !== title && l !== time && !/^\d+$/.test(l) && !/unread message/i.test(l));
        const cleanMsg = msgCandidates.length ? msgCandidates[msgCandidates.length - 1] : "";
        const hasSenderPrefix = /\s:\s/.test(cleanMsg) || /\bis typing/i.test(cleanMsg);
        const isGroup = hasGroupIcon || hasMentionIcon || hasSenderPrefix;
        const startsWithYou = /^(you|আপনি)\s?:/i.test(cleanMsg);
        const repliedByMe = hasOutgoingTick || startsWithYou;

        const rowLower = rawText.toLowerCase();
        const mentionsName = names.some((n) => rowLower.includes("@" + n) || (isGroup && cleanMsg.toLowerCase().includes(n)));
        const taggedMe = hasMentionIcon || (isGroup && mentionsName);
        const isUnreplied = !repliedByMe && (unreadCount > 0 || !hasOutgoingTick);

        out.push({
          title,
          lastMessage: cleanMsg.slice(0, 180),
          time,
          unreadCount,
          isGroup,
          repliedByMe,
          isUnreplied,
          taggedMe,
        });
      }
      return out;
    }, nameLower);

    for (const c of batch) {
      if (!seen.has(c.title)) seen.set(c.title, c);
    }

    await page.evaluate(() => {
      const pane = document.querySelector("#pane-side");
      if (pane) pane.scrollTop += 750;
    });
    await page.waitForTimeout(250);
  }

  // Step 2: Switch to "Groups" tab once to get exact group titles (no need to switch back)
  const groupTitles = await collectGroupTitles(page);
  const blocklist = readGroupBlocklist();
  const all = Array.from(seen.values()).map((c) => {
    const isGroup = c.isGroup || groupTitles.has(c.title) || blocklist.has(String(c.title || "").trim().toLowerCase());
    const lowered = String(c.lastMessage || "").toLowerCase();
    const mentionsName = nameLower.some((n) => lowered.includes("@" + n) || (isGroup && lowered.includes(n)));
    const taggedMe = isGroup && (c.taggedMe || mentionsName);
    return { ...c, isGroup, taggedMe };
  });
  return { chats: all, groupCount: groupTitles.size };
}

async function runWhatsAppSync({ headless = true, myNames = ["Seum", "16271"] } = {}) {
  const context = await launchWaContext({ headless });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(WA_URL, { waitUntil: "domcontentloaded" });
    const loggedIn = await page.locator("#pane-side").waitFor({ state: "visible", timeout: 15000 }).then(() => true).catch(() => false);
    if (!loggedIn) {
      return {
        ok: false,
        needsLogin: true,
        error: "WhatsApp Web is not signed in. Click 'Link WhatsApp (QR)' to scan the QR code once.",
      };
    }

    const { chats, groupCount } = await scrapeChatsFromPane(page, myNames);
    const unreplied = chats.filter((c) => c.isUnreplied && !c.isGroup);
    const tagged = chats.filter((c) => c.isGroup && c.taggedMe);

    const streams = [
      {
        id: "oth-tag",
        kind: "wp-tag",
        title: "Only Tag in WhatsApp (Groups)",
        subtitle: "Messages where you are @tagged across groups",
        badgeLabel: "WP GROUP TAG",
        badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
        items: tagged.slice(0, 50).map((c, idx) => ({
          id: `wp-m-${idx}`,
          group: c.title,
          sender: c.title,
          text: c.lastMessage || "(no preview)",
          time: c.time || "",
          hoursAgo: 0,
          unread: c.unreadCount > 0,
          replied: c.repliedByMe,
          replies: [],
        })),
      },
      {
        id: "oth-1to1",
        kind: "wp-1to1",
        title: "One-to-One WhatsApp",
        subtitle: "Direct chats where someone else sent the last message",
        badgeLabel: "WP 1:1",
        badgeClass: "bg-teal-50 text-teal-700 border-teal-200",
        items: unreplied.slice(0, 50).map((c, idx) => ({
          id: `wp-u-${idx}`,
          group: c.isGroup ? "Group Chat" : "Direct",
          sender: c.title,
          text: c.lastMessage || "(no preview)",
          time: c.time || "",
          hoursAgo: 0,
          unread: c.unreadCount > 0,
          replied: false,
          replies: [],
        })),
      },
    ];

    const snap = {
      updatedAt: new Date().toISOString(),
      source: "WhatsApp Web (Local Playwright Session)",
      linked: true,
      totalChatsScanned: chats.length,
      groupCount,
      counts: {
        unreplied: unreplied.length,
        taggedMe: tagged.length,
      },
      streams,
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(WA_SNAPSHOT, JSON.stringify(snap, null, 2), "utf8");
    return { ok: true, ...snap };
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = { hasWaProfile, connectWhatsAppInteractive, runWhatsAppSync };
