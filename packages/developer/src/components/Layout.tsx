import { BarChart3, BookOpen, Coins, Home, Layers, Rocket, Tag, UserRound } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AppShell, type NavGroup } from "@kiba/shared/components/AppShell";
import { APP_URL, DOCS_URL } from "@kiba/shared/lib/sites";
import { DemoFab } from "@/components/DemoFab";

export function Layout() {
  const { t } = useTranslation();
  const groups: NavGroup[] = [
    {
      items: [
        { to: "/", label: t("dev.nav.home"), icon: Home, end: true, tone: "purple" },
        { to: "/services", label: t("dev.nav.services"), icon: Layers, tone: "pink" },
        { to: "/publish", label: t("dev.nav.publish"), icon: Rocket, tone: "blue" },
        { to: "/pricing", label: t("dev.nav.pricing"), icon: Tag, tone: "yellow" },
      ],
    },
    {
      title: t("dev.nav.money"),
      items: [
        { to: "/analytics", label: t("dev.nav.analytics"), icon: BarChart3, tone: "green" },
        { to: "/payouts", label: t("dev.nav.payouts"), icon: Coins, tone: "red" },
      ],
    },
    {
      items: [
        { to: DOCS_URL, label: t("dev.nav.docs"), icon: BookOpen, external: true },
        { to: `${APP_URL}/app`, label: t("dev.nav.back_to_app"), icon: UserRound, external: true },
      ],
    },
  ];
  return (
    <>
      <AppShell homeTo="/" siteLabel={t("dev.site_label")} groups={groups} />
      <DemoFab />
    </>
  );
}
