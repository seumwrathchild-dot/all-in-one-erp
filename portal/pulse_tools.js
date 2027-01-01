const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { logWork } = require("./work_log");
const {
  getVpnStatus,
  connectVpn,
  disconnectVpn,
  ensureOfficeVpnConnected,
} = require("./vpn_worker");
const {
  getOracleCredentialStatus,
  getWebsCredentialStatus,
  getMailCredentialStatus,
  getVpnCredentialStatus,
  getGeminiCredentialStatus,
  getRemoteAuthStatus,
} = require("./credentials");
const { runHrmsSync } = require("./hrms_worker");
const { runGlobalApprovalSync } = require("./global_approval_worker");
const { runDiscountSync } = require("./discount_worker");
const { runOracleSync } = require("./oracle_worker");
const { runWebsMoveOrderSync } = require("./webs_worker");
const {
  syncOutlookInbox,
  readOutlookCache,
  getMailMessage,
  sendNewMail,
  replyToMail,
} = require("./outlook_worker");
const { searchWhatsAppMessages } = require("./wa_search");
const { sendWaText, getWaStatus, buildOthersSnapshot } = require("./whatsapp_baileys");
const {
  computeFollowUpReport,
  evaluateFollowUpWithAi,
  dismissFollowUpItem,
} = require("./followup_engine");
const { syncProductQuality } = require("./sync_product_quality");

const DATA_DIR = path.join(__dirname, "data");

function readJsonSafe(fileName, fallback) {
  const fp = path.join(DATA_DIR, fileName);
  if (!fs.existsSync(fp)) return fallback;
  try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return fallback; }
}

function writeJsonSafe(fileName, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, fileName), JSON.stringify(data, null, 2), "utf8");
}

function runGdriveReadonly(args) {
  const cmd = process.platform === "win32" ? "gdrive.cmd" : "gdrive";
  try {
    const out = execFileSync(cmd, ["readonly", ...args], {
      encoding: "utf8",
      timeout: 25000,
      shell: process.platform === "win32",
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, output: String(out || "").trim().slice(0, 6000) };
  } catch (err) {
    // Fallback to bare `gdrive` if `gdrive.cmd` isn't matched
    try {
      const out = execFileSync("gdrive", ["readonly", ...args], {
        encoding: "utf8",
        timeout: 25000,
        shell: true,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      return { ok: true, output: String(out || "").trim().slice(0, 6000) };
    } catch (err2) {
      return {
        ok: false,
        error: String(err2?.stderr || err2?.message || err?.message || "gdrive CLI failed").trim().slice(0, 500),
      };
    }
  }
}

const PULSE_TOOL_DECLARATIONS = [
  {
    type: "function",
    name: "get_erp_overview",
    description: "Get live status & counts across ALL portal modules (HRMS, Global Approval, Discount, Oracle, Move Order, Mail, WhatsApp, Follow-Up, Product Quality, VPN, and configured credentials — never raw passwords).",
    parameters: {
      type: "object",
      properties: {
        includeItems: { type: "boolean", description: "Include top pending items from each module" },
      },
    },
  },
  {
    type: "function",
    name: "vpn_control",
    description: "Check, connect, or disconnect the Cisco AnyConnect VPN on the PC.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "connect", "disconnect"] },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "sync_module",
    description: "Trigger a live sync of any portal module (automatically connects Cisco VPN when needed for intranet modules).",
    parameters: {
      type: "object",
      properties: {
        module: {
          type: "string",
          enum: ["hrms", "global-approval", "discount", "oracle", "move-order", "mail", "follow-up", "product-quality"],
        },
      },
      required: ["module"],
    },
  },
  {
    type: "function",
    name: "hrms_decide",
    description: "Approve or deny an HRMS approval requisition by Ref No and execute it live.",
    parameters: {
      type: "object",
      properties: {
        refNo: { type: "string" },
        action: { type: "string", enum: ["approve", "deny"] },
        comment: { type: "string" },
        executeNow: { type: "boolean" },
      },
      required: ["refNo", "action"],
    },
  },
  {
    type: "function",
    name: "global_approval_decide",
    description: "Approve, deny, or forward a Global Approval requisition by code (e.g. GA-2041) and execute live.",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string" },
        action: { type: "string", enum: ["approve", "deny", "forward"] },
        remark: { type: "string" },
        executeNow: { type: "boolean" },
      },
      required: ["code", "action"],
    },
  },
  {
    type: "function",
    name: "discount_decide",
    description: "Approve or deny a WCRM Discount request by reqId and execute live.",
    parameters: {
      type: "object",
      properties: {
        reqId: { type: "string" },
        action: { type: "string", enum: ["approve", "deny"] },
        editedDiscount: { type: "number" },
        remarks: { type: "string" },
        executeNow: { type: "boolean" },
      },
      required: ["reqId", "action"],
    },
  },
  {
    type: "function",
    name: "oracle_decide",
    description: "Approve an Oracle EBS workflow notification by notificationId and execute live.",
    parameters: {
      type: "object",
      properties: {
        notificationId: { type: "string" },
        executeNow: { type: "boolean" },
      },
      required: ["notificationId"],
    },
  },
  {
    type: "function",
    name: "whatsapp_action",
    description: "Search WhatsApp messages or send a live WhatsApp text message to a phone number or group JID.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["search", "send"] },
        query: { type: "string", description: "Search query when action=search" },
        jidOrPhone: { type: "string", description: "Recipient phone number or @g.us / @s.whatsapp.net JID when action=send" },
        message: { type: "string", description: "Message text when action=send" },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "mail_action",
    description: "Search Outlook/EWS emails, read full email body, reply, or send a new email.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["search", "read", "send", "reply"] },
        query: { type: "string" },
        mailId: { type: "string" },
        to: { type: "string" },
        cc: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        mode: { type: "string", enum: ["reply", "replyAll", "forward"] },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "followup_action",
    description: "List tracked Follow-Up overdue items, run Gemini AI Done/Reply check, or mark a follow-up item resolved.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "ai_check", "dismiss"] },
        itemKey: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "google_drive",
    description: "Browse, search, inspect, or export text from the user's connected Google Drive (readonly).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["recent", "ls", "search", "info", "export_text"] },
        query: { type: "string", description: "Name or content search text when action=search" },
        folderId: { type: "string", description: "Folder ID when action=ls" },
        fileId: { type: "string", description: "File ID when action=info or export_text" },
        max: { type: "integer", description: "Max items to return (default 10)" },
      },
      required: ["action"],
    },
  },
];

