/** App shell. The server and the client render this same tree for one path. */

import { SideNav } from "./nav";
import { findPage } from "./registry";

export function App({ path }: { path: string }) {
  const page = findPage(path);
  if (path === "/chat" && page) return page.render();
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <SideNav path={path} />
      </aside>
      <div className="workspace">
        {page ? page.render() : <p className="status">Page not found.</p>}
      </div>
    </div>
  );
}
