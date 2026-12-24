import { readFile, stat } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { extname, join, resolve } from "node:path";

const distDir = resolve(process.argv[2] ?? "");
const listenPort = Number(process.env.LOCAL_MVP_FRONTEND_PORT ?? 3008);
const apiPort = Number(process.env.LOCAL_MVP_API_PORT ?? 5080);

if (!distDir || !Number.isInteger(listenPort) || !Number.isInteger(apiPort)) {
  console.error("Invalid proxy configuration");
  process.exit(1);
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${listenPort}`);

  if (url.pathname.startsWith("/api/")) {
    const proxy = httpRequest(
      {
        hostname: "127.0.0.1",
        port: apiPort,
        path: url.pathname + url.search,
        method: req.method,
        headers: { ...req.headers, host: `127.0.0.1:${apiPort}` },
      },
      (upstream) => {
        res.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.pipe(res);
      },
    );
    proxy.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
      }
      res.end(JSON.stringify({ success: false, message: "Local MVP API unavailable" }));
    });
    req.pipe(proxy);
    return;
  }

  try {
    const safeRel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const candidate = resolve(join(distDir, safeRel));
    if (!candidate.startsWith(distDir)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const info = await stat(candidate).catch(() => null);
    const filePath = info?.isFile() ? candidate : join(distDir, "index.html");
    const body = await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": mimeTypes[extname(filePath)] ?? "application/octet-stream",
      "Cache-Control": extname(filePath) === ".html" ? "no-store" : "public, max-age=300",
    });
    res.end(body);
  } catch {
    res.writeHead(404).end("Not found");
  }
});

server.listen(listenPort, "127.0.0.1", () => {
  console.log(
    `Local MVP UI listening on http://127.0.0.1:${listenPort} -> /api proxied to http://127.0.0.1:${apiPort}`,
  );
});