async function executePulseTool(name, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  logWork("PULSE", "info", `Tool call: ${name}(${JSON.stringify(a).slice(0, 120)})`);

  try {
    if (name === "get_erp_overview") {
      const hrms = readJsonSafe("hrms_approvals.json", { items: [] });
      const ga = readJsonSafe("global_approvals.json", { items: [] });
      const disc = readJsonSafe("discount_requests.json", { items: [] });
      const oracle = readJsonSafe("oracle.json", { items: [] });
      const mo = readJsonSafe("move_orders.json", { items: [] });
      const mail = readOutlookCache();
      const wp = buildOthersSnapshot();
      const fu = computeFollowUpReport();
      const vpn = await getVpnStatus();
      const res = {
        ok: true,
        vpn: { connected: vpn.connected, state: vpn.state, erpReachable: vpn.erpReachable, hasPassword: vpn.hasPassword },
        credentialsConfigured: {
          oracle: getOracleCredentialStatus().hasPassword,
          webs: getWebsCredentialStatus().hasPassword,
          mail: getMailCredentialStatus().authMode,
          vpn: getVpnCredentialStatus().hasPassword,
          gemini: getGeminiCredentialStatus().configured,
          remotePin: getRemoteAuthStatus().pinConfigured,
        },
        counts: {
          hrmsPending: (hrms.items || []).length,
          globalApprovalsPending: (ga.items || []).length,
          discountsPending: (disc.items || []).length,
          oraclePending: (oracle.items || []).length,
          moveOrdersOpen: (mo.items || []).length,
          mailInbox: (mail.items || []).length,
          mailUnread: (mail.items || []).filter((m) => m.unread).length,
          whatsappConnected: getWaStatus().connected,
          whatsappUnread: wp.totals?.unread || wp.unreadCount || 0,
          followUpOverdue: fu.summary?.overdueCount || 0,
          followUpPending: fu.summary?.totalPending || 0,
        },
      };
      if (a.includeItems) {
        res.samples = {
          hrms: (hrms.items || []).slice(0, 6).map((x) => ({ refNo: x.refNo, type: x.type, employee: x.employee || x.name, summary: x.summary || x.remarks })),
          globalApprovals: (ga.items || []).slice(0, 6).map((x) => ({ code: x.code, subject: x.subject, type: x.type })),
          discounts: (disc.items || []).slice(0, 6).map((x) => ({ reqId: x.reqId, sr: x.sr || x.serviceNo, product: x.product, discount: x.discountAmount })),
          oracle: (oracle.items || []).slice(0, 6).map((x) => ({ id: x.notificationId || x.id, subject: x.subject })),
          moveOrders: (mo.items || []).slice(0, 6).map((x) => ({ moveOrderNo: x.moveOrderNo, txType: x.txType, status: x.status })),
        };
      }
      return res;
    }

    if (name === "vpn_control") {
      if (a.action === "connect") return await connectVpn();
      if (a.action === "disconnect") return await disconnectVpn();
      return await getVpnStatus();
    }

    if (name === "sync_module") {
      const m = String(a.module || "");
      if (["hrms", "global-approval", "discount", "oracle", "move-order", "mail", "follow-up"].includes(m)) {
        const vpnCheck = await ensureOfficeVpnConnected({ reason: `Pulse sync:${m}` });
        if (!vpnCheck.ok && !vpnCheck.alreadyReachable && m !== "mail") {
          logWork("PULSE", "warn", `Auto-VPN notice: ${vpnCheck.error}`);
        }
      }
      if (m === "hrms") {
        const q = readJsonSafe("hrms_queue.json", []);
        const r = await runHrmsSync({ queue: q, dryRun: false });
        return { ok: true, totalCount: r.totalCount, processed: r.processed?.length || 0 };
      }
      if (m === "global-approval") {
        const q = readJsonSafe("ga_queue.json", []);
        const r = await runGlobalApprovalSync({ queue: q, dryRun: false });
        return { ok: true, count: (r.items || []).length, processed: r.processed?.length || 0 };
      }
      if (m === "discount") {
        const q = readJsonSafe("discount_queue.json", []);
        const r = await runDiscountSync({ queue: q, dryRun: false });
        return { ok: true, count: (r.items || []).length, processed: r.processed?.length || 0 };
      }
      if (m === "oracle") {
        const q = readJsonSafe("oracle_queue.json", []);
        const r = await runOracleSync({ queue: q, dryRun: false });
        return { ok: true, count: (r.items || []).length, processed: r.processed?.length || 0 };
      }
      if (m === "move-order") {
        const q = readJsonSafe("mo_queue.json", []);
        const r = await runWebsMoveOrderSync({ queue: q, dryRun: false });
        return { ok: true, count: (r.items || []).length };
      }
      if (m === "mail") {
        const r = syncOutlookInbox({ maxItems: 250, maxSent: 150 });
        return { ok: true, source: r.source, totalScanned: r.totalScanned };
      }
      if (m === "follow-up") {
        syncOutlookInbox({ maxItems: 250, maxSent: 150 });
        const rep = computeFollowUpReport();
        return { ok: true, summary: rep.summary };
      }
      if (m === "product-quality") {
        const r = await syncProductQuality();
        return { ok: true, summary: r };
      }
      return { ok: false, error: `Unknown module: ${m}` };
    }

    if (name === "hrms_decide") {
      await ensureOfficeVpnConnected({ reason: "Pulse HRMS decide" });
      const q = readJsonSafe("hrms_queue.json", []).filter((x) => String(x.refNo) !== String(a.refNo));
      q.push({ refNo: String(a.refNo), action: a.action, comment: String(a.comment || ""), queuedAt: new Date().toISOString() });
      writeJsonSafe("hrms_queue.json", q);
      if (a.executeNow === false) return { ok: true, queued: true, refNo: a.refNo, action: a.action };
      const r = await runHrmsSync({ queue: q, dryRun: false });
      return { ok: true, executed: true, refNo: a.refNo, action: a.action, processed: r.processed || [] };
    }

    if (name === "global_approval_decide") {
      await ensureOfficeVpnConnected({ reason: "Pulse Global Approval decide" });
      const q = readJsonSafe("ga_queue.json", []).filter((x) => String(x.code) !== String(a.code));
      q.push({ code: String(a.code), action: a.action, remark: String(a.remark || ""), queuedAt: new Date().toISOString() });
      writeJsonSafe("ga_queue.json", q);
      if (a.executeNow === false) return { ok: true, queued: true, code: a.code, action: a.action };
      const r = await runGlobalApprovalSync({ queue: q, dryRun: false });
      return { ok: true, executed: true, code: a.code, action: a.action, processed: r.processed || [] };
    }

    if (name === "discount_decide") {
      await ensureOfficeVpnConnected({ reason: "Pulse Discount decide" });
      const q = readJsonSafe("discount_queue.json", []).filter((x) => String(x.reqId) !== String(a.reqId));
      q.push({
        reqId: String(a.reqId),
        action: a.action,
        editedDiscount: a.editedDiscount !== undefined ? Number(a.editedDiscount) : undefined,
        remarks: String(a.remarks || ""),
        queuedAt: new Date().toISOString(),
      });
      writeJsonSafe("discount_queue.json", q);
      if (a.executeNow === false) return { ok: true, queued: true, reqId: a.reqId, action: a.action };
      const r = await runDiscountSync({ queue: q, dryRun: false });
      return { ok: true, executed: true, reqId: a.reqId, action: a.action, processed: r.processed || [] };
    }

    if (name === "oracle_decide") {
      await ensureOfficeVpnConnected({ reason: "Pulse Oracle decide" });
      const q = readJsonSafe("oracle_queue.json", []).filter((x) => String(x.notificationId || x.id) !== String(a.notificationId));
      q.push({ notificationId: String(a.notificationId), action: "approve", queuedAt: new Date().toISOString() });
      writeJsonSafe("oracle_queue.json", q);
      if (a.executeNow === false) return { ok: true, queued: true, notificationId: a.notificationId };
      const r = await runOracleSync({ queue: q, dryRun: false });
      return { ok: true, executed: true, notificationId: a.notificationId, processed: r.processed || [] };
    }

    if (name === "whatsapp_action") {
      if (a.action === "search") {
        return searchWhatsAppMessages(a.query || "", { limit: 12 });
      }
      if (a.action === "send") {
        return await sendWaText(a.jidOrPhone, a.message);
      }
      return { ok: false, error: `Unknown whatsapp_action: ${a.action}` };
    }

    if (name === "mail_action") {
      if (a.action === "search") {
        const cache = readOutlookCache();
        const q = String(a.query || "").trim().toLowerCase();
        const all = [...(cache.items || []), ...(cache.sentItems || [])];
        const hits = q
          ? all.filter((m) => [m.senderName, m.senderEmail, m.to, m.subject, m.snippet].join(" ").toLowerCase().includes(q))
          : all;
        return {
          ok: true,
          count: hits.length,
          items: hits.slice(0, 12).map((m) => ({
            id: m.ewsId || m.entryId,
            folder: m.folder || "inbox",
            from: `${m.senderName || ""} <${m.senderEmail || ""}>`,
            subject: m.subject,
            snippet: String(m.snippet || "").slice(0, 180),
            time: m.receivedAt || m.time,
            unread: !!m.unread,
          })),
        };
      }
      if (a.action === "read") {
        const det = getMailMessage(a.mailId);
        return {
          ok: true,
          subject: det.item?.subject,
          from: det.item?.senderName || det.item?.senderEmail,
          to: det.item?.to,
          cc: det.item?.cc,
          bodyText: String(det.item?.bodyText || "").slice(0, 2500),
          attachments: (det.item?.attachments || []).map((x) => x.name),
        };
      }
      if (a.action === "send") {
        return sendNewMail({ to: a.to, cc: a.cc, subject: a.subject, body: a.body });
      }
      if (a.action === "reply") {
        return replyToMail({ id: a.mailId, mode: a.mode || "reply", to: a.to, cc: a.cc, body: a.body });
      }
      return { ok: false, error: `Unknown mail_action: ${a.action}` };
    }

    if (name === "followup_action") {
      if (a.action === "list") {
        const rep = computeFollowUpReport();
        return {
          ok: true,
          summary: rep.summary,
          items: rep.items.slice(0, 15).map((x) => ({
            itemKey: x.itemKey,
            person: x.personName,
            channel: x.channel,
            groupOrSubject: x.groupName || x.subject,
            hoursAgo: x.hoursAgo,
            isOverdue: x.isOverdue,
            aiStatus: x.ai?.status || null,
            aiReason: x.ai?.reason || "",
            suggestedReply: x.ai?.suggestedReply || "",
          })),
        };
      }
      if (a.action === "ai_check") {
        const r = await evaluateFollowUpWithAi({ limit: Math.min(20, Number(a.limit) || 10) });
        return { ok: true, analyzedCount: r.analyzedCount, summary: r.summary };
      }
      if (a.action === "dismiss") {
        return dismissFollowUpItem(a.itemKey);
      }
      return { ok: false, error: `Unknown followup_action: ${a.action}` };
    }

    if (name === "google_drive") {
      const max = Math.min(50, Math.max(1, Number(a.max) || 10));
      if (a.action === "recent") return runGdriveReadonly(["recent", "--max", String(max)]);
      if (a.action === "ls") {
        const args = ["ls"];
        if (a.folderId) args.push(String(a.folderId));
        args.push("--max", String(max));
        return runGdriveReadonly(args);
      }
      if (a.action === "search") {
        const q = String(a.query || "").trim();
        if (!q) return { ok: false, error: "Search query is required." };
        return runGdriveReadonly(["search", "--name-contains", q]);
      }
      if (a.action === "info") {
        if (!a.fileId) return { ok: false, error: "fileId is required." };
        return runGdriveReadonly(["info", String(a.fileId)]);
      }
      if (a.action === "export_text") {
        if (!a.fileId) return { ok: false, error: "fileId is required." };
        return runGdriveReadonly(["export", String(a.fileId), "--format", "text/plain"]);
      }
      return { ok: false, error: `Unknown google_drive action: ${a.action}` };
    }

    return { ok: false, error: `Unknown tool: ${name}` };
  } catch (err) {
    logWork("PULSE", "err", `Tool ${name} failed: ${err.message || err}`);
    return { ok: false, error: err.message || String(err) };
  }
}

module.exports = {
  PULSE_TOOL_DECLARATIONS,
  executePulseTool,
};
