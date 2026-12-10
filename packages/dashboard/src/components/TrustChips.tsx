/**
 * Las marcas de confianza de un servicio: su puntaje, «Nuevo», «Muchas fallas» y el badge
 * «Publicador verificado». Se usan en el catálogo y en «mis servicios».
 */
import { useTranslation } from "react-i18next";
import { BadgeCheck, TriangleAlert } from "lucide-react";
import type { Reputation } from "@/lib/api";
import "./trust-chips.css";

export function TrustChips({ reputation }: { reputation?: Reputation }) {
  const { t } = useTranslation();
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
    </div>
  );
}
