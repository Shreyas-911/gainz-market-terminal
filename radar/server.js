const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");

const PORT = Number(process.env.PORT || 4174);
const ROOT = __dirname;
const INDEX_FILE = path.join(ROOT, "index.html");
const DATA_FILE = path.join(ROOT, "data.json");
const TMP_FILE = path.join(ROOT, ".data.tmp");
const WEBHOOK = process.env.RADAR_WEBHOOK_URL || "";
const INGEST_TOKEN = process.env.RADAR_INGEST_TOKEN || "";

const LIMITS = { growth: 25, analysts: 15, positives: 15, sector: 10, history: 15, momentum: 10, room: 10 };
const BUCKETS = ["A", "B1", "B2", "C", "D"];

function emptyData() {
  return {
    generatedAt: null,
    lastBuild: null,
    items: { A: [], B1: [], B2: [], C: [], D: [] },
    sourceRecords: [],
    changes: [],
    exclusions: [],
    brief: null
  };
}

async function readData() {
  try {
    const raw = await fs.readFile(DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return {
      ...emptyData(),
      ...parsed,
      items: { ...emptyData().items, ...(parsed.items || {}) }
    };
  } catch (error) {
    return emptyData();
  }
}

async function writeData(data) {
  await fs.writeFile(TMP_FILE, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(TMP_FILE, DATA_FILE);
}

function sendJSON(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (error) { throw new Error("Invalid JSON body"); }
}

function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

function todayIST() {
  const p = istParts();
  return `${p.year}-${p.month}-${p.day}`;
}

function dateKey(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function daysUntil(dateString) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString || "")) return NaN;
  const target = Date.parse(`${dateString}T00:00:00Z`);
  const today = Date.parse(`${todayIST()}T00:00:00Z`);
  return Math.round((target - today) / 86_400_000);
}

function verifiedDate(record) {
  const sources = Array.isArray(record.sources) ? record.sources : [];
  const exchange = sources.some((source) => String(source.type).toLowerCase() === "exchange");
  const calendars = new Set(
    sources
      .filter((source) => String(source.type).toLowerCase() === "calendar")
      .map((source) => source.url || source.label || source.name || "")
      .filter(Boolean)
  );
  return { ok: exchange || calendars.size >= 2, exchange, calendars: calendars.size };
}

function backedByEvidence(record) {
  const sources = Array.isArray(record.sources) ? record.sources : [];
  const evidence = Array.isArray(record.evidence) ? record.evidence.map((item) => String(item).toLowerCase()) : [];
  return sources.some((source) => ["filing", "estimate", "exchange"].includes(String(source.type).toLowerCase()))
    || evidence.some((item) => ["filing", "estimate", "broker", "exchange"].includes(item));
}

function score(record) {
  const metrics = record.metrics || {};
  let total = 0;
  for (const [key, max] of Object.entries(LIMITS)) {
    const value = Number(metrics[key]);
    const safe = Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : 0;
    total += safe;
  }
  return Math.min(100, Math.round(total));
}

function cleanBullets(record) {
  const bullets = Array.isArray(record.bullets) ? record.bullets.map((item) => String(item || "").trim()).filter(Boolean) : [];
  return bullets.length === 3 ? bullets : null;
}

