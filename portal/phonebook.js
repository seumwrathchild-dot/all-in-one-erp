const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const DATA_DIR = path.join(__dirname, "data");
const WORKSPACE_ROOT = path.resolve(__dirname, "..");
const CACHE_FILE = path.join(DATA_DIR, "phonebook_cache.json");

const SOURCES = [
  path.join(WORKSPACE_ROOT, "Google_Contacts_CLEAN_MASTER.csv"),
  path.join(WORKSPACE_ROOT, "CSM Employee.xlsx"),
  path.join(WORKSPACE_ROOT, "WhatsApp_Contacts.xlsx"),
];

let cache = { byLast10: {}, byEmpId: {}, builtAt: null };
let loaded = false;

function normDigits(v) {
  return String(v || "").replace(/\D/g, "");
}

function last10(v) {
  const d = normDigits(v);
  return d.length >= 10 ? d.slice(-10) : "";
}

function extractPhoneFromJidOrPhone(jidOrPhone) {
  const raw = String(jidOrPhone || "").split("@")[0].split(":")[0];
  return normDigits(raw);
}

function needsRebuild() {
  if (!fs.existsSync(CACHE_FILE)) return true;
  let cacheMtime = 0;
  try {
    cacheMtime = fs.statSync(CACHE_FILE).mtimeMs;
  } catch {
    return true;
  }
  for (const src of SOURCES) {
    if (fs.existsSync(src)) {
      try {
        if (fs.statSync(src).mtimeMs > cacheMtime) return true;
      } catch {}
    }
  }
  return false;
}

