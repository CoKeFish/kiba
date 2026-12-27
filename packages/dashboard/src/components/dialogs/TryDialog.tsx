import { useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import Playground from "@/routes/Playground";
import { useDialog } from "./useDialog";
import "./dialogs.css";

/**
 * «Probar» un servicio: el Playground en una ventana sobre el catálogo. Se abre desde el botón
 * «Probar» de cada servicio (`?service=` lo deja elegido) y vuelve a donde estaba al cerrar.
 */
export function TryDialog() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { state } = useLocation();
  const from = (state as { from?: string } | null)?.from;
  const close = () => navigate(from ?? "/app/agents");
  const ref = useDialog(close);

  return (
    <div className="kb-dialog-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        ref={ref}
        className="kb-dialog kb-dialog--tutorial"
        role="dialog"
        aria-modal="true"
        aria-labelledby="kb-try-title"
        tabIndex={-1}
      >
        <div className="kb-dialog__head">
          <div>
            <h1 id="kb-try-title" className="kb-dialog__title">
              {t("try_dialog.title")}
            </h1>
            <p className="kb-dialog__subtitle">{t("try_dialog.desc")}</p>
          </div>
          <button type="button" className="kb-dialog__close" onClick={close} aria-label={t("try_dialog.close")}>
            <X size={16} />
          </button>
        </div>
        <Playground />
      </div>
    </div>
  );
}
