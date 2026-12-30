/**
 * Estado de error de una consulta: dice qué pasó, en el idioma del panel, y ofrece reintentar.
 * Sustituye al «vacío» falso que se veía cuando una lista no cargaba.
 *
 *   const { data, isLoading, isError, error, refetch, isFetching } = useQuery(...);
 *   if (isError) return <ErrorState error={error} onRetry={() => refetch()} retrying={isFetching} />;
 *
 * `compact` es para dentro de una tarjeta o una fila; sin él ocupa el hueco de la lista.
 */
import { useTranslation } from "react-i18next";
import { AlertCircle, Lock, WifiOff } from "lucide-react";
import { describeError, isForbidden, isNetworkProblem } from "@/lib/errors";
import "./states.css";

interface ErrorStateProps {
  error: unknown;
  /** Vuelve a pedir los datos. Sin él no se muestra el botón (por ejemplo, si no hay permiso). */
  onRetry?: () => void;
  /** El reintento está en curso. */
  retrying?: boolean;
  /** Título propio, ya traducido. Por defecto: «No pudimos cargar esta información». */
  title?: string;
  /** Texto general propio, ya traducido, para cuando el error no tiene una causa conocida. */
  fallback?: string;
  compact?: boolean;
  className?: string;
  /** Nombre del evento de métricas del botón de reintentar (data-kb-event). */
  retryEvent?: string;
}

export function ErrorState({
  error,
  onRetry,
  retrying,
  title,
  fallback,
  compact,
  className,
  retryEvent,
}: ErrorStateProps) {
  const { t } = useTranslation();
  const forbidden = isForbidden(error);
  const Icon = forbidden ? Lock : isNetworkProblem(error) ? WifiOff : AlertCircle;
  const heading = title ?? (forbidden ? t("errors.forbidden_title") : t("errors.load_title"));

  return (
    <div className={`kb-error${compact ? " kb-error--compact" : ""}${className ? ` ${className}` : ""}`} role="alert">
      <span className="kb-error__icon" aria-hidden="true">
        <Icon size={compact ? 16 : 20} />
      </span>
      <div className="kb-error__text">
        <strong className="kb-error__title">{heading}</strong>
        <span className="kb-error__body">{describeError(error, t, fallback)}</span>
      </div>
      {onRetry && !forbidden && (
        <button
          type="button"
          className="kb-conn__btn kb-error__btn"
          onClick={onRetry}
          disabled={retrying}
          data-kb-event={retryEvent}
        >
          {retrying ? t("states.retrying") : t("states.retry")}
        </button>
      )}
    </div>
  );
}
