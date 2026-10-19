import { useState, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import { BarChart3, Coins, Rocket } from "lucide-react";
import { api } from "@kiba/shared/lib/api";
import { useAuth } from "@kiba/shared/lib/auth";
import { APP_URL } from "@kiba/shared/lib/sites";
import { LanguageSwitcher } from "@kiba/shared/components/LanguageSwitcher";
import { Notice } from "@kiba/shared/ui/kit";

const MASCOT = "/agents/estrella.png";

/**
 * Alta como publicador: misma cuenta de Kiba, se activa con un clic. Hasta
 * activarla, la web de desarrollador muestra solo esta pantalla.
 */
export function PublisherGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { user, refresh } = useAuth();
  const [name, setName] = useState("");

  const activate = useMutation({
    mutationFn: () => api.activatePublisher(name.trim() || undefined),
    onSuccess: async () => {
      await refresh();
    },
  });

  if (user?.is_publisher) return <>{children}</>;

  const benefits = [
    { icon: Rocket, titleKey: "publisher_gate.benefits.list_agents_title", descKey: "publisher_gate.benefits.list_agents_desc" },
    { icon: Coins, titleKey: "publisher_gate.benefits.earn_title", descKey: "publisher_gate.benefits.earn_desc" },
    { icon: BarChart3, titleKey: "publisher_gate.benefits.track_title", descKey: "publisher_gate.benefits.track_desc" },
  ];

  return (
    <main className="dev-gate k-tone-purple">
      <div className="k-panel k-panel--sticker dev-gate__card">
        <img src={MASCOT} alt="" aria-hidden className="dev-gate__mascot" />
        <div className="dev-gate__lang">
          <LanguageSwitcher />
        </div>
        <h1 className="dev-gate__title">
          <Trans i18nKey="dev2.gate.title_rich" components={{ mark: <span className="k-mark" /> }} />
        </h1>
        <p className="dev-gate__desc">{t("publisher_gate.desc")}</p>

        <ul className="dev-gate__benefits">
          {benefits.map((f, i) => (
            <li key={f.titleKey} className={["k-tone-blue", "k-tone-green", "k-tone-yellow"][i]}>
              <span className="dev-fact__icon">
                <f.icon size={20} strokeWidth={2.25} />
              </span>
              <div>
                <p className="dev-gate__benefit-title">{t(f.titleKey)}</p>
                <p className="dev-gate__benefit-text">{t(f.descKey, { pct: 95 })}</p>
              </div>
            </li>
          ))}
        </ul>

        <div className="k-field">
          <label htmlFor="pub-name" className="k-label">
            {t("publisher_gate.name_label")}
          </label>
          <input
            id="pub-name"
            className="k-input"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("publisher_gate.name_placeholder")}
            maxLength={80}
          />
          <p className="k-hint">{t("publisher_gate.name_hint")}</p>
        </div>

        {activate.isError && (
          <div style={{ marginTop: 14 }}>
            <Notice tone="err">{(activate.error as Error).message}</Notice>
          </div>
        )}

        <div className="dev-gate__foot">
          <a href={`${APP_URL}/app`} className="k-btn k-btn--ghost">
            {t("dev.gate.back")}
          </a>
          <button
            type="button"
            className="k-btn k-btn--primary k-btn--lg"
            onClick={() => activate.mutate()}
            disabled={activate.isPending}
          >
            {activate.isPending ? t("publisher_gate.activating") : t("publisher_gate.activate")}
          </button>
        </div>
      </div>
    </main>
  );
}
