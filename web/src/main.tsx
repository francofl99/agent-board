import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { MobileDispatch } from "./MobileDispatch";
import { NoteCapture } from "./NoteCapture";
import { Rail } from "./Rail";
import "./theme.css";

if (!("__TAURI__" in window) && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* ignore SW registration errors in dev or non-HTTPS */
    });
  });
}

const params = new URLSearchParams(location.search);
const isShare = location.pathname === "/share" || params.has("share");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {isShare ? (
      <MobileDispatch />
    ) : params.has("note") ? (
      <NoteCapture />
    ) : params.has("rail") || "__TAURI__" in window ? (
      <Rail />
    ) : (
      <App />
    )}
  </StrictMode>
);
