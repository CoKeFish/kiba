import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@kiba/shared/lib/api";
import { useAuth } from "@kiba/shared/lib/auth";
import { Page, PageHeader, Split } from "@kiba/shared/ui/kit";
import { RechargeWalletKit } from "@/components/RechargeWalletKit";
import "./wallet.css";

// La wallet de pagos trae el SDK de Privy (pesado): se carga solo al abrir esta página.
const PayWallet = lazy(() => import("@/components/paywallet/PayWallet"));

/**
 * Wallet de pagos (opción avanzada): pagar en Kiba desde una wallet Stellar propia con
 * USDC, en lugar de (o además de) los créditos del saldo.
 */
export default function Wallet() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { user } = useAuth();
  const { data: wallet } = useQuery({ queryKey: ["wallet"], queryFn: api.wallet });
  const { data: spend } = useQuery({ queryKey: ["spend"], queryFn: api.spend });

  return (
    <Page tone="purple">
      <PageHeader
        title={t("money.wallet.title")}
        description={t("money.wallet.subtitle")}
        mascot="/agents/morado-sentado.png"
      />

      <Split
        main={
          <>
            {!spend && <p className="k-hint">{t("common.loading")}</p>}
            <Suspense fallback={null}>{user && <PayWallet email={user.email} />}</Suspense>
          </>
        }
        rail={
          wallet && (
        <RechargeWalletKit
          // Con wallet de pagos, recargar es llevar USDC ahí; sin ella, a la wallet anterior.
          walletAddress={spend?.address ?? wallet.pubkey}
          onFunded={() => {
            qc.invalidateQueries({ queryKey: ["balance"] });
            qc.invalidateQueries({ queryKey: ["wallet"] });
            qc.invalidateQueries({ queryKey: ["spend"] });
          }}
        />
          )
        }
      />
    </Page>
  );
}
