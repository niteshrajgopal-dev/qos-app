// Standalone private Development service. Do not mount in the QOS API or workers.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { ApprovalFailure, readApprovalSettings } from "../src/lib/platform/route-approval-broker";
import { productionApprovalBroker } from "../src/lib/platform/route-approval-transport";

const maxBody = 8192;
function reply(res: ServerResponse, code: number, payload: unknown) {
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(JSON.stringify(payload));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json" ||
      Number(req.headers["content-length"] ?? 0) > maxBody) throw new ApprovalFailure(400);
  const chunks: Buffer[] = [];
  let size = 0;
  // The server request timeout and body cap bound untrusted input.
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBody) throw new ApprovalFailure(400);
    chunks.push(buf);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw new ApprovalFailure(400); }
}

function start() {
  const settings = readApprovalSettings(process.env);
  const broker = productionApprovalBroker(settings);
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error();
  // A small in-flight cap protects the private identity and database from overload.
  let pending = 0;
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") return reply(res, 200, { status: "ok" });
    if (req.method !== "POST" || req.url !== "/v1/route-approvals") return reply(res, 404, { error: "Unknown action." });
    if (req.headersDistinct.authorization?.length !== 1) return reply(res, 401, { error: "Authentication required." });
    if (pending >= 8) return reply(res, 503, { error: "Approval service unavailable." });
    pending++;
    try {
      const result = await broker(req.headers.authorization, await readBody(req));
      return reply(res, 200, result);
    } catch (error) {
      const failure = error instanceof ApprovalFailure ? error : new ApprovalFailure(503);
      // No bearer tokens, body, email, database error or provider error in logs or responses.
      return reply(res, failure.status, { error: failure.message });
    } finally {
      pending--;
    }
  });
  server.maxHeadersCount = 32;
  server.on("error", () => {
    process.stderr.write("Route approval service could not start.\n");
    process.exitCode = 1;
  });
  server.listen(port, "0.0.0.0");
  const stop = () => server.close();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

try { start(); } catch {
  process.stderr.write("Route approval service is disabled or misconfigured.\n");
  process.exitCode = 1;
}
