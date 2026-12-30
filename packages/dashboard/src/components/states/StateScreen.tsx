/**
 * Pantalla de estado: un icono, un título, una explicación y qué puede hacer la persona.
 * Es la pieza común para «sin permiso» y «no se pudo abrir el panel»; los demás estados
 * (vacío, error con reintento) pueden apoyarse en ella.
 */
import type { ReactNode } from "react";
import "./states.css";

interface StateScreenProps {
  icon: ReactNode;
  title: string;
  /** La explicación, en una o dos frases. */
  children?: ReactNode;
  /** Botones o enlaces: siempre al menos una salida. */
  actions?: ReactNode;
  /** Ocupa toda la ventana, con el logo arriba: para cuando el panel todavía no se pudo abrir. */
  fullPage?: boolean;
  /** "status" para algo que puede cambiar solo (la conexión); sin rol para una página fija. */
  role?: "status" | "alert";
}

export function StateScreen({ icon, title, children, actions, fullPage, role }: StateScreenProps) {
  return (
    <div className={`kb-state${fullPage ? " kb-state--page" : ""}`}>
      {fullPage && <img src="/logo.png" alt="Kiba" className="kb-state__logo" />}
      <section className="kb-state__card" role={role}>
        <div className="kb-state__icon" aria-hidden="true">
          {icon}
        </div>
        <h1 className="kb-state__title">{title}</h1>
        {children && <p className="kb-state__body">{children}</p>}
        {actions && <div className="kb-state__actions">{actions}</div>}
      </section>
    </div>
  );
}
