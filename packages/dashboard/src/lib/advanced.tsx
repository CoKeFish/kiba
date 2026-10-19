import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

// "Opciones avanzadas": la web de usuario muestra por defecto solo lo esencial
// (conectar el asistente, saldo, resultados). Quien lo active ve además las
// herramientas técnicas: playground, uso, transacciones on-chain, API keys y la
// wallet de pagos. Es una preferencia de este navegador, no de la cuenta.
const STORAGE_KEY = "kiba.dashboard.advanced";

interface AdvancedContextValue {
  advanced: boolean;
  setAdvanced: (v: boolean) => void;
}

const AdvancedContext = createContext<AdvancedContextValue | null>(null);

function readStored(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function AdvancedProvider({ children }: { children: ReactNode }) {
  const [advanced, setState] = useState(readStored);
  const setAdvanced = useCallback((v: boolean) => {
    setState(v);
    try {
      localStorage.setItem(STORAGE_KEY, v ? "1" : "0");
    } catch {
      /* sin almacenamiento: vale solo para esta sesión */
    }
  }, []);
  const value = useMemo(() => ({ advanced, setAdvanced }), [advanced, setAdvanced]);
  return <AdvancedContext.Provider value={value}>{children}</AdvancedContext.Provider>;
}

export function useAdvanced() {
  const ctx = useContext(AdvancedContext);
  if (!ctx) throw new Error("useAdvanced must be inside AdvancedProvider");
  return ctx;
}
