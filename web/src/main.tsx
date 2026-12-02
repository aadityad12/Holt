import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "./styles/app.css";
import { registerServiceWorker } from "./sw-register.js";
import { initTheme } from "./theme.js";

initTheme();

function Root() {
  const [applyUpdate, setApplyUpdate] = useState<(() => void) | null>(null);

  useEffect(() => {
    void registerServiceWorker((apply) => {
      setApplyUpdate(() => apply);
    });
  }, []);

  return <App updateAvailable={applyUpdate !== null} onApplyUpdate={() => applyUpdate?.()} />;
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
