import type { Db } from './db.js';

/** Centralized settings storage (global or per-tenant) with validation. */

export interface DesignSettings {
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
  accountingPolicy: 'accrual' | 'cash';
  invoicePrefix: string;
  invoiceNextNumber: number;
  taxEnabled: boolean;
  taxRate: number;
  printPreferences: { paperSize: 'A4' | 'Letter' | 'A3' | 'A5' | '80mm' | '58mm' | 'custom'; logoOnPrint: boolean; footerText: string; autoPrint: boolean };
  securityPolicies: { minPasswordLength: number; lockoutThreshold: number; sessionTtlHours: number };
  notificationPreferences: { enabled: boolean; inApp: boolean; email: boolean };
}

export const DEFAULT_DESIGN: DesignSettings = {
  appLogo: null,
  businessLogo: null,
  loginBackground: null,
  primaryColor: '#171c2a',
  secondaryColor: '#ffd9e0',
  fontFamily: 'system-ui',
  themeDefault: 'light',
  sidebarStyle: 'primary',
  borderRadius: 20,
  animation: 'full',
  defaultLanguage: 'en',
};

export const DEFAULT_GENERAL: GeneralSettings = {
  currency: 'AFN',
  exchangeRates: { USD: 70.0, PKR: 0.25, EUR: 76.0 },
  timeZone: 'Asia/Kabul',
  dateFormat: 'YYYY-MM-DD',
  fiscalYearStart: '01-01',
  accountingPolicy: 'accrual',
  invoicePrefix: 'INV-',
  invoiceNextNumber: 1,
  taxEnabled: false,
  taxRate: 0,
  printPreferences: { paperSize: 'A4', logoOnPrint: true, footerText: '', autoPrint: false },
  securityPolicies: { minPasswordLength: 8, lockoutThreshold: 5, sessionTtlHours: 12 },
  notificationPreferences: { enabled: true, inApp: true, email: false },
};

export class SettingsError extends Error {
  fields: Record<string, string>;
  constructor(fields: Record<string, string>) {
    super('validation_failed');
    this.fields = fields;
  }
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const DATA_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_LOGO_CHARS = 60_000; // ~44 KB binary — stays under the 64 KB JSON body limit

function isStr(v: unknown, max = 200): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= max;
}
function isNum(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}
function isBool(v: unknown): v is boolean {
  return typeof v === 'boolean';
}

export function validateDesign(input: unknown): DesignSettings {
  const f: Record<string, string> = {};
  const v = (input ?? {}) as Partial<DesignSettings>;
  const out: DesignSettings = { ...DEFAULT_DESIGN };

  if (v.appLogo !== undefined && v.appLogo !== null) {
    if (typeof v.appLogo !== 'string' || v.appLogo.length > MAX_LOGO_CHARS || !DATA_URL.test(v.appLogo))
      f.appLogo = 'invalid_logo';
    else out.appLogo = v.appLogo;
  } else if (v.appLogo === null) out.appLogo = null;

  if (v.businessLogo !== undefined && v.businessLogo !== null) {
    if (typeof v.businessLogo !== 'string' || v.businessLogo.length > MAX_LOGO_CHARS || !DATA_URL.test(v.businessLogo))
      f.businessLogo = 'invalid_logo';
    else out.businessLogo = v.businessLogo;
  } else if (v.businessLogo === null) out.businessLogo = null;

  if (v.loginBackground !== undefined && v.loginBackground !== null) {
    if (typeof v.loginBackground !== 'string' || !HEX.test(v.loginBackground)) f.loginBackground = 'invalid_color';
    else out.loginBackground = v.loginBackground;
  } else if (v.loginBackground === null) out.loginBackground = null;

  if (v.primaryColor !== undefined) {
    if (typeof v.primaryColor !== 'string' || !HEX.test(v.primaryColor)) f.primaryColor = 'invalid_color';
    else out.primaryColor = v.primaryColor;
  }
  if (v.secondaryColor !== undefined) {
    if (typeof v.secondaryColor !== 'string' || !HEX.test(v.secondaryColor)) f.secondaryColor = 'invalid_color';
    else out.secondaryColor = v.secondaryColor;
  }
  if (v.fontFamily !== undefined) {
    const allowed = ['system-ui', 'Tahoma', 'Segoe UI', 'Georgia'];
    if (typeof v.fontFamily !== 'string' || !allowed.includes(v.fontFamily)) f.fontFamily = 'invalid_font';
    else out.fontFamily = v.fontFamily;
  }
  if (v.themeDefault !== undefined) {
    if (!['light', 'dark', 'system'].includes(v.themeDefault as string)) f.themeDefault = 'invalid_value';
    else out.themeDefault = v.themeDefault as DesignSettings['themeDefault'];
  }
  if (v.sidebarStyle !== undefined) {
    if (!['primary', 'dark', 'light'].includes(v.sidebarStyle as string)) f.sidebarStyle = 'invalid_value';
    else out.sidebarStyle = v.sidebarStyle as DesignSettings['sidebarStyle'];
  }
  if (v.borderRadius !== undefined) {
    if (!isNum(v.borderRadius, 0, 28)) f.borderRadius = 'out_of_range';
    else out.borderRadius = Math.round(v.borderRadius);
  }
  if (v.animation !== undefined) {
    if (!['full', 'reduced'].includes(v.animation as string)) f.animation = 'invalid_value';
    else out.animation = v.animation as DesignSettings['animation'];
  }
  if (v.defaultLanguage !== undefined) {
    if (!['en', 'fa', 'ps'].includes(v.defaultLanguage as string)) f.defaultLanguage = 'invalid_value';
    else out.defaultLanguage = v.defaultLanguage as DesignSettings['defaultLanguage'];
  }

  if (Object.keys(f).length) throw new SettingsError(f);
  return out;
}

