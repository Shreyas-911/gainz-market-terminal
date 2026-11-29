const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");

const PORT = Number(process.env.PORT || 4173);
const CACHE_MS = 30_000;

// IDs must match the pick ids in gainz/index.html.
const QUOTE_MAP = {
  hal:            { symbol: "HAL.NS",        base: 4826.40 },
  icici:          { symbol: "ICICIBANK.NS",  base: 1368.20 },
  trent:          { symbol: "TRENT.NS",      base: 5740.50 },
  tatapower:      { symbol: "TATAPOWER.NS",  base: 438.60 },
  unominda:       { symbol: "UNOMINDA.NS",   base: 1186.30 },
  "reliance-intra": { symbol: "RELIANCE.NS", base: 1494.20 },
  "hdfcbank-intra": { symbol: "HDFCBANK.NS", base: 1784.60 },
  "tatamotors-intra": { symbol: "TATAMOTORS.NS", base: 1028.45 },
  "infy-intra":   { symbol: "INFY.NS",       base: 1642.10 },
  "sbin-intra":   { symbol: "SBIN.NS",       base: 846.30 },
  tcs:            { symbol: "TCS.NS",        base: 3292.00 },
  nifty:          { symbol: "^NSEI",         base: 26148.30 },
  bank:           { symbol: "^NSEBANK",      base: 59420.15 },
  vix:            { symbol: "^INDIAVIX",     base: 13.42 }
};

// Free quote APIs do not expose option-chain premiums reliably.
// These premiums are modelled from the live underlying spot and clearly labelled.
const OPTION_MAP = {
  "reliance-ce": { symbol: "RELIANCE.NS", baseSpot: 1494.20, basePrice: 28.40,  delta: 0.46 },
  "hdfcbank-ce": { symbol: "HDFCBANK.NS", baseSpot: 1784.60, basePrice: 24.75,  delta: 0.41 },
  "tcs-pe":      { symbol: "TCS.NS",       baseSpot: 3292.00, basePrice: 38.20,  delta: -0.38 },
  "tatamotors-ce": { symbol: "TATAMOTORS.NS", baseSpot: 1028.45, basePrice: 18.60, delta: 0.39 },
  "sbin-ce":     { symbol: "SBIN.NS",      baseSpot: 846.30,  basePrice: 12.45,  delta: 0.28 },
  "nifty-26200-ce": { symbol: "^NSEI",     baseSpot: 26148.30, basePrice: 148.50, delta: 0.48 },
  "nifty-26000-pe": { symbol: "^NSEI",     baseSpot: 26148.30, basePrice: 96.20,  delta: -0.31 },
  "banknifty-59500-ce": { symbol: "^NSEBANK", baseSpot: 59420.15, basePrice: 214.60, delta: 0.44 },
  "nifty-26100-ce": { symbol: "^NSEI",     baseSpot: 26148.30, basePrice: 112.80, delta: 0.55 },
  "banknifty-59000-pe": { symbol: "^NSEBANK", baseSpot: 59420.15, basePrice: 168.40, delta: -0.34 }
};

const FALLBACK_NEWS = [
  {
    id: "live-1", category: "macro", categoryLabel: "Macro", time: "live",
    source: "GAINZ desk", impact: "high",
    title: "RBI policy and rate commentary remain the biggest index trigger",
    summary: "Banking, autos and real estate usually react first to any change in rate guidance.",
    symbols: ["NIFTY", "BANKNIFTY", "HDFCBANK"]
  },
  {
    id: "live-2", category: "flows", categoryLabel: "Flows", time: "live",
    source: "GAINZ desk", impact: "medium",
    title: "Foreign and domestic flows keep deciding the day's trend",
    summary: "Flow headlines can reverse intraday moves quickly, especially near expiry.",
    symbols: ["NIFTY", "ICICIBANK", "RELIANCE"]
  }
];

let cache = { at: 0, data: null };
const clients = new Set();

function sendJSON(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(body));
}

