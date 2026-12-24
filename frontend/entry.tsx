/** Client entry. Hydrates the server HTML. It does not rebuild the page from scratch. */

import { hydrateRoot } from "react-dom/client";
import { App } from "./app";

const root = document.getElementById("root");
if (root) {
  hydrateRoot(root, <App path={window.location.pathname} />, {
    onRecoverableError(error) {
      console.error(error);
    },
  });
}
