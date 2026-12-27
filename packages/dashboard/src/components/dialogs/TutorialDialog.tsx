import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Check, Info, X } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { markTutorialSeen } from "@/lib/tutorial";
import { Button } from "@/components/ui/button";
import { ConnectPanel } from "@/components/ConnectPanel";
import Playground from "@/routes/Playground";
import { useDialog } from "./useDialog";
import "./dialogs.css";

const STEPS = ["welcome", "connect", "try", "done"] as const;

/**
 * Tutorial guiado. Sustituye al Playground como página: el paso «try» lo incluye tal cual.
 * No es una sección del menú: se abre solo la primera vez (ver AppLayout) y se puede volver a
 * ver desde «Empezar» (botón de ayuda «?»).
 */
export function TutorialDialog() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [step, setStep] = useState(0);
  const finish = (to = "/app") => navigate(to);
  const ref = useDialog(() => finish());
  const id = STEPS[step];
  const last = step === STEPS.length - 1;

  // Abrirlo ya cuenta como visto: cerrar, saltar o terminar no lo vuelven a abrir solo.
  useEffect(() => {
    if (user) markTutorialSeen(user.id);
  }, [user]);

  return (
    <div className="kb-dialog-scrim" onMouseDown={(e) => e.target === e.currentTarget && finish()}>
      <div
        ref={ref}
        className="kb-dialog kb-dialog--tutorial"
        role="dialog"
        aria-modal="true"
        aria-labelledby="kb-tutorial-title"
        tabIndex={-1}
      >
        <div className="kb-dialog__head">
          <span className="kb-tutorial__eyebrow">
            {t("tutorial.progress", { current: step + 1, total: STEPS.length })}
          </span>
          <button type="button" className="kb-dialog__close" onClick={() => finish()} aria-label={t("tutorial.close")}>
            <X size={16} />
          </button>
        </div>

        <div
          className="kb-tutorial__progress"
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={STEPS.length}
          aria-valuenow={step + 1}
        >
          {STEPS.map((s, i) => (
            <span key={s} className={i <= step ? "is-done" : undefined} />
          ))}
        </div>

        <div className="kb-tutorial__text">
          <h1 id="kb-tutorial-title" className="kb-dialog__title">
            {t(`tutorial.steps.${id}.title`)}
          </h1>
          <p>{t(`tutorial.steps.${id}.text`)}</p>
        </div>

        {id === "welcome" && (
          <ul className="kb-tutorial__points">
            {(["one", "two", "three"] as const).map((k) => (
              <li key={k}>
                <Check size={18} />
                {t(`tutorial.steps.welcome.points.${k}`)}
              </li>
            ))}
          </ul>
        )}
        {id === "connect" && <ConnectPanel compact />}
        {id === "try" && <Playground />}
        {id === "done" && (
          <ul className="kb-tutorial__points">
            <li>
              <Check size={18} />
              <Link to="/app/results">{t("tutorial.steps.done.results")}</Link>
            </li>
            <li>
              <Check size={18} />
              <Link to="/app/agents">{t("tutorial.steps.done.services")}</Link>
            </li>
          </ul>
        )}

        <div className="kb-tutorial__actions">
          {!last && (
            <button type="button" className="kb-tutorial__skip" onClick={() => finish()} data-kb-event="tutorial: saltar">
              {t("tutorial.skip")}
            </button>
          )}
          {last && <span style={{ marginRight: "auto" }} />}
          {step > 0 && (
            <Button variant="outline" size="md" onClick={() => setStep(step - 1)}>
              {t("tutorial.back")}
            </Button>
          )}
          <Button
            size="md"
            onClick={() => (last ? finish() : setStep(step + 1))}
            data-kb-event={last ? "tutorial: terminar" : "tutorial: siguiente"}
          >
            {last ? t("tutorial.finish") : t("tutorial.next")}
          </Button>
        </div>

        <p className="kb-tutorial__hint">
          <Info size={16} />
          {t("tutorial.reopen_hint")}
        </p>
      </div>
    </div>
  );
}
