import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { api, ApiError, setUnauthorizedHandler, type User } from "@/lib/api";

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  /** La sesión dejó de valer mientras la persona usaba el panel: el acceso se lo explica. */
  sessionExpired: boolean;
  /**
   * No se pudo comprobar la sesión (sin red, o Kiba no respondió). No es lo mismo que «sin
   * sesión»: no se manda a iniciar sesión, se ofrece reintentar.
   */
  checkFailed: boolean;
  login: (email: string, password: string) => Promise<void>;
  signup: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  // La sesión conocida, a mano para el aviso de 401 (que llega fuera del ciclo de React).
  const userRef = useRef<User | null>(null);

  const apply = useCallback((next: User | null) => {
    userRef.current = next;
    setUser(next);
  }, []);

  const refresh = useCallback(async () => {
    try {
      apply(await api.me());
      setCheckFailed(false);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        // El gateway respondió que no hay sesión.
        apply(null);
        setCheckFailed(false);
      } else {
        // Sin red o error del servidor: no se sabe si hay sesión. Se conserva lo que se sabía.
        setCheckFailed(true);
      }
    }
  }, [apply]);

  useEffect(() => {
    refresh().finally(() => setLoading(false));
  }, [refresh]);

  // Un 401 en cualquier petición, con una sesión abierta, significa que la sesión se cerró
  // (venció, o se cerró en otra pestaña). Sin esto las pantallas se quedaban vacías.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (!userRef.current) return;
      setSessionExpired(true);
      apply(null);
    });
    return () => setUnauthorizedHandler(null);
  }, [apply]);

  // Entrar y registrarse devuelven solo lo básico de la cuenta. Lo demás (si es administradora, los
  // saldos) lo da /v1/me, lo mismo que se pide al cargar la página: sin pedirlo aquí, a quien
  // administra no le salía «Reclamos» en el menú hasta recargar. Si esa petición falla, se entra
  // igual con lo básico.
  const enter = useCallback(
    async (basic: User) => {
      try {
        apply(await api.me());
      } catch {
        apply(basic);
      }
      setSessionExpired(false);
      setCheckFailed(false);
    },
    [apply],
  );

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
    apply(null);
    // Salir a propósito no es una sesión vencida.
    setSessionExpired(false);
  }, [apply]);

  const value = useMemo(
    () => ({ user, loading, sessionExpired, checkFailed, login, signup, logout, refresh }),
    [user, loading, sessionExpired, checkFailed, login, signup, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be inside AuthProvider");
  return ctx;
}