export function validateGeneral(input: unknown): GeneralSettings {
  const f: Record<string, string> = {};
  const v = (input ?? {}) as Partial<GeneralSettings>;
  const out: GeneralSettings = structuredClone(DEFAULT_GENERAL);

  if (v.currency !== undefined) {
    if (typeof v.currency !== 'string' || !/^[A-Z]{3}$/.test(v.currency)) f.currency = 'invalid_currency';
    else out.currency = v.currency;
  }
  if (v.exchangeRates !== undefined) {
    if (typeof v.exchangeRates !== 'object' || v.exchangeRates === null || Array.isArray(v.exchangeRates))
      f.exchangeRates = 'invalid_object';
    else {
      const rates: Record<string, number> = {};
      for (const [k, val] of Object.entries(v.exchangeRates)) {
        if (!/^[A-Z]{3}$/.test(k) || !isNum(val, 0, 1_000_000)) {
          f.exchangeRates = 'invalid_rate';
          break;
        }
        rates[k] = val;
      }
      if (!f.exchangeRates) out.exchangeRates = rates;
    }
  }
  if (v.timeZone !== undefined) {
    if (typeof v.timeZone !== 'string' || v.timeZone.length > 64) f.timeZone = 'invalid_time_zone';
    else {
      try {
        new Intl.DateTimeFormat('en', { timeZone: v.timeZone });
        out.timeZone = v.timeZone;
      } catch {
        f.timeZone = 'invalid_time_zone';
      }
    }
  }
  if (v.dateFormat !== undefined) {
    const allowed = ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY/MM/DD'];
    if (typeof v.dateFormat !== 'string' || !allowed.includes(v.dateFormat)) f.dateFormat = 'invalid_value';
    else out.dateFormat = v.dateFormat;
  }
  if (v.fiscalYearStart !== undefined) {
    if (typeof v.fiscalYearStart !== 'string' || !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v.fiscalYearStart))
      f.fiscalYearStart = 'invalid_value';
    else out.fiscalYearStart = v.fiscalYearStart;
  }
  if (v.accountingPolicy !== undefined) {
    if (!['accrual', 'cash'].includes(v.accountingPolicy as string)) f.accountingPolicy = 'invalid_value';
    else out.accountingPolicy = v.accountingPolicy as GeneralSettings['accountingPolicy'];
  }
  if (v.invoicePrefix !== undefined) {
    if (typeof v.invoicePrefix !== 'string' || v.invoicePrefix.length > 16 || !/^[A-Za-z0-9_-]*$/.test(v.invoicePrefix))
      f.invoicePrefix = 'invalid_value';
    else out.invoicePrefix = v.invoicePrefix;
  }
  if (v.invoiceNextNumber !== undefined) {
    if (!isNum(v.invoiceNextNumber, 1, 1_000_000_000) || !Number.isInteger(v.invoiceNextNumber))
      f.invoiceNextNumber = 'out_of_range';
    else out.invoiceNextNumber = v.invoiceNextNumber;
  }
  if (v.taxEnabled !== undefined) {
    if (!isBool(v.taxEnabled)) f.taxEnabled = 'invalid_value';
    else out.taxEnabled = v.taxEnabled;
  }
  if (v.taxRate !== undefined) {
    if (!isNum(v.taxRate, 0, 100)) f.taxRate = 'out_of_range';
    else out.taxRate = v.taxRate;
  }
  if (v.printPreferences !== undefined) {
    const p = v.printPreferences as Partial<GeneralSettings['printPreferences']>;
    if (typeof p !== 'object' || p === null) f.printPreferences = 'invalid_object';
    else {
      const clean = { ...DEFAULT_GENERAL.printPreferences };
      if (p.paperSize !== undefined) {
        if (!['A4', 'Letter', 'A3', 'A5', '80mm', '58mm', 'custom'].includes(p.paperSize as string)) {
          f.printPreferences = 'invalid_paper_size';
        } else clean.paperSize = p.paperSize as GeneralSettings['printPreferences']['paperSize'];
      }
      if (p.logoOnPrint !== undefined) {
        if (!isBool(p.logoOnPrint)) f.printPreferences = 'invalid_logo_flag';
        else clean.logoOnPrint = p.logoOnPrint;
      }
      if (p.footerText !== undefined) {
        if (typeof p.footerText !== 'string' || p.footerText.length > 300) f.printPreferences = 'invalid_footer';
        else clean.footerText = p.footerText;
      }
      if (p.autoPrint !== undefined) {
        if (typeof p.autoPrint !== 'boolean') f.printPreferences = 'invalid_auto_print';
        else clean.autoPrint = p.autoPrint;
      }
      if (!f.printPreferences) out.printPreferences = clean;
    }
  }
  if (v.securityPolicies !== undefined) {
    const s = v.securityPolicies as Partial<GeneralSettings['securityPolicies']>;
    if (typeof s !== 'object' || s === null) f.securityPolicies = 'invalid_object';
    else {
      const clean = { ...DEFAULT_GENERAL.securityPolicies };
      if (s.minPasswordLength !== undefined) {
        if (!isNum(s.minPasswordLength, 8, 64)) f.securityPolicies = 'invalid_min_password';
        else clean.minPasswordLength = Math.round(s.minPasswordLength);
      }
      if (s.lockoutThreshold !== undefined) {
        if (!isNum(s.lockoutThreshold, 3, 20)) f.securityPolicies = 'invalid_lockout';
        else clean.lockoutThreshold = Math.round(s.lockoutThreshold);
      }
      if (s.sessionTtlHours !== undefined) {
        if (!isNum(s.sessionTtlHours, 1, 168)) f.securityPolicies = 'invalid_session_ttl';
        else clean.sessionTtlHours = Math.round(s.sessionTtlHours);
      }
      if (!f.securityPolicies) out.securityPolicies = clean;
    }
  }
  if (v.notificationPreferences !== undefined) {
    const n = v.notificationPreferences as Partial<GeneralSettings['notificationPreferences']>;
    if (typeof n !== 'object' || n === null) f.notificationPreferences = 'invalid_object';
    else {
      const clean = { ...DEFAULT_GENERAL.notificationPreferences };
      for (const k of ['enabled', 'inApp', 'email'] as const) {
        if (n[k] !== undefined) {
          if (!isBool(n[k])) f.notificationPreferences = 'invalid_value';
          else clean[k] = n[k] as boolean;
        }
      }
      if (!f.notificationPreferences) out.notificationPreferences = clean;
    }
  }

  if (Object.keys(f).length) throw new SettingsError(f);
  return out;
}

