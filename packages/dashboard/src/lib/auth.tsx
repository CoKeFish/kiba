import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { api, type User } from "@/lib/api";

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  signup: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const u = await api.me();
      setUser(u);
    } catch {
      setUser(null);
    }
  }, []);

  useEffect(() => {
    refresh().finally(() => setLoading(false));
  }, [refresh]);

  // Entrar y registrarse devuelven solo lo básico de la cuenta. Lo demás (si es administradora, los
  // saldos) lo da /v1/me, lo mismo que se pide al cargar la página: sin pedirlo aquí, a quien
  // administra no le salía «Reclamos» en el menú hasta recargar. Si esa petición falla, se entra
  // igual con lo básico.
  const enter = useCallback(async (basic: User) => {
    try {
      setUser(await api.me());
    } catch {
      setUser(basic);
    }
  }, []);

  const login = useCallback(
    async (email: string, password: string) => {
      const { user } = await api.login(email, password);
      await enter(user);
    },
    [enter],
  );
  const signup = useCallback(
    async (email: string, password: string) => {
      const { user } = await api.signup(email, password);
      await enter(user);
    },
    [enter],
  );
  const logout = useCallback(async () => {
    await api.logout().catch(() => {});
    setUser(null);
  }, []);

  const value = useMemo(
    () => ({ user, loading, login, signup, logout, refresh }),
    [user, loading, login, signup, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be inside AuthProvider");
  return ctx;
}
