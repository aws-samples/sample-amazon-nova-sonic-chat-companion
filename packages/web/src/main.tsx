import React from "react";
import ReactDOM from "react-dom/client";
import App from "@/App.tsx";
import "./index.css";
import { registerSW } from "virtual:pwa-register";
import { loadBackendConfig } from "@/lib/backendConfig";
import { beginLogin, completeLoginIfCallback, getAccessToken } from "@/lib/cognitoAuth";

const intervalMS = 60 * 60 * 1000;

// Register service worker
const updateSW = registerSW({
  onNeedRefresh() {
    // Show a prompt to the user asking if they want to update
    if (confirm("New content available. Reload?")) {
      updateSW(true);
    }
  },
  onRegistered(r) {
    r &&
      setInterval(() => {
        r.update();
      }, intervalMS);
  },
  onOfflineReady() {
    console.log("App ready to work offline");
  },
});

// Behind AgentCore, sign in with Cognito before the app starts
// (the load balancer did this for the classic deployment).
async function ensureSignedIn(): Promise<void> {
  const cfg = await loadBackendConfig();
  if (cfg.mode !== "agentcore") return;
  await completeLoginIfCallback(cfg.cognito).catch((err) =>
    console.error("Sign-in callback failed:", err)
  );
  if (!(await getAccessToken(cfg.cognito))) await beginLogin(cfg.cognito);
}

ensureSignedIn().then(() => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
});
