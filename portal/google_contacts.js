const fs = require("node:fs");
const path = require("node:path");

const DATA_DIR = path.join(__dirname, "data");
const WORKSPACE_ROOT = path.resolve(__dirname, "..");
const PHONEBOOK_CACHE_FILE = path.join(DATA_DIR, "phonebook_cache.json");
const CUSTOM_CONTACTS_FILE = path.join(DATA_DIR, "google_contacts_custom.json");
const GOOGLE_CSV_PATH = path.join(WORKSPACE_ROOT, "Google_Contacts_CLEAN_MASTER.csv");

function safeReadJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function safeWriteJson(filePath, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function last10(v) {
  const d = String(v || "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : "";
}

function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === "," && !inQ) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function loadGoogleCsvContacts() {
  if (!fs.existsSync(GOOGLE_CSV_PATH)) return [];
  const raw = fs.readFileSync(GOOGLE_CSV_PATH, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const idx = (keys) => headers.findIndex((h) => keys.some((k) => h === k || h.includes(k)));
  const iName = idx(["first name", "name"]);
  const iMid = idx(["middle name"]);
  const iLast = idx(["last name", "family name"]);
  const iPhone = idx(["phone 1 - value", "phone 2 - value", "mobile"]);
  const iEmail = idx(["e-mail 1 - value", "e-mail 2 - value", "email"]);
  const iOrg = idx(["organization department", "organization name", "organization title", "company", "department"]);
  const iNotes = idx(["notes", "id"]);

  const out = [];
  for (let r = 1; r < lines.length; r++) {
    const cols = parseCsvLine(lines[r]);
    const fullName = [
      iName >= 0 ? cols[iName] : "",
      iMid >= 0 && iMid !== iName ? cols[iMid] : "",
      iLast >= 0 && iLast !== iName ? cols[iLast] : "",
    ].filter(Boolean).join(" ").trim();
    const rawPhone = iPhone >= 0 ? String(cols[iPhone] || "").trim() : "";
    const phone = /[0-9]{7,}/.test(rawPhone) ? rawPhone : "";
    const rawEmail = iEmail >= 0 ? String(cols[iEmail] || "").trim() : "";
    const email = rawEmail.includes("@") ? rawEmail : "";
    const org = iOrg >= 0 ? String(cols[iOrg] || "").trim() : "";
    const notes = iNotes >= 0 ? String(cols[iNotes] || "").trim() : "";
    if (!fullName && !phone && !email) continue;
    out.push({
      id: `gcsv-${r}`,
      name: fullName || phone || email,
      phone,
      email,
      org,
      notes,
      source: "Google CSV",
    });
  }
  return out;
}

function getCustomContacts() {
  const data = safeReadJson(CUSTOM_CONTACTS_FILE, { contacts: [] });
  return Array.isArray(data?.contacts) ? data.contacts : [];
}

function saveCustomContacts(contacts) {
  safeWriteJson(CUSTOM_CONTACTS_FILE, { contacts, updatedAt: new Date().toISOString() });
}

function listAllContacts({ q = "", limit = 150, offset = 0 } = {}) {
  const custom = getCustomContacts().map((c) => ({ ...c, source: c.source || "Custom" }));
  const gCsv = loadGoogleCsvContacts();
  const pb = safeReadJson(PHONEBOOK_CACHE_FILE, { byLast10: {}, byEmpId: {} });

  const merged = [...custom];
  const seenPhones = new Set(custom.map((c) => last10(c.phone)).filter(Boolean));

  for (const c of gCsv) {
    const l10 = last10(c.phone);
    if (l10 && seenPhones.has(l10)) continue;
    if (l10) seenPhones.add(l10);
    merged.push(c);
  }
  for (const [l10, name] of Object.entries(pb.byLast10 || {})) {
    if (!l10 || seenPhones.has(l10)) continue;
    seenPhones.add(l10);
    merged.push({
      id: `pb-${l10}`,
      name: String(name || ""),
      phone: `+880${l10}`,
      email: "",
      org: "",
      notes: "",
      source: "Phonebook",
    });
  }

  const query = String(q || "").trim().toLowerCase();
  const filtered = query
    ? merged.filter((c) => `${c.name} ${c.phone} ${c.email} ${c.org} ${c.notes}`.toLowerCase().includes(query))
    : merged;

  const start = Math.max(0, Number(offset) || 0);
  const lim = Math.min(500, Math.max(10, Number(limit) || 150));

  return {
    stats: {
      total: merged.length,
      customCount: custom.length,
      googleCsvCount: gCsv.length,
      phonebookCount: Object.keys(pb.byLast10 || {}).length,
      hasGoogleCsv: fs.existsSync(GOOGLE_CSV_PATH),
    },
    filteredTotal: filtered.length,
    contacts: filtered.slice(start, start + lim),
  };
}

function upsertCustomContact(input) {
  const name = String(input?.name || "").trim();
  const phone = String(input?.phone || "").trim();
  const email = String(input?.email || "").trim();
  const org = String(input?.org || "").trim();
  const notes = String(input?.notes || "").trim();
  if (!name && !phone) throw new Error("Contact name or phone is required.");
  const list = getCustomContacts();
  const id = input?.id && !String(input.id).startsWith("gcsv-") && !String(input.id).startsWith("pb-")
    ? String(input.id)
    : `cust-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const entry = { id, name: name || phone, phone, email, org, notes, source: "Custom", updatedAt: new Date().toISOString() };
  const idx = list.findIndex((c) => c.id === id);
  if (idx >= 0) list[idx] = entry;
  else list.unshift(entry);
  saveCustomContacts(list);

  // Immediately inject into phonebook_cache.json for instant WA/Follow-Up name resolution
  const l10 = last10(phone);
  if (l10 && name) {
    const pb = safeReadJson(PHONEBOOK_CACHE_FILE, { byLast10: {}, byEmpId: {}, builtAt: new Date().toISOString() });
    pb.byLast10 = pb.byLast10 || {};
    pb.byLast10[l10] = name;
    safeWriteJson(PHONEBOOK_CACHE_FILE, pb);
  }
  return { ok: true, contact: entry };
}

function deleteCustomContact(id) {
  const list = getCustomContacts().filter((c) => c.id !== String(id || ""));
  saveCustomContacts(list);
  return { ok: true };
}

function importContactsCsv(csvText) {
  const raw = String(csvText || "").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error("CSV must have a header row and at least 1 contact.");
  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const idx = (keys) => headers.findIndex((h) => keys.some((k) => h.includes(k)));
  const iName = idx(["name", "first name"]);
  const iLast = idx(["last name", "family name"]);
  const iPhone = idx(["phone", "mobile"]);
  const iEmail = idx(["e-mail", "email"]);
  const iOrg = idx(["organization", "company", "department"]);
  const list = getCustomContacts();
  const pb = safeReadJson(PHONEBOOK_CACHE_FILE, { byLast10: {}, byEmpId: {}, builtAt: new Date().toISOString() });
  pb.byLast10 = pb.byLast10 || {};
  let imported = 0;

  for (let r = 1; r < lines.length; r++) {
    const cols = parseCsvLine(lines[r]);
    const name = [iName >= 0 ? cols[iName] : "", iLast >= 0 && iLast !== iName ? cols[iLast] : ""].filter(Boolean).join(" ").trim();
    const phone = iPhone >= 0 ? String(cols[iPhone] || "").trim() : "";
    const email = iEmail >= 0 ? String(cols[iEmail] || "").trim() : "";
    const org = iOrg >= 0 ? String(cols[iOrg] || "").trim() : "";
    if (!name && !phone) continue;
    const entry = {
      id: `imp-${Date.now()}-${r}`,
      name: name || phone,
      phone,
      email,
      org,
      notes: "Imported CSV",
      source: "Imported",
      updatedAt: new Date().toISOString(),
    };
    list.unshift(entry);
    const l10 = last10(phone);
    if (l10 && name) pb.byLast10[l10] = name;
    imported++;
  }
  saveCustomContacts(list.slice(0, 5000));
  safeWriteJson(PHONEBOOK_CACHE_FILE, pb);
  return { ok: true, imported };
}

function exportContactsCsv() {
  const all = listAllContacts({ limit: 50000 }).contacts;
  const esc = (s) => `"${String(s || "").replace(/"/g, '""')}"`;
  const rows = ["Name,Phone 1 - Value,E-mail 1 - Value,Organization 1 - Name,Notes,Source"];
  for (const c of all) {
    rows.push([esc(c.name), esc(c.phone), esc(c.email), esc(c.org), esc(c.notes), esc(c.source)].join(","));
  }
  return rows.join("\r\n");
}

module.exports = {
  listAllContacts,
  upsertCustomContact,
  deleteCustomContact,
  importContactsCsv,
  exportContactsCsv,
};
