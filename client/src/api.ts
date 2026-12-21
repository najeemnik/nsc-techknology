export interface AboutInfo {
  app: { name: string; version: string; mission: string };
  copyright: string;
  developer: {
    name: string;
    nameFa: string;
    roles: string[];
    descriptionFa: string;
    logoUrl: string;
    linkedinUrl: string;
  };
  readOnly: boolean;
}

export interface AppNotification {
  id: number;
  category: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  body: string;
  read: boolean;
  createdAt: string;
}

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
  details: Record<string, unknown>;
  constructor(status: number, code: string, details: Record<string, unknown> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// --- session token store (cookieless fallback) -----------------------------
const TOKEN_KEY = 'nsc_session_token';
let memToken: string | null = null;

function saveSessionToken(t: string): void {
  memToken = t;
  try {
    sessionStorage.setItem(TOKEN_KEY, t);
  } catch {
    /* storage unavailable — in-memory token still covers this page load */
  }
}

function clearSessionToken(): void {
  memToken = null;
  try {
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

function sessionToken(): string | null {
  if (memToken) return memToken;
  try {
    memToken = sessionStorage.getItem(TOKEN_KEY);
  } catch {
    memToken = null;
  }
  return memToken;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Session token fallback for cookieless contexts (embedded previews):
  // saved from login responses when the server includes one, kept in
  // memory + sessionStorage, and sent as Authorization on every call.
  const baseHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
  const tok = sessionToken();
  if (tok) baseHeaders['Authorization'] = `Bearer ${tok}`;
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: 'include',
      ...init,
      headers: { ...baseHeaders, ...(init?.headers as Record<string, string> | undefined) },
    });
  } catch {
    throw new ApiError(0, 'network_error');
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (data && typeof data === 'object' && 'sessionToken' in data) {
    const t = (data as Record<string, unknown>).sessionToken;
    if (typeof t === 'string' && t) saveSessionToken(t);
  }
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'request_failed', data as Record<string, unknown>);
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
  logout: () => {
    clearSessionToken();
    return request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
  },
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
  ownerDesign: () => request<{ design: DesignConfig; general: Record<string, unknown> }>('/api/owner/design'),
  ownerModules: () => request<{ modules: EffectiveModule[] }>('/api/owner/modules'),
  publicSettings: () => request<{ design: DesignConfig }>('/api/settings/public'),

  // ---- Phase 7: dashboard, reports, invoices ----
  dashboard: () => request<DashboardData>('/api/dashboard'),
  dashboardSeries: (params: string) =>
    request<SeriesResponse>(`/api/dashboard/series?${params}`),
  reportNames: () => request<{ reports: string[] }>('/api/reports/names'),
  runReport: (params: string) => request<ReportResult>(`/api/reports?${params}`),
  invoiceDocuments: (params = '') =>
    request<{ documents: InvoiceDocument[] }>(`/api/invoices/documents?${params}`),
  invoiceGenerate: (body: Record<string, unknown>) =>
    request<{ document: InvoiceDocument; created: boolean; autoPrint: boolean }>(
      '/api/invoices/generate',
      { method: 'POST', body: JSON.stringify(body) },
    ),
  about: () => request<AboutInfo>('/api/about'),
  aboutLinkedIn: (linkedinUrl: string) =>
    request<{ linkedinUrl: string }>('/api/about/linkedin', {
      method: 'PUT',
      body: JSON.stringify({ linkedinUrl }),
    }),
  notifications: (unreadOnly = false) =>
    request<{ notifications: AppNotification[]; unread: number }>(
      `/api/notifications${unreadOnly ? '?unread=1' : ''}`,
    ),
  notificationsReadAll: () =>
    request<{ ok: boolean; count: number }>('/api/notifications/read-all', { method: 'POST' }),
  invoiceTemplates: () =>
    request<{ templates: InvoiceTemplate[]; activeConfig: Record<string, unknown> }>(
      '/api/invoices/templates',
    ),
  invoiceSaveTemplate: (body: Record<string, unknown>) =>
    request<{ template: InvoiceTemplate }>('/api/invoices/templates', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  invoicePreviewUrl: '/api/invoices/preview',
  listProducts: (q = '') =>
    request<{ products: { id: number; code: string; name: string; retailPrice?: string; wholesalePrice?: string }[] }>(
      `/api/inventory/products?limit=200${q ? `&q=${encodeURIComponent(q)}` : ''}`,
    ),
  listSuppliers: () =>
    request<{ suppliers: { id: number; name: string }[] }>('/api/suppliers?limit=200'),
  listCustomers: () =>
    request<{ customers: { id: number; name: string }[] }>('/api/customers?limit=200'),
  listExpenseCategories: () =>
    request<{ categories: { id: number; name: string; code: string }[] }>(
      '/api/accounting/expense-categories',
    ),
  listSales: (params = 'limit=50') => request<{ sales: { id: number; saleNo: number; date: string; customerName?: string; total: string }[] }>(`/api/sales?${params}`),
  returnableLines: (saleId: number) =>
    request<{ lines: { saleLineId: number; productId: number | null; unitPrice: string; returnable: number; productName: string | null }[] }>(
      `/api/returns/sales/${saleId}/lines`,
    ),
  listShops: () => request<{ shops: { id: number; name: string }[] }>('/api/trading/shops'),
  listWarehouses: () =>
    request<{ warehouses: { id: number; name: string }[] }>('/api/inventory/warehouses'),
  listProductCategories: () =>
    request<{ categories: { id: number; name: string }[] }>('/api/inventory/categories'),
  createSale: (body: Record<string, unknown>) =>
    request<{ saleId: number; saleNo: number; total: string }>('/api/sales', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createPurchase: (body: Record<string, unknown>) =>
    request<{ purchaseId: number; purchaseNo: number; total: string }>('/api/purchases', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createExpense: (body: Record<string, unknown>) =>
    request<{ id: number }>('/api/accounting/expenses', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createReturn: (body: Record<string, unknown>) =>
    request<{ returnId: number; returnNo: number; total: string }>('/api/returns/sales', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createTrade: (body: Record<string, unknown>) =>
    request<{ tradeId: number; tradeNo: number }>('/api/trading', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // ---- Office 4 ----
  office4Dashboard: () => request<Office4Dashboard>('/api/office4/dashboard'),
  listBusinesses: (q = '') => request<{ businesses: Business[] }>(`/api/office4/businesses?q=${encodeURIComponent(q)}`),
  createBusiness: (body: Record<string, unknown>) =>
    request<{ business: Business; owner: ApiUser; oneTimePassword?: string }>('/api/office4/businesses', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getBusiness: (id: number) =>
    request<{ business: Business; users: AdminUser[] }>(`/api/office4/businesses/${id}`),
  updateBusiness: (id: number, body: Record<string, unknown>) =>
    request<{ business: Business }>(`/api/office4/businesses/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  createBusinessUser: (businessId: number, body: Record<string, unknown>) =>
    request<{ user: AdminUser; oneTimePassword?: string }>(`/api/office4/businesses/${businessId}/users`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listUsers: (params: { tenantId?: number; q?: string } = {}) =>
    request<{ users: AdminUser[] }>(
      `/api/office4/users?tenantId=${params.tenantId ?? ''}&q=${encodeURIComponent(params.q ?? '')}`,
    ),
  updateUser: (id: number, body: Record<string, unknown>) =>
    request<{ user: AdminUser }>(`/api/office4/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  resetUserPassword: (id: number) =>
    request<{ oneTimePassword: string }>(`/api/office4/users/${id}/reset-password`, { method: 'POST' }),
  revokeUserSessions: (id: number) =>
    request<{ ok: boolean }>(`/api/office4/users/${id}/revoke-sessions`, { method: 'POST' }),
  userLoginHistory: (id: number) =>
    request<{ attempts: LoginAttempt[]; sessions: LoginSession[] }>(`/api/office4/users/${id}/login-history`),
  changeAdminPassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>('/api/office4/me/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  listModules: () => request<{ modules: RegistryModule[] }>('/api/office4/modules'),
  moduleEffective: (tenantId: number, role?: string, userId?: number) =>
    request<{ modules: EffectiveModule[] }>(
      `/api/office4/modules/effective?tenantId=${tenantId}${role ? `&role=${role}` : ''}${userId ? `&userId=${userId}` : ''}`,
    ),
  listGrants: (tenantId: number) => request<{ grants: ModuleGrant[] }>(`/api/office4/modules/grants?tenantId=${tenantId}`),
  saveGrant: (body: Record<string, unknown>) =>
    request<{ id: number; effective: EffectiveModule }>('/api/office4/modules/grants', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteGrant: (id: number) => request<{ ok: boolean }>(`/api/office4/modules/grants/${id}`, { method: 'DELETE' }),
  office4Settings: (tenantId?: number) =>
    request<{ design: DesignConfig; general: GeneralSettings; tenantDesign?: DesignConfig }>(
      `/api/office4/settings${tenantId ? `?tenantId=${tenantId}` : ''}`,
    ),
  saveOffice4Settings: (body: Record<string, unknown>) =>
    request<{ design: DesignConfig; general: GeneralSettings; tenantDesign?: DesignConfig }>('/api/office4/settings', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  listAnnouncements: () => request<{ announcements: Announcement[] }>('/api/office4/announcements'),
  createAnnouncement: (body: Record<string, unknown>) =>
    request<{ id: number }>('/api/office4/announcements', { method: 'POST', body: JSON.stringify(body) }),
  updateAnnouncement: (id: number, body: Record<string, unknown>) =>
    request<{ ok: boolean }>(`/api/office4/announcements/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteAnnouncement: (id: number) =>
    request<{ ok: boolean }>(`/api/office4/announcements/${id}`, { method: 'DELETE' }),
};

export interface Business {
  id: number;
  name: string;
  slug: string;
  status: string;
  userLimit: number;
  branchLimit: number;
  createdAt: string;
  ownerCount?: number;
  userCount?: number;
}

export interface AdminUser {
  id: number;
  tenantId: number | null;
  email: string;
  role: string;
  status: string;
  expiresAt: string | null;
  createdAt: string;
  tenantName?: string;
}

export interface LoginAttempt {
  email: string;
  ip: string | null;
  success: number;
  created_at: string;
}

export interface LoginSession {
  ip: string | null;
  user_agent: string | null;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface RegistryModule {
  code: string;
  name: string;
  category: string;
  availability: 'available' | 'unavailable';
  dependencies: string[];
  description: string | null;
  sortOrder: number;
}

export interface EffectiveModule {
  code: string;
  name: string;
  category: string;
  description: string | null;
  availability: string;
  dependencies: string[];
  available: boolean;
  enabled: boolean;
  locked: boolean;
  hidden: boolean;
  readonly: boolean;
  restrictions: Record<string, unknown>;
  usageLimit: number | null;
  expiresAt: string | null;
  expired: boolean;
  allowed: boolean;
  reason: string;
}

export interface ModuleGrant {
  id: number;
  moduleCode: string;
  scope: 'tenant' | 'role' | 'user';
  role: string | null;
  userId: number | null;
  userEmail: string | null;
  enabled: boolean | null;
  locked: boolean | null;
  hidden: boolean | null;
  readonly: boolean | null;
  restrictions: Record<string, unknown> | null;
  usageLimit: number | null;
  expiresAt: string | null;
  updatedAt: string;
}

export interface DesignConfig {
  appLogo: string | null;
  businessLogo: string | null;
  loginBackground: string | null;
  primaryColor: string;
  secondaryColor: string;
  fontFamily: string;
  themeDefault: 'light' | 'dark' | 'system';
  sidebarStyle: 'primary' | 'dark' | 'light';
  borderRadius: number;
  animation: 'full' | 'reduced';
  defaultLanguage: 'en' | 'fa' | 'ps';
}

export interface GeneralSettings {
  currency: string;
  exchangeRates: Record<string, number>;
  timeZone: string;
  dateFormat: string;
  fiscalYearStart: string;
  accountingPolicy: string;
  invoicePrefix: string;
  invoiceNextNumber: number;
  taxEnabled: boolean;
  taxRate: number;
  printPreferences: { paperSize: string; logoOnPrint: boolean; footerText: string };
  securityPolicies: { minPasswordLength: number; lockoutThreshold: number; sessionTtlHours: number };
  notificationPreferences: { enabled: boolean; inApp: boolean; email: boolean };
}

export interface Announcement {
  id: number;
  title: string;
  body: string;
  audience: string;
  active: boolean;
  startsAt: string | null;
  endsAt: string | null;
  createdAt: string;
  creator: string | null;
}

export interface Office4Dashboard {
  businesses: { total: number; active: number; suspended: number };
  users: { owners: number; active: number; disabled: number; total: number };
  modules: { total: number; available: number; unavailable: number; grantsEnabled: number; grantsDisabled: number };
  recentActivities: { id: number; action: string; entity: string | null; entityId: number | null; ip: string | null; createdAt: string; actor: string }[];
  failedLogins24h: number;
  recentFailedLogins: { email: string; ip: string | null; createdAt: string }[];
  securityAlerts: { severity: 'high' | 'medium' | 'info'; type: string; message: string; count: number }[];
  systemHealth: { uptimeSeconds: number; nodeVersion: string; environment: string; rssMb: number; heapUsedMb: number; checkedAt: string };
  databaseHealth: { integrity: string; journalMode: string; sizeBytes: number | null; migrationsApplied: number; tables: number; checkedAt: string };
  charts: {
    registrations14d: { date: string; count: number }[];
    logins14d: { date: string; success: number; failed: number }[];
    usersByRole: { role: string; count: number }[];
  };
}

export interface DashboardData {
  date: string;
  currency: string;
  today: { sales: string; salesCount: number; purchases: string; purchaseCount: number; grossProfit: string; expenses: string };
  netProfit: string;
  expensesTotal: string;
  balances: {
    cashBank: string; inventoryValue: string; receivables: string;
    payables: string; capital: string; drawings: string;
  };
  lowStock: { productId: number; code: string; name: string; onHand: number; minStock: number }[];
  overdue: { receivables: string; payables: string };
  pending: { interStoreCount: number; interStoreReceivable: string; interStorePayable: string; repairs: number };
  upcoming: {
    salaries: { count: number; total: string; earliestDue: string | null };
    rent: { count: number; total: string; earliestDate: string | null };
  };
}

export interface SeriesPoint {
  bucket: string;
  sales: string;
  purchases: string;
  grossProfit: string;
  expenses: string;
}

export interface SeriesResponse {
  granularity: string;
  from: string;
  to: string;
  points: SeriesPoint[];
}

export interface ReportResult {
  report: string;
  title: string;
  columns: { key: string; label: string; align?: 'left' | 'right' | 'center' }[];
  rows: Record<string, unknown>[];
  totals?: Record<string, string>;
  meta?: Record<string, unknown>;
}

export interface InvoiceDocument {
  id: number;
  docType: string;
  docRef: string;
  number: string;
  docDate: string;
  partyName: string | null;
  total: string;
  currency: string;
  paperSize: string;
  locale: string;
  byteSize: number;
  createdAt: string;
}

export interface InvoiceTemplate {
  id: number;
  name: string;
  isDefault: number;
  config: string;
}

/** Fetch a binary endpoint and save it via a temporary anchor (exports, PDFs). */
export async function downloadFile(path: string, filename: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'include' });
  } catch {
    throw new ApiError(0, 'network_error');
  }
  if (!res.ok) throw new ApiError(res.status, 'download_failed');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Fetch a PDF and open the browser print dialog (user-gesture context). */
export async function printPdf(path: string): Promise<void> {
  const res = await fetch(path, { credentials: 'include' });
  if (!res.ok) throw new ApiError(res.status, 'print_failed');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank', 'noopener');
  if (win) {
    win.addEventListener('load', () => win.print(), { once: true });
    // blob URLs load instantly in some browsers — retry shortly after
    setTimeout(() => {
      try {
        win.print();
      } catch {
        /* user can print manually from the opened tab */
      }
    }, 600);
  }
  setTimeout(() => URL.revokeObjectURL(url), 120_000);
}

/** Open a binary endpoint in a new tab (live PDF preview). */
export async function openPdf(path: string): Promise<void> {
  const res = await fetch(path, { credentials: 'include' });
  if (!res.ok) throw new ApiError(res.status, 'preview_failed');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
