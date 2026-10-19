import { useTranslation } from "react-i18next";
import { Page, PageHeader, Split } from "@kiba/shared/ui/kit";
import { AskExamples, ConnectPanel, ConnectedAssistants, ManualSetup } from "@/components/ConnectPanel";

export default function Connect() {
  const { t } = useTranslation();
  return (
    <Page tone="blue">
      <PageHeader title={t("connect_page.title")} description={t("connect_page.subtitle")} mascot="/agents/estrella.png" />
      <Split
        main={<ConnectPanel />}
        rail={
          <>
            <ConnectedAssistants />
            <AskExamples />
            <ManualSetup />
          </>
        }
      />
    </Page>
  );
}
