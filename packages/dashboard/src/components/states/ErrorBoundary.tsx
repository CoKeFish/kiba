/**
 * Red de seguridad: si una pantalla lanza una excepción al pintarse, se muestra una explicación
 * con salida en vez de dejar la ventana en blanco.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import i18n from "@/i18n";
import { StateScreen } from "./StateScreen";

interface State {
  failed: boolean;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("El panel falló al pintar una pantalla:", error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <StateScreen
        fullPage
        role="alert"
        icon={<AlertTriangle size={26} />}
        title={i18n.t("errors.crash_title")}
        actions={
          <>
            <button type="button" className="kb-conn__btn kb-state__btn--primary" onClick={() => window.location.reload()}>
              {i18n.t("errors.crash_reload")}
            </button>
            <a className="kb-conn__btn kb-state__btn--link" href="/app">
              {i18n.t("states.no_access.back")}
            </a>
          </>
        }
      >
        {i18n.t("errors.crash_body")}
      </StateScreen>
    );
  }
}
