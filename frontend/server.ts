/** Frontend server. Bun renders the registered React page, then the browser hydrates it. */

import { Frontend } from "./frontend";
import { renderPage } from "./render";

const middlewareUrl = process.env.DESK_MIDDLEWARE_URL ?? "http://127.0.0.1:8788";
const port = Number(process.env.DESK_FRONTEND_PORT ?? "8789");
const host = process.env.DESK_FRONTEND_HOST ?? "127.0.0.1";
const frontend = new Frontend(middlewareUrl);
const root = import.meta.dir;

type Asset = {
  type: string;
  raw: Uint8Array;
  gz: Uint8Array;
  etag: string;
  mtime: number;
  size: number;
};

const cache = new Map<string, Asset>();

async function loadAsset(name: string, type: string): Promise<Asset> {
  const file = Bun.file(`${root}/${name}`);
  const stat = await file.stat();
  const cached = cache.get(name);
  if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }
  const raw = new Uint8Array(await file.arrayBuffer());
  const asset = {
    type,
    raw,
    gz: Bun.gzipSync(raw),
    etag: `W/"${Bun.hash(raw).toString(16)}-${raw.byteLength.toString()}"`,
    mtime: stat.mtimeMs,
    size: stat.size,
  };
  cache.set(name, asset);
  return asset;
}

async function serveAsset(req: Request, name: string, type: string): Promise<Response> {
  const asset = await loadAsset(name, type);
  const headers: Record<string, string> = {
    "content-type": asset.type,
    "cache-control": "no-cache",
    etag: asset.etag,
    vary: "Accept-Encoding",
  };
  if (req.headers.get("if-none-match") === asset.etag) {
    return new Response(null, { status: 304, headers });
  }
  const wantsGzip = req.headers.get("accept-encoding")?.includes("gzip") ?? false;
  if (wantsGzip) {
    headers["content-encoding"] = "gzip";
    return new Response(asset.gz, { status: 200, headers });
  }
  return new Response(asset.raw, { status: 200, headers });
}

const server = Bun.serve({
  hostname: host,
  port,
  maxRequestBodySize: 160 * 1024 * 1024,
  routes: {
    "/app.js": (req) => serveAsset(req, "app.js", "text/javascript; charset=utf-8"),
    "/hero.css": (req) => serveAsset(req, "hero.css", "text/css; charset=utf-8"),
    "/chat.css": (req) => serveAsset(req, "chat.build.css", "text/css; charset=utf-8"),
    "/favicon.ico": new Response(null, { status: 204 }),
    "/.well-known/agent-card.json": {
      GET: async () => {
        try {
          const card = await frontend.agentCard();
          return Response.json(card, {
            headers: {
              "cache-control": "no-cache",
            },
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : "agent card failed";
          return Response.json({ error: message }, { status: 502 });
        }
      },
    },
    "/a2a": {
      POST: async (req) => {
        try {
          const body = await req.text();
          const version = req.headers.get("a2a-version") ?? "1.0";
          if (body.includes("SendStreamingMessage")) {
            const streamed = await frontend.streamA2a(body, version);
            return new Response(streamed.body, {
              status: streamed.status,
              headers: { "content-type": "application/x-ndjson" },
            });
          }
          const result = await frontend.sendA2a(body, version);
          return Response.json(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : "A2A call failed";
          return Response.json({ error: message }, { status: 502 });
        }
      },
    },
    "/tasks": {
      GET: async () => {
        try {
          const tasks = await frontend.listTasks();
          return Response.json(tasks, { headers: { "cache-control": "no-cache" } });
        } catch (error) {
          const message = error instanceof Error ? error.message : "middleware call failed";
          return Response.json({ error: message }, { status: 502 });
        }
      },
    },
    "/tasks/:id": {
      POST: async (req) => {
        const taskId = req.params.id;
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(taskId)) {
          return Response.json({ error: "invalid task id" }, { status: 400 });
        }
        try {
          const body = await req.text();
          if (body.includes("\"stream\":true") || body.includes("\"stream\": true")) {
            const streamed = await frontend.streamTask(taskId, body);
            return new Response(streamed.body, {
              status: streamed.status,
              headers: { "content-type": "application/x-ndjson" },
            });
          }
          const result = await frontend.runTask(taskId, body);
          return Response.json(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : "middleware call failed";
          return Response.json({ error: message }, { status: 502 });
        }
      },
    },
  },
  fetch(req) {
    const url = new URL(req.url);
    if (req.method !== "GET") {
      return new Response("not found\n", { status: 404 });
    }
    const rendered = renderPage(url.pathname);
    return new Response(rendered.html, {
      status: rendered.status,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
});

console.log(`frontend listening on ${server.url}`);
