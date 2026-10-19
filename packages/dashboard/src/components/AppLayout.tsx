import { Link } from "react-router-dom";
import {
  BarChart3,
  Code2,
  Home,
  Inbox,
  Key,
  LayoutGrid,
  Play,
  Plug,
  Receipt,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Wallet,
  WalletCards,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "@kiba/shared/lib/api";
import { formatKibixLabel, formatUsd, usdToKibix } from "@kiba/shared/lib/format";
import { DEVELOPER_URL } from "@kiba/shared/lib/sites";
import { AppShell, type NavGroup } from "@kiba/shared/components/AppShell";
import { Switch } from "@kiba/shared/ui/kit";
import { useAdvanced } from "@/lib/advanced";

export function AppLayout() {
  const { t } = useTranslation();
  const { advanced, setAdvanced } = useAdvanced();
  const { data: balance } = useQuery({
    queryKey: ["balance"],
    queryFn: api.balance,
    refetchInterval: 15_000,
  });

  // Lo esencial: lo que cualquier persona con un asistente de IA necesita.
  const groups: NavGroup[] = [
    {
      items: [
        { to: "/app", label: t("nav.home"), icon: Home, end: true, tone: "purple" },
        { to: "/app/connect", label: t("nav.connect"), icon: Plug, tone: "blue" },
        { to: "/app/agents", label: t("nav.agents"), icon: LayoutGrid, tone: "pink" },
        { to: "/app/results", label: t("nav.results"), icon: Inbox, tone: "red" },
        { to: "/app/billing", label: t("nav.balance"), icon: Wallet, tone: "green" },
        { to: "/app/settings", label: t("nav.settings"), icon: SettingsIcon, tone: "yellow" },
      ],
    },
  ];
  // Herramientas técnicas: solo si el usuario activa "Opciones avanzadas".
  if (advanced) {
    groups.push({
      title: t("nav.advanced"),
      icon: SlidersHorizontal,
      items: [
        { to: "/app/playground", label: t("nav.playground"), icon: Play, tone: "blue" },
        { to: "/app/usage", label: t("nav.usage"), icon: BarChart3, tone: "yellow" },
        { to: "/app/transactions", label: t("nav.transactions"), icon: Receipt, tone: "green" },
        { to: "/app/credentials", label: t("nav.credentials"), icon: Key, tone: "red" },
        { to: "/app/wallet", label: t("nav.pay_wallet"), icon: WalletCards, tone: "purple" },
      ],
    });
  }
  groups.push({
    items: [{ to: DEVELOPER_URL, label: t("nav.for_developers"), icon: Code2, external: true }],
  });

  const footer = (
    <>
      <Link
        to="/app/billing"
        className="k-panel k-panel--sticker k-panel--tone k-tone-green"
        style={{ display: "block", padding: "12px 16px", textDecoration: "none", color: "inherit", boxShadow: "var(--sticker-shadow-sm)" }}
      >
        <span style={{ fontSize: 14, fontWeight: 600, color: "var(--color-fg-muted)" }}>{t("home.balance")}</span>
        <span style={{ display: "block", fontFamily: "var(--font-display)", fontWeight: 800, fontSize: 24, lineHeight: 1.15 }}>
          {balance ? formatKibixLabel(usdToKibix(balance.balance_usd)) : "—"}
        </span>
        {balance && <span style={{ fontSize: 14, color: "var(--color-fg-muted)" }}>≈ {formatUsd(balance.balance_usd)}</span>}
      </Link>
      <label className="k-toggle-row" style={{ padding: "2px 4px", cursor: "pointer" }}>
        <span style={{ fontSize: 15, fontWeight: 600, color: "var(--color-fg-muted)" }}>{t("nav.advanced_toggle")}</span>
        <Switch checked={advanced} onChange={setAdvanced} label={t("nav.advanced_toggle")} />
      </label>
    </>
  );

  return <AppShell homeTo="/app" groups={groups} footer={footer} />;
}
