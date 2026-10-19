import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Page, PageHeader, Panel, Split } from "@kiba/shared/ui/kit";
import { RegisterAgentForm } from "@/components/AgentManager";

// Lo que pide el formulario, en orden (es una secuencia real → pasos numerados).
const STEPS = [
  { id: "identity", labelKey: "publisher.publish.step_identity_label", hintKey: "publisher.publish.step_identity_hint" },
  { id: "desc", labelKey: "publisher.publish.step_desc_label", hintKey: "publisher.publish.step_desc_hint" },
  { id: "endpoint", labelKey: "publisher.publish.step_endpoint_label", hintKey: "publisher.publish.step_endpoint_hint" },
  { id: "pricing", labelKey: "publisher.publish.step_pricing_label", hintKey: "publisher.publish.step_pricing_hint" },
  { id: "review", labelKey: "publisher.publish.step_review_label", hintKey: "publisher.publish.step_review_hint" },
];

const TIPS = [
  "publisher.publish.tip_1",
  "publisher.publish.tip_2",
  "publisher.publish.tip_3",
  "publisher.publish.tip_4",
];

export default function PublisherPublish() {
  const { t } = useTranslation();
  return (
    <Page tone="blue">
      <PageHeader
        title={t("publisher.publish.title")}
        description={t("publisher.publish.subtitle")}
        actions={
          <Link to="/services" className="k-btn k-btn--secondary">
            {t("publisher.publish.my_agents")}
          </Link>
        }
      />

      <Split
        main={<RegisterAgentForm />}
        rail={
          <>
          <Panel title={t("dev.publish.steps_title")} description={t("dev.publish.steps_desc")} sticker tinted>
            <ol className="k-steps">
              {STEPS.map((s) => (
                <li key={s.id}>
                  <div>
                    <p className="dev-step__title">{t(s.labelKey)}</p>
                    <p className="k-hint">{t(s.hintKey)}</p>
                  </div>
                </li>
              ))}
            </ol>
          </Panel>
          <Panel title={t("dev.publish.tips_title")}>
            <ul className="dev-tips">
              {TIPS.map((tipKey) => (
                <li key={tipKey}>{t(tipKey)}</li>
              ))}
            </ul>
          </Panel>
          </>
        }
      />
    </Page>
  );
}
