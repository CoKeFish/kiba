import { useTranslation } from "react-i18next";
import { ExternalLink } from "lucide-react";
import type { ResultView, ResultViewProps } from "../types";

const isScalar = (v: unknown) => ["string", "number", "boolean"].includes(typeof v);

/**
 * Campos legibles de una respuesta-objeto: los valores simples tal cual y, en listas
 * de objetos, una fila por elemento con sus valores simples unidos. Ignora las claves
 * internas (prefijo "_", p.ej. `_payment`).
 */
function readableFields(data: unknown): [string, string][] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (k.startsWith("_")) continue;
    if (isScalar(v)) out.push([k, String(v)]);
    else if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (isScalar(item)) out.push([`${k} ${i + 1}`, String(item)]);
        else if (item && typeof item === "object") {
          const vals = Object.values(item as Record<string, unknown>).filter(isScalar).map(String);
          if (vals.length) out.push([v.length > 1 ? `${k} ${i + 1}` : k, vals.join(" · ")]);
        }
      });
    }
  }
  return out.slice(0, 16);
}

/** Vista de respaldo: texto plano, campos legibles o enlaces a los archivos de la respuesta. */
function Generic({ data, urls }: ResultViewProps) {
  const { t } = useTranslation();
  if (typeof data === "string") {
    return <p className="text-sm whitespace-pre-wrap">{data}</p>;
  }
  if (urls.length === 0) {
    // Respuesta con forma de objeto: sus campos simples como lista legible.
    const fields = readableFields(data);
    if (fields.length === 0) {
      return <p className="k-hint">{t("results.no_preview")}</p>;
    }
    return (
      <dl className="result-fields">
        {fields.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{String(v)}</dd>
          </div>
        ))}
      </dl>
    );
  }
  return (
    <div className="space-y-3">
      <ul className="flex flex-wrap gap-2">
        {urls.map((u) => (
          <li key={u.url}>
            <a href={u.url} target="_blank" rel="noopener noreferrer" className="k-btn k-btn--secondary k-btn--sm">
              <ExternalLink size={14} /> {u.key || t("results_page.open_file")}
            </a>
          </li>
        ))}
      </ul>
      <p className="k-hint">{t("results.links_expire")}</p>
    </div>
  );
}

export const genericView: ResultView = {
  id: "generic",
  match: () => true,
  Component: Generic,
};
