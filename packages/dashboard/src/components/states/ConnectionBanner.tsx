/**
 * Aviso de conexión, visible en todo el panel (también sobre las ventanas y en el acceso):
 *  - sin internet: lo que se ve puede no estar al día;
 *  - Kiba no responde: se puede reintentar;
 *  - conexión restablecida: se avisa unos segundos y se vuelve a pedir lo que está en pantalla.
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { CloudOff, Wifi, WifiOff } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { useConnection } from "@/lib/connection";
import "./states.css";

export function ConnectionBanner() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { user, checkFailed, refresh } = useAuth();
  const connection = useConnection();
  const [restored, setRestored] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const previous = useRef(connection);

  useEffect(() => {
    const was = previous.current;
    previous.current = connection;
    if (connection !== "online") {
      setRestored(false);
      return;
    }
    if (was === "online") return;
    // Volvió la conexión: se pide de nuevo lo que está en pantalla y se avisa un momento.
    void qc.invalidateQueries();
    setRestored(true);
    const timer = setTimeout(() => setRestored(false), 4000);
    return () => clearTimeout(timer);
  }, [connection, qc]);

  const retry = async () => {
    setRetrying(true);
    try {
      await Promise.all([refresh(), qc.refetchQueries({ type: "active" })]);
    } finally {
      setRetrying(false);
    }
  };

  // Si el panel ni siquiera pudo abrirse, la pantalla completa ya lo explica.
  const covered = !user && checkFailed;
  const down = connection !== "online" && !covered;

  return (
    <div className="kb-conn" role="status" aria-live="polite">
      {down && (
        <div className="kb-conn__toast kb-conn__toast--warn">
          <span className="kb-conn__icon" aria-hidden="true">
            {connection === "offline" ? <WifiOff size={18} /> : <CloudOff size={18} />}
          </span>
          <span className="kb-conn__text">
            <strong>{t(`states.${connection}.title`)}</strong>
            <span>{t(`states.${connection}.body`)}</span>
          </span>
          {connection === "unreachable" && (
            <button type="button" className="kb-conn__btn" onClick={retry} disabled={retrying}>
              {retrying ? t("states.retrying") : t("states.retry")}
            </button>
          )}
        </div>
      )}
      {!down && restored && !covered && (
        <div className="kb-conn__toast kb-conn__toast--ok">
          <span className="kb-conn__icon" aria-hidden="true">
            <Wifi size={18} />
          </span>
          <span className="kb-conn__text">
            <strong>{t("states.restored")}</strong>
          </span>
        </div>
      )}
    </div>
  );
}
