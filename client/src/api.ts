export interface ApiUser {
  id: number;
  tenantId: number | null;
  email: string;
  role: string;
  mfaEnabled: boolean;
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      ...init,
    });
  } catch {
    throw new ApiError(0, 'network_error');
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'request_failed');
  return data;
}

export const api = {
  ownerLogin: (email: string, password: string) =>
    request<{ user?: ApiUser; mfaRequired?: boolean }>('/api/auth/owner/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  office4Login: (email: string, password: string) =>
    request<{ user?: ApiUser; mfaRequired?: boolean }>('/api/auth/office4/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  office4Mfa: (code: string) =>
    request<{ user: ApiUser }>('/api/auth/office4/mfa', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  me: () => request<{ user: ApiUser; mfaVerified: boolean }>('/api/auth/me'),
  forgotPassword: (email: string) =>
    request<{ ok: boolean }>('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),
  resetPassword: (token: string, password: string) =>
    request<{ ok: boolean }>('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, password }),
    }),
  ownerOverview: () => request<Record<string, unknown>>('/api/owner/overview'),
  office4Overview: () => request<Record<string, unknown>>('/api/office4/overview'),
};
