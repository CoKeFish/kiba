/**
 * Las marcas de confianza de un servicio: su puntaje, «Nuevo», «Muchas fallas» y el badge
 * «Publicador verificado», con un enlace a la nota pública que explica cómo se calcula el puntaje.
 * Se usan en el catálogo y en «mis servicios».
 */
import { useTranslation } from "react-i18next";
import { BadgeCheck, TriangleAlert } from "lucide-react";
import type { Reputation } from "@/lib/api";
import "./trust-chips.css";

/** La nota pública «Puntaje de confianza» de la documentación, en el idioma del panel. */
const DOCS = "https://docs.kiba.tools";
export function trustDocsUrl(language: string): string {
  const lang = language.slice(0, 2).toLowerCase();
  return `${DOCS}${lang === "en" || lang === "pt" ? `/${lang}` : ""}/conceptos/reputacion`;
}

export function TrustChips({ reputation }: { reputation?: Reputation }) {
  const { t, i18n } = useTranslation();
  if (!reputation) return null;
  const established = reputation.state === "established" && typeof reputation.score === "number";
  return (
    <div className="trust-chips">
      {reputation.lowQuality ? (
        <span className="trust-chip trust-chip--low" title={t("trust.low_hint")}>
          <TriangleAlert size={13} strokeWidth={2.2} aria-hidden />
          {t("trust.low")}
        </span>
      ) : established ? (
        <span className="trust-chip trust-chip--score" title={t("trust.score_hint")}>
          {t("trust.score", { percent: Math.round((reputation.score as number) * 100) })}
        </span>
      ) : (
        <span className="trust-chip trust-chip--new" title={t("trust.new_hint")}>
          {t("trust.new")}
        </span>
      )}
      {reputation.publisher?.verified && (
        <span className="trust-chip trust-chip--verified" title={t("trust.verified_hint")}>
          <BadgeCheck size={14} strokeWidth={2.2} aria-hidden />
          {t("trust.verified")}
        </span>
      )}
      <a className="trust-how" href={trustDocsUrl(i18n.language)} target="_blank" rel="noreferrer">
        {t("trust.how")}
      </a>
    </div>
  );
}
