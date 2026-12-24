import { renderToString } from "react-dom/server";
import { App } from "./app";
import { findPage } from "./registry";

export function renderPage(path: string): { status: number; html: string } {
  const page = findPage(path);
  const title = page?.title ?? "Not found";
  const body = renderToString(<App path={path} />);
  const stylesheet = path === "/chat" ? "/chat.css" : "/hero.css";
  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <link rel="stylesheet" href="${stylesheet}" />
  </head>
  <body>
    <div id="root">${body}</div>
    <script src="/app.js?v=20261224-no-uuid" defer></script>
  </body>
</html>`;
  return { status: page ? 200 : 404, html };
}