function cleanText(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function tag(xml, name) {
  const match = xml.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`));
  return match ? cleanText(match[1]) : "";
}

function timeAgo(pubDate) {
  const timestamp = Date.parse(pubDate);
  if (!Number.isFinite(timestamp)) return "now";
  const minutes = Math.max(1, Math.round((Date.now() - timestamp) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function classify(title) {
  const text = title.toLowerCase();
  if (/sebi|regulation|rule|norm|circular|expiry norms/.test(text)) return ["regulation", "Regulation"];
  if (/fii|dii|flows|foreign fund/.test(text)) return ["flows", "Flows"];
  if (/crude|oil|us |fed|dollar|global|wall street|china/.test(text)) return ["global", "Global"];
  if (/earnings|result|q\d|profit|revenue|order|guidance|quarter/.test(text)) return ["earnings", "Earnings"];
  return ["macro", "Macro"];
}

function impactOf(title) {
  const text = title.toLowerCase();
  if (/rbi|repo|crude|sebi|record|crash|surge|order|budget|rate/.test(text)) return "high";
  if (/result|earnings|flows|fii|dii|guidance/.test(text)) return "medium";
  return "low";
}

function symbolsOf(title) {
  const text = title.toLowerCase();
  const found = [];
  const known = [
    ["nifty", "NIFTY"], ["bank nifty", "BANKNIFTY"], ["sensex", "SENSEX"],
    ["reliance", "RELIANCE"], ["hdfc", "HDFCBANK"], ["infosys", "INFY"],
    ["tcs", "TCS"], ["icici", "ICICIBANK"], ["sbi", "SBIN"], ["hal", "HAL"],
    ["rbi", "RBI"], ["crude", "CRUDE"], ["sebi", "SEBI"]
  ];
  known.forEach(([needle, label]) => {
    if (text.includes(needle) && !found.includes(label)) found.push(label);
  });
  return found.slice(0, 4).length ? found.slice(0, 4) : ["NIFTY"];
}

async function getNews() {
  const url = "https://news.google.com/rss/search?q=Nifty+OR+Sensex+OR+BSE+OR+RBI+OR+India+market&hl=en-IN&gl=IN&ceid=IN:en";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; GAINZDemo/1.0)" },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`RSS ${response.status}`);
    const xml = await response.text();
    const blocks = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 30);
    const items = [];
    for (const [index, match] of blocks.entries()) {
      const block = match[1];
      const rawTitle = tag(block, "title");
      const parts = rawTitle.split(" - ");
      const source = parts.length > 1 ? parts.pop() : "News wire";
      const title = parts.join(" - ") || rawTitle;
      if (/nseindia\.com|live share\/stock market news|news & updates|stock market news & updates/i.test(title)) continue;
      const [category, categoryLabel] = classify(title);
      items.push({
        id: `rss-${index}-${Buffer.from(title).toString("base64url").slice(0, 8)}`,
        category,
        categoryLabel,
        time: timeAgo(tag(block, "pubDate")),
        source,
        impact: impactOf(title),
        title,
        summary: `${title}. Headline via ${source}. Verify with the original source before acting.`,
        symbols: symbolsOf(title)
      });
      if (items.length >= 12) break;
    }
    return items.length ? items : FALLBACK_NEWS;
  } catch (error) {
    return FALLBACK_NEWS;
  } finally {
    clearTimeout(timer);
  }
}

async function getYahooQuote(symbol) {
  const endpoint =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?range=1d&interval=5m&includePrePost=false`;
  const response = await fetch(endpoint, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; GAINZDemo/1.0)" },
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error(`${symbol}: ${response.status}`);
  const payload = await response.json();
  const result = payload?.chart?.result?.[0];
  const meta = result?.meta || {};
  const closes = result?.indicators?.quote?.[0]?.close || [];
  const last = [...closes].reverse().find((value) => Number.isFinite(value));
  const price = Number.isFinite(meta.regularMarketPrice) ? meta.regularMarketPrice : last;
  const previous = Number.isFinite(meta.chartPreviousClose)
    ? meta.chartPreviousClose
    : Number.isFinite(meta.previousClose) ? meta.previousClose : price;
  if (!Number.isFinite(price) || !Number.isFinite(previous) || previous === 0) {
    throw new Error(`${symbol}: no usable price`);
  }
  return { price: Number(price.toFixed(2)), change: Number((((price - previous) / previous) * 100).toFixed(2)) };
}

async function buildSnapshot() {
  const symbols = [...new Set([
    ...Object.values(QUOTE_MAP).map((item) => item.symbol),
    ...Object.values(OPTION_MAP).map((item) => item.symbol)
  ])];

  const settled = await Promise.allSettled(symbols.map((symbol) => getYahooQuote(symbol)));
  const bySymbol = {};
  settled.forEach((entry, index) => {
    if (entry.status === "fulfilled") bySymbol[symbols[index]] = entry.value;
  });

  const quotes = [];
  for (const [id, config] of Object.entries(QUOTE_MAP)) {
    const quote = bySymbol[config.symbol];
    if (!quote) {
      quotes.push({ id, price: config.base, change: 0, stale: true });
      continue;
    }
    quotes.push({ id, price: quote.price, change: quote.change, stale: false });
  }

  for (const [id, config] of Object.entries(OPTION_MAP)) {
    const spot = bySymbol[config.symbol]?.price ?? config.baseSpot;
    const move = (spot - config.baseSpot) / config.baseSpot;
    const price = Math.max(0.5, config.basePrice * (1 + move * config.delta * 5));
    quotes.push({
      id,
      price: Number(price.toFixed(2)),
      change: Number((((price - config.basePrice) / config.basePrice) * 100).toFixed(2)),
      stale: !bySymbol[config.symbol],
      modelled: true
    });
  }

  const indices = {};
  ["nifty", "bank", "vix", "tcs"].forEach((id) => {
    const quote = quotes.find((item) => item.id === id) || { price: QUOTE_MAP[id]?.base ?? 0, change: 0 };
    indices[id] = { price: quote.price, change: quote.change };
  });

  const news = await getNews();
  const available = settled.filter((entry) => entry.status === "fulfilled").length;

  return {
    source: available ? "Yahoo Finance (delayed)" : "Demo fallback",
    newsSource: news === FALLBACK_NEWS ? "Demo fallback" : "Google News RSS",
    serverTime: Date.now(),
    available,
    quotes,
    indices,
    news
  };
}

async function snapshot() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  const data = await buildSnapshot();
  cache = { at: Date.now(), data };
  return data;
}