function classify(record, exclusions) {
  const name = String(record.name || "").trim().toUpperCase();
  if (!name) return null;

  const bullets = cleanBullets(record);
  if (!bullets) {
    exclusions.push({ name, reason: "Incomplete research bullets", date: record.resultsDate || null });
    return null;
  }

  const days = daysUntil(record.resultsDate);
  if (!Number.isFinite(days)) {
    exclusions.push({ name, reason: "Date missing or invalid", date: record.resultsDate || null });
    return null;
  }
  if (days < 0) {
    exclusions.push({ name, reason: "Reported", date: record.resultsDate });
    return null;
  }
  if (days > 7) {
    exclusions.push({ name, reason: "Outside 7-day window", date: record.resultsDate });
    return null;
  }

  const verification = verifiedDate(record);
  if (!verification.ok) {
    exclusions.push({ name, reason: "Date not verified by filing or two calendars", date: record.resultsDate });
    return null;
  }

  const mcap = Number(record.marketCapCr);
  const lossMaker = Boolean(record.lossMaker);
  const governanceIssue = Boolean(record.governanceIssue);
  const pledge = Number(record.pledgePct || 0);

  if (record.tag === "D") {
    if (!record.weakLastQuarter || !record.recoveryEvidence) {
      exclusions.push({ name, reason: "Turnaround lacks weak quarter or recovery evidence", date: record.resultsDate });
      return null;
    }
    return {
      id: `${name}-${record.resultsDate}`,
      name,
      date: record.resultsDate,
      bullets,
      tag: "D",
      list: "D",
      reason: bullets[0],
      sources: record.sources,
      verified: verification,
      score: score(record)
    };
  }

  if (lossMaker || governanceIssue || pledge > 25) {
    exclusions.push({ name, reason: lossMaker ? "Loss-maker" : governanceIssue ? "Governance issue" : "Pledge above 25%", date: record.resultsDate });
    return null;
  }

  const points = score(record);
  const growth = Math.max(0, Math.min(LIMITS.growth, Number(record.metrics?.growth || 0)));
  const history = Math.max(0, Math.min(LIMITS.history, Number(record.metrics?.history || 0)));
  const backed = backedByEvidence(record);

  let tag = null;
  if (points >= 75 && growth >= 7 && history >= 7 && backed) tag = "A";
  else if (points >= 65 && backed) tag = "B";
  else {
    exclusions.push({ name, reason: `Score ${points}/100 below threshold or unbacked`, date: record.resultsDate });
    return null;
  }

  let list = tag;
  if (tag === "B") {
    if (!Number.isFinite(mcap) || mcap < 5000) {
      exclusions.push({ name, reason: "Below Rs.5,000 cr B-list floor", date: record.resultsDate });
      return null;
    }
    list = mcap >= 20000 ? "B1" : "B2";
  }

  return {
    id: `${name}-${record.resultsDate}`,
    name,
    date: record.resultsDate,
    bullets,
    tag,
    list,
    reason: bullets[0],
    mcapCr: tag === "B" ? mcap : undefined,
    sources: record.sources,
    verified: verification,
    score: points
  };
}

function diffChanges(previous, next) {
  const before = new Map();
  const after = new Map();
  BUCKETS.forEach((bucket) => {
    (previous.items?.[bucket] || []).forEach((item) => before.set(item.id, { ...item, bucket }));
    (next.items?.[bucket] || []).forEach((item) => after.set(item.id, { ...item, bucket }));
  });
  const changes = [];
  for (const [id, item] of after) {
    const old = before.get(id);
    if (!old) changes.push({ type: "Added", name: item.name, date: item.date, tag: item.tag, bucket: item.bucket });
    else if (old.bucket !== item.bucket || old.tag !== item.tag) {
      changes.push({ type: "Moved", name: item.name, date: item.date, from: old.bucket, to: item.bucket });
    }
  }
  for (const [id, item] of before) {
    if (!after.has(id)) changes.push({ type: "Removed", name: item.name, date: item.date, tag: item.tag });
  }
  return changes;
}

function buildWeekOverview(items) {
  const all = BUCKETS.flatMap((bucket) => items[bucket] || []);
  const grouped = new Map();
  all.forEach((item) => {
    if (!grouped.has(item.date)) grouped.set(item.date, []);
    grouped.get(item.date).push({ name: item.name, tag: item.tag, reason: item.reason });
  });
  const dates = [...grouped.keys()].sort();
  return dates.map((date) => ({
    date,
    label: new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "2-digit", month: "short" }).format(new Date(`${date}T00:00:00Z`)),
    items: grouped.get(date)
  }));
}

