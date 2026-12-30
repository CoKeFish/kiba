import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { MyAgentsSection, RegisterAgentForm } from "@/components/AgentManager";
import { ErrorState } from "@/components/states/ErrorState";
import { serviceToName } from "@/lib/serviceNames";
import { Plus, X } from "lucide-react";
import "./publisher.css";

export default function PublisherAgents() {
  const { t } = useTranslation();
  const [showRegister, setShowRegister] = useState(false);
  const [query, setQuery] = useState("");
  const { data: myAgents, isPending, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["my-agents"],
    queryFn: () => api.myAgents(),
  });
  // Falló la carga y no hay lista guardada: se dice, en vez de mostrar «no tienes servicios».
  const loadFailed = isError && !myAgents;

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
    <div className="pub-page">
      <header className="pub-head">
        <div className="pub-head__copy">
          <h1 className="pub-title">{t("publisher.agents.title")}</h1>
          <p className="pub-subtitle">
            {t("publisher.agents.subtitle")}
          </p>
        </div>
        <div className="pub-actions">
          <Link to="/app/publisher/publish" className="pub-btn pub-btn--secondary pub-btn--sm" data-kb-event="publicador: publicar desde mis servicios">
            <Plus size={16} />
            {t("publisher.agents.publish_agent")}
          </Link>
          <button
            type="button"
            className="pub-btn pub-btn--primary pub-btn--sm"
            onClick={() => setShowRegister((v) => !v)}
            data-kb-event="publicador: abrir o cerrar registro"
          >
            {showRegister ? <X size={16} /> : <Plus size={16} />}
            {showRegister ? t("publisher.agents.cancel") : t("publisher.agents.register_agent")}
          </button>
        </div>
      </header>

      <input
        type="search"
        className="pub-search"
        placeholder={t("publisher.agents.search_placeholder")}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label={t("publisher.agents.search_aria")}
      />

      {showRegister && <RegisterAgentForm onSuccess={() => setShowRegister(false)} />}

      {loadFailed ? (
        <ErrorState error={error} onRetry={() => refetch()} retrying={isFetching} />
      ) : isPending ? (
        <p className="pub-loading">{t("publisher.agents.loading")}</p>
      ) : (
        <MyAgentsSection
          agents={filtered}
          collapsible={false}
          layout="grid"
          emptyMascot="/agents/morado.png"
        />
      )}
    </div>
  );
}
