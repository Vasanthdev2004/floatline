// A stand-in for the Floatline API in its two not-ready states, for looking at the site's waiting
// screens. Every /api/* route answers 503 with the body the real server sends in that state
// (backend/README.md, "Errors"); /catalog answers 503 merchant_not_configured.
// Usage: node scripts/stub-api.mjs <port> <not_deployed|index_unavailable>
import http from "node:http";

const MESSAGES = {
  not_deployed: "The Floatline contracts are not deployed yet.",
  index_unavailable: "The event index is not available yet.",
};

const port = Number(process.argv[2]);
const state = process.argv[3];
if (!Number.isInteger(port) || port < 1 || port > 65535 || !Object.hasOwn(MESSAGES, state || "")) {
  console.error("Usage: node scripts/stub-api.mjs <port> <not_deployed|index_unavailable>");
  process.exit(1);
}

const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "*" };

function send(res, status, body) {
  res.writeHead(status, { ...cors, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

http
  .createServer((req, res) => {
    const p = new URL(req.url || "/", "http://x").pathname;
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors).end();
    } else if (p === "/api" || p.startsWith("/api/")) {
      send(res, 503, { ok: false, error: state, message: MESSAGES[state] });
    } else if (p === "/catalog") {
      send(res, 503, { ok: false, error: "merchant_not_configured", message: "The merchant address is not configured yet." });
    } else {
      send(res, 404, { ok: false, error: "not_found", message: "This stand-in only answers /api/* and /catalog." });
    }
  })
  .listen(port, "127.0.0.1", () => console.log(`stub API (${state}) on http://127.0.0.1:${port}`));
