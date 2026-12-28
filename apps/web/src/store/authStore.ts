import { create } from "zustand";
import { api, getAccessToken, getRefreshToken, setTokens } from "../api/client";
import type { AuthResponse, AuthStatus, User } from "../types";

interface AuthState {
  user: User | null;
  accessToken: string | null;
  isLoading: boolean;
  initialized: boolean;
  error: string | null;
  status: AuthStatus | null;
  loadStatus: () => Promise<AuthStatus | null>;
  refreshMe: () => Promise<User | null>;
  login: (email: string, password: string) => Promise<User>;
  register: (email: string, password: string, name: string) => Promise<User>;
  logout: () => Promise<void>;
  updateMe: (patch: Partial<Pick<User, "name" | "about_user" | "response_style" | "memory_enabled" | "preferences">>) => Promise<User>;
  clearError: () => void;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  accessToken: getAccessToken(),
  isLoading: false,
  initialized: false,
  error: null,
  status: null,

  clearError: () => set({ error: null }),

  loadStatus: async () => {
    try {
      const status = await api.get<AuthStatus>("/auth/status");
      set({ status });
      return status;
    } catch {
      return null;
    }
  },

  refreshMe: async () => {
    const token = getAccessToken();
    if (!token) {
      set({ user: null, accessToken: null, initialized: true, isLoading: false });
      return null;
    }
    set({ isLoading: true, accessToken: token });
    try {
      const user = await api.get<User>("/auth/me");
      set({ user, accessToken: getAccessToken(), initialized: true, isLoading: false, error: null });
      return user;
    } catch {
      setTokens(null, null);
      set({ user: null, accessToken: null, initialized: true, isLoading: false });
      return null;
    }
  },

  login: async (email, password) => {
    set({ isLoading: true, error: null });
    try {
      const res = await api.post<AuthResponse>("/auth/login", { email, password });
      setTokens(res.access_token, res.refresh_token);
      set({ user: res.user, accessToken: res.access_token, isLoading: false, initialized: true, error: null });
      return res.user;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to sign in";
      set({ isLoading: false, error: msg });
      throw err;
    }
  },

  register: async (email, password, name) => {
    set({ isLoading: true, error: null });
    try {
      const res = await api.post<AuthResponse>("/auth/register", { email, password, name });
      setTokens(res.access_token, res.refresh_token);
      set({ user: res.user, accessToken: res.access_token, isLoading: false, initialized: true, error: null });
      return res.user;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to create account";
      set({ isLoading: false, error: msg });
      throw err;
    }
  },

  logout: async () => {
    const refresh = getRefreshToken();
    try {
      await api.post("/auth/logout", { refresh_token: refresh ?? undefined });
    } catch {
      // Ignore logout network failures
    }
    setTokens(null, null);
    set({ user: null, accessToken: null, error: null, initialized: true });
    await get().loadStatus();
  },

  updateMe: async (patch) => {
    const user = await api.patch<User>("/auth/me", patch);
    set({ user });
    return user;
  }
}));

if (typeof window !== "undefined") {
  window.addEventListener("omnistudio:unauthorized", () => {
    useAuthStore.setState({ user: null, accessToken: null, initialized: true });
  });
}
