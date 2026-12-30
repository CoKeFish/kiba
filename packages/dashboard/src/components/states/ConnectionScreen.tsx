/**
 * El panel no se pudo abrir porque no se logró comprobar la sesión (sin red, o Kiba no respondió).
 * Antes esto mandaba a iniciar sesión, como si la sesión se hubiera cerrado.
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CloudOff, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth";
import { useConnection } from "@/lib/connection";
import { StateScreen } from "./StateScreen";

export function ConnectionScreen() {
  const { t } = useTranslation();
  const { refresh } = useAuth();
  const connection = useConnection();
  const [retrying, setRetrying] = useState(false);
  const offline = connection === "offline";

  const retry = async () => {
    setRetrying(true);
    try {
      await refresh();
    } finally {
      setRetrying(false);
    }
  };

  // Al volver la red se intenta de nuevo sin que la persona tenga que pulsar nada.
  useEffect(() => {
    if (connection === "online") void refresh();
  }, [connection, refresh]);

  return (
    <StateScreen
      fullPage
      role="status"
      icon={offline ? <WifiOff size={26} /> : <CloudOff size={26} />}
      title={t("states.open_failed.title")}
      actions={
        <Button size="lg" onClick={retry} disabled={retrying || offline}>
          {retrying ? t("states.retrying") : t("states.retry")}
        </Button>
      }
    >
      {t(offline ? "states.open_failed.offline" : "states.open_failed.unreachable")}
    </StateScreen>
  );
}
