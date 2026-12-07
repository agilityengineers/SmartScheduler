import { createRoot } from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./components/ErrorBoundary";
import "./index.css";
import { installAuthFetch } from "./lib/auth";

// Same-origin /api calls carry the Clerk session token from here on.
installAuthFetch();

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
