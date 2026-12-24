// Staging process only. Never load the broker, even on a configuration mistake.
const { createServer } = require("node:http");
if (process.env.QOS_ENVIRONMENT !== "dev" || process.env.QOS_ROUTE_APPROVAL_ENABLED) {
  console.error("Invalid Development standby configuration");
  process.exit(1);
}
const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
  const health = req.method === "GET" && req.url === "/healthz";
  res.writeHead(health ? 200 : 503, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "connection": "close",
  });
  res.end(JSON.stringify({ status: "disabled" }));
});
server.listen(8080, "0.0.0.0");
process.once("SIGTERM", () => server.close());
