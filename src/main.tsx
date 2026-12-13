import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import App from "./App";
import { AgentWindow } from "./AgentWindow";
import "./style.css";
import "./motion.css";
import "./theme.css";
import "./librechat-theme.css";
import "./librechat-shell.css";
import "./librechat-chat.css";
import { initializeAppearance } from "./appearance";
initializeAppearance();
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {new URLSearchParams(window.location.search).get("window") === "agent" ? <AgentWindow /> : <App />}
  </React.StrictMode>,
);