function broadcast(data) {
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  clients.forEach((client) => {
    try { client.write(payload); } catch (error) { clients.delete(client); }
  });
}

async function refresh() {
  try {
    const data = await snapshot();
    broadcast(data);
  } catch (error) {
    console.error("refresh failed:", error.message);
  }
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);

    if (url.pathname === "/api/quotes") {
      sendJSON(response, 200, await snapshot());
      return;
    }

    if (url.pathname === "/api/stream") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      response.write(`retry: 5000\n\n`);
      clients.add(response);
      response.write(`data: ${JSON.stringify(await snapshot())}\n\n`);
      request.on("close", () => clients.delete(response));
      return;
    }

    if (url.pathname === "/" || url.pathname.endsWith(".html")) {
      const name = url.pathname === "/" ? "index.html" : path.basename(url.pathname);
      const file = path.join(__dirname, name);
      const html = await fs.readFile(file);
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
    sendJSON(response, 500, { error: "Server error" });
  }
});

server.listen(PORT, () => {
  console.log(`GAINZ live backend running at http://localhost:${PORT}`);
  refresh();
  setInterval(refresh, 15_000);
  setInterval(() => {
    clients.forEach((client) => {
      try { client.write(": heartbeat\n\n"); } catch (error) { clients.delete(client); }
    });
  }, 25_000);
});
