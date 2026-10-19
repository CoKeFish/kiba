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
        { to: "/", label: t("dev.nav.home"), icon: Home, end: true },
        { to: "/services", label: t("dev.nav.services"), icon: Layers },
        { to: "/publish", label: t("dev.nav.publish"), icon: Rocket },
        { to: "/pricing", label: t("dev.nav.pricing"), icon: Tag },
      ],
    },
    {
      title: t("dev.nav.money"),
      items: [
        { to: "/analytics", label: t("dev.nav.analytics"), icon: BarChart3 },
        { to: "/payouts", label: t("dev.nav.payouts"), icon: Coins },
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
