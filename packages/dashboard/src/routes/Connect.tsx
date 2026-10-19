import { useTranslation } from "react-i18next";
import { Page, PageHeader } from "@kiba/shared/ui/kit";
import { ConnectPanel } from "@/components/ConnectPanel";

export default function Connect() {
  const { t } = useTranslation();
  return (
    <Page narrow>
      <PageHeader title={t("connect_page.title")} description={t("connect_page.subtitle")} />
      <ConnectPanel />
    </Page>
  );
}
