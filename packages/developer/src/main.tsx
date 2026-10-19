import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
// Estilos del kit primero: las hojas de cada página (importadas desde App) van después
// y pueden sobrescribirlos.
import "@kiba/shared/styles/globals.css";
import App from "./App";
import { AuthProvider } from "@kiba/shared/lib/auth";
import "@kiba/shared/i18n";
import "./styles/developer.css";

// Acento morado del sistema de diseño (ver styles/globals.css).
document.documentElement.dataset.site = "developer";

const umamiWebsiteId = import.meta.env.VITE_UMAMI_WEBSITE_ID;
if (umamiWebsiteId) {
  const script = document.createElement("script");
  script.defer = true;
  script.src = "https://metrics.kiba.tools/kb.js";
  script.dataset.websiteId = umamiWebsiteId;
  document.head.appendChild(script);
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <App />
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </React.StrictMode>,
);
