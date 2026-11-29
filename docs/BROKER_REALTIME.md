# Broker real-time feed

The free built-in feed uses Yahoo Finance delayed quotes. To upgrade to true real-time data:

## 1. Pick a broker

- **Fyers** — TBT socket, useful for depth-level data
- **Zerodha** — Kite Connect WebSocket
- **Dhan** — market feed WebSocket
- **Angel One** — SmartAPI WebSocket

You must open an account and get API access approved by the broker.

## 2. Keep credentials on the server

Never place these in `index.html`:

```text
BROKER_API_KEY
BROKER_API_SECRET
BROKER_ACCESS_TOKEN
BROKER_CLIENT_ID
```

Set them as environment variables on the host.

## 3. Connect the socket in `gainz/server.js`

Recommended shape:

```js
brokerSocket.onTick((tick) => {
  // tick = { id, price, change }
  broadcast({
    source: "BROKER REALTIME",
    serverTime: Date.now(),
    quotes: [tick],
    indices: {},
    news: [],
    available: 1
  });
});
```

The frontend already listens to `/api/stream`, so no HTML changes are needed for each broker.

## 4. Keep Yahoo as fallback

If the broker socket disconnects, keep the Yahoo polling path active. The frontend badge will show `LIVE FEED` or `DEMO FEED` accordingly.

## 5. Real orders

Order placement is deliberately not implemented. It requires:

- authenticated user sessions
- server-side order validation
- broker order API calls
- order status tracking
- applicable regulatory checks

Paper trading remains the default.
