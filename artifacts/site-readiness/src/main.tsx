// Sentry first: ESM evaluates imports in order, so this runs before App and
// its whole module graph — load-time throws are captured too. DSN-gated
// no-op in local dev. (ClickUp 86bba0335)
import "./instrument";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

createRoot(document.getElementById("root")!).render(<App />);
