import "@holt/shared";
// Register the unsaved-edit Back handler before BrowserRouter, even on lazy Applier routes.
import "./applier/unsaved.js";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { App } from "./App.js";
import { DemoLabel, IS_DEMO } from "./components/DemoLabel.js";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/shell.css";
import "./styles/chat.css";
// After those above, some of whose rules it changes.
import "./scout/scout.css";
import "./scout/compact.css";
import { registerServiceWorker } from "./sw-register.js";
import { initTheme } from "./theme.js";

z.config({ jitless: true });
initTheme();

function Root() {
  const [applyUpdate, setApplyUpdate] = useState<(() => void) | null>(null);

  useEffect(() => {
    let active = true;
    let cleanup: (() => void) | undefined;
    void registerServiceWorker((apply) => {
      if (active) {
        setApplyUpdate(() => apply);
      }
    }).then((dispose) => {
      if (!active) {
        dispose();
      } else {
        cleanup = dispose;
      }
    });
    return () => {
      active = false;
      cleanup?.();
    };
  }, []);

  return (
    <App
      updateAvailable={applyUpdate !== null}
      onApplyUpdate={() => applyUpdate?.()}
      banner={IS_DEMO ? <DemoLabel /> : null}
    />
  );
}

const container = document.getElementById("root");
if (!container) {
  throw new Error("Root element not found");
}

createRoot(container).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
