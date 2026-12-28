export const API_BASE = "/api/v1";

const ACCESS_TOKEN_KEY = "omnistudio_access_token";
const REFRESH_TOKEN_KEY = "omnistudio_refresh_token";

export class ApiError extends Error {
  status: number;
  detail: unknown;

  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

export function getAccessToken(): string | null {
  try {
    return localStorage.getItem(ACCESS_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function getRefreshToken(): string | null {
  try {
    return localStorage.getItem(REFRESH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setTokens(access: string | null, refresh: string | null): void {
  try {
    if (access) {
      localStorage.setItem(ACCESS_TOKEN_KEY, access);
    } else {
      localStorage.removeItem(ACCESS_TOKEN_KEY);
    }
    if (refresh) {
      localStorage.setItem(REFRESH_TOKEN_KEY, refresh);
    } else {
      localStorage.removeItem(REFRESH_TOKEN_KEY);
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

function normalizePath(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (path.startsWith(API_BASE)) return path;
  return `${API_BASE}${path.startsWith("/") ? "" : "/"}${path}`;
}

let refreshPromise: Promise<string | null> | null = null;

async function tryRefreshAccessToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise;
  const refresh = getRefreshToken();
  if (!refresh) return null;

  refreshPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: refresh })
      });
      if (!res.ok) {
        setTokens(null, null);
        return null;
      }
      const data = (await res.json()) as { access_token: string; refresh_token?: string };
      if (!data.access_token) {
        setTokens(null, null);
        return null;
      }
      setTokens(data.access_token, data.refresh_token ?? refresh);
      return data.access_token;
    } catch {
      return null;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

async function parseError(res: Response): Promise<ApiError> {
  let detail: unknown = undefined;
  let message = `${res.status} ${res.statusText}`;
  const text = await res.text().catch(() => "");
  if (text) {
    try {
      const json = JSON.parse(text) as { detail?: unknown; message?: string; error?: string };
      detail = json;
      if (typeof json.detail === "string") {
        message = json.detail;
      } else if (Array.isArray(json.detail) && json.detail[0]?.msg) {
        message = String(json.detail[0].msg);
      } else if (typeof json.message === "string") {
        message = json.message;
      } else if (typeof json.error === "string") {
        message = json.error;
      } else {
        message = text.slice(0, 300);
      }
    } catch {
      message = text.slice(0, 300);
    }
  }
  return new ApiError(message, res.status, detail);
}

async function request<T>(
  method: string,
  path: string,
  options?: { body?: unknown; isFormData?: boolean; headers?: Record<string, string>; retryOn401?: boolean }
): Promise<T> {
  const url = normalizePath(path);
  const retryOn401 = options?.retryOn401 !== false;
  const isAuthEndpoint =
    path.includes("/auth/login") ||
    path.includes("/auth/register") ||
    path.includes("/auth/refresh") ||
    path.includes("/shares/public/");

  const doFetch = async (token: string | null) => {
    const headers: Record<string, string> = { ...(options?.headers ?? {}) };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    let body: BodyInit | undefined;
    if (options?.isFormData && options.body instanceof FormData) {
      body = options.body;
    } else if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    return fetch(url, { method, headers, body });
  };

  let res = await doFetch(getAccessToken());
  if (res.status === 401 && retryOn401 && !isAuthEndpoint) {
    const newToken = await tryRefreshAccessToken();
    if (newToken) {
      res = await doFetch(newToken);
    } else {
      window.dispatchEvent(new CustomEvent("omnistudio:unauthorized"));
    }
  }

  if (!res.ok) {
    throw await parseError(res);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return (await res.json()) as T;
  }
  return (await res.text()) as unknown as T;
}

export const api = {
  get<T>(path: string): Promise<T> {
    return request<T>("GET", path);
  },
  post<T>(path: string, body?: unknown): Promise<T> {
    return request<T>("POST", path, { body });
  },
  put<T>(path: string, body?: unknown): Promise<T> {
    return request<T>("PUT", path, { body });
  },
  patch<T>(path: string, body?: unknown): Promise<T> {
    return request<T>("PATCH", path, { body });
  },
  delete<T>(path: string, body?: unknown): Promise<T> {
    return request<T>("DELETE", path, { body });
  },
  upload<T>(path: string, formData: FormData): Promise<T> {
    return request<T>("POST", path, { body: formData, isFormData: true });
  },
  rawUrl(path: string): string {
    return normalizePath(path);
  }
};

export async function fetchAuthBlob(path: string, opts?: RequestInit): Promise<Response> {
  const url = normalizePath(path);
  const doFetch = (token: string | null) => {
    const headers = new Headers(opts?.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    return fetch(url, { ...opts, headers });
  };
  let res = await doFetch(getAccessToken());
  if (res.status === 401) {
    const newToken = await tryRefreshAccessToken();
    if (newToken) res = await doFetch(newToken);
  }
  if (!res.ok) throw await parseError(res);
  return res;
}

export async function downloadAuthFile(path: string, fallbackFilename: string): Promise<void> {
  const res = await fetchAuthBlob(path);
  const disposition = res.headers.get("content-disposition") ?? "";
  const match = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
  const filename = match ? decodeURIComponent(match[1]) : fallbackFilename;
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function streamSSE(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    onEvent: (event: string, data: any) => void;
  }
): Promise<void> {
  const url = normalizePath(path);
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");

  const doFetch = (token: string | null) => {
    const headers: Record<string, string> = {
      Accept: "text/event-stream"
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    return fetch(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal
    });
  };

  let res = await doFetch(getAccessToken());
  if (res.status === 401) {
    const newToken = await tryRefreshAccessToken();
    if (newToken) {
      res = await doFetch(newToken);
    } else {
      window.dispatchEvent(new CustomEvent("omnistudio:unauthorized"));
    }
  }

  if (!res.ok) {
    throw await parseError(res);
  }
  if (!res.body) {
    throw new ApiError("Streaming response body is empty", 500);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const dispatchBlock = (block: string) => {
    const lines = block.split(/\r?\n/);
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n");
    if (rawData === "[DONE]") {
      opts.onEvent("done", { done: true });
      return;
    }
    let parsed: any = rawData;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      parsed = { raw: rawData };
    }
    opts.onEvent(eventName, parsed);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim()) dispatchBlock(part);
      }
    }
    if (buffer.trim()) {
      dispatchBlock(buffer);
    }
  } finally {
    reader.releaseLock();
  }
}

export function openDuplexVoiceWS(): WebSocket {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const token = getAccessToken();
  const qs = token ? `?token=${encodeURIComponent(token)}` : "";
  return new WebSocket(`${protocol}//${window.location.host}${API_BASE}/voice/duplex${qs}`);
}
