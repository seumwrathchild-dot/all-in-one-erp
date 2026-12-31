const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const DATA_DIR = path.join(__dirname, "data");
const RAW_DIR = path.join(DATA_DIR, "raw");
const CELLPHONE_FILE_ID = "1O3f-NF22yyp5gh7lgyX5KECvo4o971q_"; // product-database-full-2019-2026.json
const IT_FILE_ID = "17sIyLA7MDKqCfAxYgw3CdeuuRpoIxXYB"; // product-db-it-report-snapshot.json

const CELLPHONE_RAW = path.join(RAW_DIR, "cellphone_snapshot.json");
const IT_RAW = path.join(RAW_DIR, "it_snapshot.json");
const CELLPHONE_OUT = path.join(DATA_DIR, "cellphone_quality.json");
const IT_OUT = path.join(DATA_DIR, "it_quality.json");

function slugify(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "item";
}

function downloadFromDrive(fileId, destPath) {
  execFileSync("gdrive", ["readonly", "download", fileId, "--out", destPath], {
    stdio: "pipe",
    timeout: 120000,
  });
}

function monthsBetween(releaseDate, asOfDate) {
  if (!releaseDate) return 0;
  const r = new Date(releaseDate);
  const a = asOfDate ? new Date(asOfDate) : new Date();
  if (Number.isNaN(r.getTime()) || Number.isNaN(a.getTime())) return 0;
  return Math.max(0, (a.getFullYear() - r.getFullYear()) * 12 + (a.getMonth() - r.getMonth()));
}

function classifyCellphone(ratePct, activated, returns) {
  if (activated > 0 && returns >= activated) return "critical";
  if (ratePct >= 15) return "critical";
  if (ratePct >= 8) return "watch";
  return "good";
}

function transformCellphone() {
  const raw = JSON.parse(fs.readFileSync(CELLPHONE_RAW, "utf8"));
  const asOf = raw.generatedAt || new Date().toISOString();
  const models = Array.isArray(raw.models) ? raw.models : [];

  const items = models
    .map((m) => {
      const activated = Number(m.activated) || 0;
      const repairs = Number(m.repairs) || 0;
      const replacements = Number(m.replacements) || 0;
      const returns = repairs + replacements;
      const ratePct = activated > 0 ? (returns / activated) * 100 : 0;
      const quality = classifyCellphone(ratePct, activated, returns);
      const ageMonths = monthsBetween(m.releaseDate, asOf);
      const ageDays = ageMonths * 30;
      const qualityScore = Math.max(0, Math.min(100, Math.round(100 - ratePct)));
      const phoneType = m.phoneType || "Unknown";
      const topIssues = Array.isArray(m.problems)
        ? m.problems.slice(0, 10).map((p) => ({
            issue: String(p.label || p.issue || "Unknown"),
            count: Number(p.count) || 0,
          }))
        : [];
      const releaseYear = m.releaseDate ? String(m.releaseDate).slice(0, 4) : "";

      return {
        id: `cp-${slugify(m.modelKey || m.model)}`,
        model: String(m.model || m.modelKey || "Unknown"),
        series: phoneType,
        releaseDate: m.releaseDate || "",
        releaseYear,
        quality,
        qualityScore,
        activated,
        repairs,
        replacements,
        returns,
        ageMonths,
        ageDays,
        summary: `${phoneType}${m.releaseDate ? ` · Released ${m.releaseDate}` : ""} · ${repairs.toLocaleString()} repairs + ${replacements.toLocaleString()} replacements · ${ratePct.toFixed(1)}% return rate.`,
        topIssues,
      };
    })
    .sort((a, b) => (b.releaseDate || "").localeCompare(a.releaseDate || "") || a.model.localeCompare(b.model));

  const payload = {
    updatedAt: asOf,
    source: "Google Drive · product-database-full-2019-2026.json",
    years: Array.isArray(raw.years) ? raw.years : [],
    sourceCounts: raw.sourceCounts || {},
    items,
  };

  fs.writeFileSync(CELLPHONE_OUT, JSON.stringify(payload), "utf8");
  return { models: items.length, updatedAt: asOf };
}

