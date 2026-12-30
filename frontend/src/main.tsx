import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "animate.css/animate.min.css";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode><App /></React.StrictMode>
);

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, {
      scope: import.meta.env.BASE_URL,
      updateViaCache: "none"
    }).then((registration) => {
      const checkForUpdate = () => {
        if (document.visibilityState === "visible") void registration.update().catch(() => undefined);
      };
      document.addEventListener("visibilitychange", checkForUpdate);
      checkForUpdate();
    }).catch(() => undefined);
  });
}
