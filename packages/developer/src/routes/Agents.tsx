import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { api } from "@kiba/shared/lib/api";
import { Page, PageHeader } from "@kiba/shared/ui/kit";
import { MyAgentsSection, RegisterAgentForm, serviceToName } from "@/components/AgentManager";

export default function PublisherAgents() {
  const { t } = useTranslation();
  const [showRegister, setShowRegister] = useState(false);
  const [query, setQuery] = useState("");
  const { data: myAgents, isLoading } = useQuery({
    queryKey: ["my-agents"],
    queryFn: () => api.myAgents(),
  });

  const filtered = useMemo(() => {
    const list = myAgents ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (a) =>
        a.service.toLowerCase().includes(q) ||
        serviceToName(a.service).toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q),
    );
  }, [myAgents, query]);

  return (
    <Page tone="pink">
      <PageHeader
        title={t("publisher.agents.title")}
        description={t("dev.services.desc")}
        actions={
          <button
            type="button"
            className={`k-btn ${showRegister ? "k-btn--secondary" : "k-btn--primary"}`}
            onClick={() => setShowRegister((v) => !v)}
            aria-expanded={showRegister}
          >
            {showRegister ? <X size={16} /> : <Plus size={16} />}
            {showRegister ? t("publisher.agents.cancel") : t("publisher.agents.register_agent")}
          </button>
        }
      />

      {showRegister && <RegisterAgentForm onSuccess={() => setShowRegister(false)} />}

      {(myAgents?.length ?? 0) > 3 && (
        <input
          type="search"
          className="k-input dev-search"
          placeholder={t("publisher.agents.search_placeholder")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label={t("publisher.agents.search_aria")}
        />
      )}

      {isLoading ? (
        <p className="k-hint">{t("publisher.agents.loading")}</p>
      ) : (
        <MyAgentsSection agents={filtered} collapsible={false} layout="list" emptyMascot="/agents/morado.png" showTitle={false} />
      )}
    </Page>
  );
}
