/**
 * Estado de carga: un indicador y un texto, para no mostrar datos de ejemplo ni guiones mientras
 * llega la respuesta. `compact` es para dentro de una tarjeta o una fila.
 */
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import "./states.css";

interface LoadingStateProps {
  /** Texto propio, ya traducido. Por defecto: «Cargando…». */
  label?: string;
  compact?: boolean;
  className?: string;
}

export function LoadingState({ label, compact, className }: LoadingStateProps) {
  const { t } = useTranslation();
  return (
    <div
      className={`kb-loading${compact ? " kb-loading--compact" : ""}${className ? ` ${className}` : ""}`}
      role="status"
    >
      <Loader2 size={compact ? 16 : 20} className="kb-loading__spin" aria-hidden="true" />
      <span>{label ?? t("common.loading")}</span>
    </div>
  );
}
