# GAINZ Market Terminal

Standalone project — separate from COPE.

## What is here

- `gainz/` — multi-page GAINZ trading terminal
  - `index.html` — landing page
  - `longterm.html`, `intraday.html`, `fno.html`
  - `playbook.html`, `screeners.html`, `news.html`, `paper.html`
  - `server.js` — Node backend with live Yahoo Finance quotes, Google News RSS and SSE updates
- `radar/` — Pre-Results Radar
  - `index.html`
  - `server.js`
  - `data.json` — shared JSON database

## Run locally

```bash
cd gainz
node server.js
```

Open `http://localhost:4173`.

Radar:

```bash
cd radar
node server.js
```

Open `http://localhost:4174`.

## Real-time broker feed

The included free feed is **delayed** Yahoo Finance data. For true real-time Indian market data, use your own broker account and WebSocket:

- Fyers — TBT / market data socket
- Zerodha — Kite Connect WebSocket
- Dhan — market feed WebSocket
- Angel One — SmartAPI WebSocket

Do not put broker API keys or access tokens in any HTML file. Keep them as environment variables on the backend and push ticks into the existing SSE stream.

See `docs/BROKER_REALTIME.md`.

## Radar data rules

The radar never invents rows. A name appears only when:

- the results date is verified by an exchange filing or two independent calendars;
- research has exactly three bullets;
- scoring and exclusion rules pass;
- A/B names are backed by filings or estimates.

Add verified source records through `POST /api/ingest` with `X-Radar-Token`.

## Environment variables

```text
PORT=4173
RADAR_WEBHOOK_URL=https://discord.com/api/webhooks/...
RADAR_INGEST_TOKEN=long_random_string
```
