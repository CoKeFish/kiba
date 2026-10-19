import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Coins, ShieldCheck, Zap } from "lucide-react";
import { api } from "@kiba/shared/lib/api";
import { Page, PageHeader, Panel } from "@kiba/shared/ui/kit";
import { MyAgentsSection } from "@/components/AgentManager";

export default function PublisherPricing() {
  const { t } = useTranslation();
  const { data: myAgents, isLoading } = useQuery({
    queryKey: ["my-agents"],
    queryFn: () => api.myAgents(),
  });

  const { data: overview } = useQuery({
    queryKey: ["publisher-overview"],
    queryFn: api.publisherOverview,
  });

  const feePct = overview?.fee.pct ?? 5;
  const netPct = 100 - feePct;

  const facts = [
    { icon: Zap, title: t("publisher.pricing.benefit_pay_title"), text: t("publisher.pricing.benefit_pay_text") },
    {
      icon: Coins,
      title: t("publisher.pricing.benefit_keep_title", { netPct }),
      text: t("publisher.pricing.benefit_keep_text", { feePct }),
    },
    { icon: ShieldCheck, title: t("publisher.pricing.benefit_run_title"), text: t("publisher.pricing.benefit_run_text") },
  ];

  return (
    <Page tone="yellow">
      <PageHeader title={t("publisher.pricing.title")} description={t("publisher.pricing.subtitle")} mascot="/agents/triangulo.png" />

      <Panel title={t("publisher.pricing.how_title")} description={t("publisher.pricing.how_desc")}>
        <div className="dev-facts">
          {facts.map((f) => (
            <div key={f.title} className="dev-fact">
              <span className="dev-fact__icon">
                <f.icon size={22} strokeWidth={2.25} />
              </span>
              <p className="dev-fact__title">{f.title}</p>
              <p className="dev-fact__text">{f.text}</p>
            </div>
          ))}
        </div>
      </Panel>

      {isLoading ? (
        <p className="k-hint">{t("publisher.pricing.loading")}</p>
      ) : (
        <MyAgentsSection agents={myAgents ?? []} collapsible={false} layout="list" emptyMascot="/agents/triangulo.png" />
      )}
    </Page>
  );
}
