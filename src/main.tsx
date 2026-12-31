import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import App from "./App";
import "./style.css";
import "./checkbox.css";
import "./motion.css";
import "./theme.css";
import "./librechat-theme.css";
import "./librechat-shell.css";
import "./librechat-chat.css";
import { APP_VERSION } from "./version";
import { initializeAppearance } from "./appearance";
import { desktopLinks } from "./webLinks";
if ("__TAURI_INTERNALS__" in window) desktopLinks(document);
initializeAppearance();
document.documentElement.dataset.hubVersion = APP_VERSION;
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