function transformIt() {
  const raw = JSON.parse(fs.readFileSync(IT_RAW, "utf8"));
  const asOf = raw.generatedAt || new Date().toISOString();
  const rows = Array.isArray(raw.modelReport?.rows) ? raw.modelReport.rows : [];

  const byCat = new Map();
  for (const r of rows) {
    const category = String(r.product || "UNCATEGORIZED").trim().toUpperCase();
    if (!byCat.has(category)) {
      byCat.set(category, {
        id: `it-${slugify(category)}`,
        category,
        sales: 0,
        returns: 0,
        repairs: 0,
        replacements: 0,
        models: [],
      });
    }
    const cat = byCat.get(category);
    const sales = Number(r.sales) || 0;
    const repairs = Number(r.repairs) || 0;
    const replacements = Number(r.replacements) || 0;
    const returns = repairs + replacements;
    cat.sales += sales;
    cat.repairs += repairs;
    cat.replacements += replacements;
    cat.returns += returns;
    cat.models.push({
      name: String(r.model || "Unknown"),
      sales,
      repairs,
      replacements,
      returns,
      releaseDate: r.releaseDate || "",
      ageMonths: Number(r.ageMonths) || 0,
    });
  }

  const categories = [...byCat.values()]
    .map((cat) => {
      cat.models.sort((a, b) => {
        const ra = a.sales > 0 ? a.returns / a.sales : 0;
        const rb = b.sales > 0 ? b.returns / b.sales : 0;
        return rb - ra || b.returns - a.returns || a.name.localeCompare(b.name);
      });
      const returnRate = cat.sales > 0 ? Number(((cat.returns / cat.sales) * 100).toFixed(1)) : 0;
      return {
        id: cat.id,
        category: cat.category,
        modelCount: cat.models.length,
        sales: cat.sales,
        returns: cat.returns,
        repairs: cat.repairs,
        replacements: cat.replacements,
        returnRate,
        models: cat.models,
      };
    })
    .sort((a, b) => a.category.localeCompare(b.category));

  const payload = {
    updatedAt: asOf,
    asOfDate: raw.asOfDate || "",
    source: "Google Drive · product-db-it-report-snapshot.json",
    counts: raw.counts || {},
    years: Array.isArray(raw.modelReport?.years) ? raw.modelReport.years : [],
    categories,
  };

  fs.writeFileSync(IT_OUT, JSON.stringify(payload), "utf8");
  return { categories: categories.length, models: rows.length, updatedAt: asOf };
}

function syncProductQuality({ download = true } = {}) {
  fs.mkdirSync(RAW_DIR, { recursive: true });
  let downloadedFromDrive = false;
  let usedLocalCache = false;
  let warning = "";
  if (download) {
    try {
      downloadFromDrive(CELLPHONE_FILE_ID, CELLPHONE_RAW);
      downloadFromDrive(IT_FILE_ID, IT_RAW);
      downloadedFromDrive = true;
    } catch (err) {
      if (fs.existsSync(CELLPHONE_RAW) && fs.existsSync(IT_RAW)) {
        usedLocalCache = true;
        warning = "gdrive CLI not available in system PATH — refreshed from local snapshot cache";
      } else {
        throw err;
      }
    }
  } else {
    usedLocalCache = true;
  }
  const cellphone = transformCellphone();
  const it = transformIt();
  return {
    ok: true,
    syncedAt: new Date().toISOString(),
    downloadedFromDrive,
    usedLocalCache,
    ...(warning ? { warning } : {}),
    cellphone,
    it,
  };
}

if (require.main === module) {
  const skipDownload = process.argv.includes("--skip-download");
  const result = syncProductQuality({ download: !skipDownload });
  console.log(JSON.stringify(result, null, 2));
}

module.exports = { syncProductQuality };