export function getSetting<T>(db: Db, scope: 'global' | 'tenant', tenantId: number | null, key: string): T | null {
  const row = db
    .prepare(`SELECT value FROM settings WHERE scope = ? AND COALESCE(tenant_id, 0) = COALESCE(?, 0) AND key = ?`)
    .get(scope, tenantId, key) as { value: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

export function setSetting(
  db: Db,
  scope: 'global' | 'tenant',
  tenantId: number | null,
  key: string,
  value: unknown,
  updatedBy: number | null,
): void {
  // Read-then-write keeps the unique rule portable (no expression upsert targets).
  const existing = db
    .prepare(`SELECT id FROM settings WHERE scope = ? AND COALESCE(tenant_id, 0) = COALESCE(?, 0) AND key = ?`)
    .get(scope, tenantId, key) as { id: number } | undefined;
  const json = JSON.stringify(value);
  if (existing) {
    db.prepare(`UPDATE settings SET value = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(
      json,
      updatedBy,
      existing.id,
    );
  } else {
    db.prepare(
      `INSERT INTO settings (scope, tenant_id, key, value, updated_by) VALUES (?, ?, ?, ?, ?)`,
    ).run(scope, tenantId, key, json, updatedBy);
  }
}

export function getDesign(db: Db, tenantId?: number | null): DesignSettings {
  const global = getSetting<DesignSettings>(db, 'global', null, 'design') ?? DEFAULT_DESIGN;
  const merged: DesignSettings = { ...DEFAULT_DESIGN, ...global };
  if (tenantId) {
    const tenant = getSetting<DesignSettings>(db, 'tenant', tenantId, 'design');
    if (tenant?.businessLogo !== undefined) merged.businessLogo = tenant.businessLogo;
    if (tenant?.appLogo !== undefined && tenant.appLogo !== null) merged.appLogo = tenant.appLogo;
  }
  return merged;
}

export function getGeneral(db: Db): GeneralSettings {
  const stored = getSetting<GeneralSettings>(db, 'global', null, 'general');
  if (!stored) return structuredClone(DEFAULT_GENERAL);
  return {
    ...structuredClone(DEFAULT_GENERAL),
    ...stored,
    printPreferences: { ...DEFAULT_GENERAL.printPreferences, ...(stored.printPreferences ?? {}) },
    securityPolicies: { ...DEFAULT_GENERAL.securityPolicies, ...(stored.securityPolicies ?? {}) },
    notificationPreferences: { ...DEFAULT_GENERAL.notificationPreferences, ...(stored.notificationPreferences ?? {}) },
  };
}