async function rebuild(kind = "full") {
  const data = await readData();
  const exclusions = [];
  const items = { A: [], B1: [], B2: [], C: [], D: [] };

  for (const record of data.sourceRecords || []) {
    const item = classify(record, exclusions);
    if (!item) continue;
    if (item.tag === "D") items.D.push(item);
    else if (item.tag === "A") items.A.push(item);
    else if (item.tag === "B") items[item.list].push(item);
    if (item.date === (() => {
      const t = new Date(`${todayIST()}T00:00:00Z`);
      t.setUTCDate(t.getUTCDate() + 1);
      return dateKey(t);
    })()) {
      items.C.push({ ...item, tag: "C", reason: item.reason });
    }
  }

  const changes = diffChanges(data, { items });
  const now = new Date().toISOString();
  data.items = items;
  data.changes = changes;
  data.exclusions = exclusions;
  data.generatedAt = now;
  data.lastBuild = { kind, at: now, istDate: todayIST() };
  data.brief = {
    dateIST: todayIST(),
    generatedAt: now,
    overview: buildWeekOverview(items),
    changes,
    exclusions,
    dashboard: "/"
  };
  await writeData(data);

  if (WEBHOOK && kind === "full") {
    try {
      await fetch(WEBHOOK, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data.brief)
      });
    } catch (error) {
      console.error("webhook failed:", error.message);
    }
  }
  console.log(`radar rebuilt (${kind}) at ${now} — ${BUCKETS.reduce((sum, b) => sum + items[b].length, 0)} verified items`);
  return data;
}

let lastTickMinute = "";
let ran745 = false;
let ran800 = false;

async function scheduler() {
  const p = istParts();
  const minute = `${p.hour}:${p.minute}`;
  if (minute !== lastTickMinute) {
    lastTickMinute = minute;
    if (minute === "07:45" && !ran745) {
      ran745 = true;
      await rebuild("c-prune");
    }
    if (minute === "08:00" && !ran800) {
      ran800 = true;
      await rebuild("full");
    }
  }
  if (p.hour === "00" && Number(p.minute) < 2) {
    ran745 = false;
    ran800 = false;
  }
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);

    if (url.pathname === "/api/radar") {
      sendJSON(response, 200, await readData());
      return;
    }

    if (url.pathname === "/api/brief") {
      const data = await readData();
      sendJSON(response, 200, data.brief || { dateIST: todayIST(), overview: [], changes: [], exclusions: [], dashboard: "/" });
      return;
    }

    if (url.pathname === "/api/ingest" && request.method === "POST") {
      if (INGEST_TOKEN && request.headers["x-radar-token"] !== INGEST_TOKEN) {
        sendJSON(response, 401, { error: "Unauthorized" });
        return;
      }
      const body = await readBody(request);
      if (!Array.isArray(body.records)) {
        sendJSON(response, 400, { error: "records must be an array" });
        return;
      }
      const data = await readData();
      const seen = new Set((data.sourceRecords || []).map((record) => `${record.name}-${record.resultsDate}`));
      let added = 0;
      for (const record of body.records) {
        const key = `${record.name}-${record.resultsDate}`;
        if (seen.has(key)) continue;
        data.sourceRecords.push(record);
        seen.add(key);
        added += 1;
      }
      await writeData(data);
      const rebuilt = await rebuild("ingest");
      sendJSON(response, 200, { added, items: rebuilt.items, exclusions: rebuilt.exclusions });
      return;
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      const html = await fs.readFile(INDEX_FILE);
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff"
      });
      response.end(html);
      return;
    }

    sendJSON(response, 404, { error: "Not found" });
  } catch (error) {
    console.error(error);
    sendJSON(response, 500, { error: error.message || "Server error" });
  }
});

server.listen(PORT, () => {
  console.log(`Pre-Results Radar running at http://localhost:${PORT}`);
  writeData(emptyData()).catch(() => {});
  rebuild("startup");
  setInterval(scheduler, 30_000);
});