function buildPhonebookCache() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const pyScript = `
import csv, json, os, re, sys
from datetime import datetime, timezone

ws = sys.argv[1]
out_path = sys.argv[2]

def last10(v):
    d = re.sub(r"\\D", "", str(v or ""))
    return d[-10:] if len(d) >= 10 else ""

by_last10 = {}
by_emp_id = {}

# Priority 3 (lowest): WhatsApp_Contacts.xlsx
wa_path = os.path.join(ws, "WhatsApp_Contacts.xlsx")
if os.path.exists(wa_path):
    try:
        import openpyxl
        wb = openpyxl.load_workbook(wa_path, read_only=True, data_only=True)
        ws_sheet = wb.active
        for row in ws_sheet.iter_rows(min_row=2, values_only=True):
            if not row or len(row) < 4:
                continue
            name = str(row[1] or "").strip()
            ctype = str(row[2] or "").strip().lower()
            if not name or ctype == "group" or "@g.us" in str(row[4] if len(row) > 4 else ""):
                continue
            for val in (row[3], row[4] if len(row) > 4 else ""):
                l10 = last10(val)
                if l10 and name and not re.match(r"^\\+?\\d+$", name):
                    by_last10[l10] = name
        wb.close()
    except Exception as e:
        sys.stderr.write(f"WhatsApp_Contacts.xlsx warning: {e}\\n")

# Priority 2: CSM Employee.xlsx
csm_path = os.path.join(ws, "CSM Employee.xlsx")
if os.path.exists(csm_path):
    try:
        import openpyxl
        wb = openpyxl.load_workbook(csm_path, read_only=True, data_only=True)
        ws_sheet = wb.active
        headers = [str(h or "").strip().lower() for h in next(ws_sheet.iter_rows(min_row=1, max_row=1, values_only=True), [])]
        def idx_of(keys, default=-1):
            for k in keys:
                for i, h in enumerate(headers):
                    if k in h:
                        return i
            return default
        i_id = idx_of(["emp id", "employee id"], 1)
        i_name = idx_of(["emp name", "employee name", "name"], 2)
        i_mob = idx_of(["mobile", "phone"], 11)
        i_mail = idx_of(["email", "mail"], 12)
        for row in ws_sheet.iter_rows(min_row=2, values_only=True):
            if not row:
                continue
            emp_id = str(row[i_id] or "").strip() if 0 <= i_id < len(row) else ""
            if emp_id.endswith(".0"):
                emp_id = emp_id[:-2]
            name = str(row[i_name] or "").strip() if 0 <= i_name < len(row) else ""
            mob = str(row[i_mob] or "").strip() if 0 <= i_mob < len(row) else ""
            mail = str(row[i_mail] or "").strip() if 0 <= i_mail < len(row) else ""
            l10 = last10(mob)
            if l10 and name:
                by_last10[l10] = f"{name} ({emp_id})" if emp_id else name
            if emp_id and name:
                by_emp_id[emp_id] = {"name": name, "mobile": mob, "email": mail}
        wb.close()
    except Exception as e:
        sys.stderr.write(f"CSM Employee.xlsx warning: {e}\\n")

# Priority 1 (highest): Google_Contacts_CLEAN_MASTER.csv
gc_path = os.path.join(ws, "Google_Contacts_CLEAN_MASTER.csv")
if os.path.exists(gc_path):
    try:
        with open(gc_path, encoding="utf-8-sig", errors="ignore", newline="") as f:
            reader = csv.DictReader(f)
            for row in reader:
                parts = [
                    (row.get("First Name") or "").strip(),
                    (row.get("Middle Name") or "").strip(),
                    (row.get("Last Name") or "").strip(),
                ]
                name = " ".join(p for p in parts if p).strip()
                if not name:
                    continue
                for col in ("Phone 1 - Value", "Phone 2 - Value", "Phone 3 - Value"):
                    raw_val = str(row.get(col) or "")
                    for part in raw_val.split(":::"):
                        l10 = last10(part)
                        if l10:
                            by_last10[l10] = name
    except Exception as e:
        sys.stderr.write(f"Google_Contacts_CLEAN_MASTER.csv warning: {e}\\n")

result = {
    "builtAt": datetime.now(timezone.utc).isoformat(),
    "totalPhones": len(by_last10),
    "totalEmpIds": len(by_emp_id),
    "byLast10": by_last10,
    "byEmpId": by_emp_id,
}
with open(out_path, "w", encoding="utf-8") as out:
    json.dump(result, out, ensure_ascii=False)
print(json.dumps({"ok": True, "totalPhones": len(by_last10), "totalEmpIds": len(by_emp_id)}))
`;
  const tmpPy = path.join(DATA_DIR, "_build_phonebook.py");
  fs.writeFileSync(tmpPy, pyScript, "utf8");
  try {
    execFileSync("python", [tmpPy, WORKSPACE_ROOT, CACHE_FILE], {
      encoding: "utf8",
      timeout: 30000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    try { fs.unlinkSync(tmpPy); } catch {}
  }
}

function ensurePhonebookLoaded(forceRebuild = false) {
  if (loaded && !forceRebuild && !needsRebuild()) return cache;
  try {
    if (forceRebuild || needsRebuild()) {
      buildPhonebookCache();
    }
    if (fs.existsSync(CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
      cache = {
        byLast10: parsed.byLast10 || {},
        byEmpId: parsed.byEmpId || {},
        builtAt: parsed.builtAt || null,
      };
    }
  } catch (err) {
    console.error("[Phonebook] Load/build warning:", err?.message || err);
  }
  loaded = true;
  return cache;
}

function lookupNameByPhone(phoneOrJid) {
  if (!loaded) ensurePhonebookLoaded();
  const l10 = last10(extractPhoneFromJidOrPhone(phoneOrJid));
  if (!l10) return "";
  return cache.byLast10[l10] || "";
}

function lookupEmpById(empId) {
  if (!loaded) ensurePhonebookLoaded();
  const k = String(empId || "").trim();
  return k ? cache.byEmpId[k] || null : null;
}

function formatContactDisplay(jidOrPhone, fallbackName = "") {
  const phone = extractPhoneFromJidOrPhone(jidOrPhone);
  const formattedPhone = phone ? `+${phone}` : "";
  const cleanFallback = String(fallbackName || "").trim();
  const isFallbackJustPhone = !cleanFallback || /^\+?\d[\d\s-]*$/.test(cleanFallback) || cleanFallback.toLowerCase() === "member";
  const resolvedName = lookupNameByPhone(phone) || (!isFallbackJustPhone ? cleanFallback : "");

  if (resolvedName && formattedPhone) {
    const l10 = last10(phone);
    if (l10 && normDigits(resolvedName).includes(l10)) {
      return resolvedName;
    }
    return `${resolvedName} (${formattedPhone})`;
  }
  if (resolvedName) return resolvedName;
  if (formattedPhone) return formattedPhone;
  return cleanFallback || String(jidOrPhone || "");
}

module.exports = {
  ensurePhonebookLoaded,
  lookupNameByPhone,
  lookupEmpById,
  formatContactDisplay,
};
