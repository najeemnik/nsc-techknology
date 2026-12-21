import { type Db } from './db.js';
import { getSetting, setSetting } from './settings.js';
import { AccountingError, getFunctionalCurrency } from './accounting.js';
import { decCmp, type Dec } from './decimal.js';

/**
 * Automation configuration (Phase 8): reminder schedules, alert toggles and
 * optional delivery channels. Persisted through the existing settings service
 * (tenant scope, key `automation`). Times are wall-clock in the configured
 * business time zone (`general.timeZone`).
 */

export interface ChannelHttpConfig {
  enabled: boolean;
  providerUrl: string; // authorized provider API endpoint
  apiKey: string;
  from: string;
}

export interface AutomationConfig {
  enabled: boolean;
  debt: {
    enabled: boolean;
    reminderDays: number[]; // days before due date to remind
    frequency: 'daily' | 'weekly' | 'thursday';
    minOutstanding: Dec; // minimum open amount to bother a user about
    time: string; // HH:MM — per-customer reminder run time
    summaryTime: string; // HH:MM — Thursday summary run time
  };
  rent: {
    enabled: boolean;
    dueDay: number; // day of month (1–28)
    morning: string; // HH:MM (default 08:00)
    evening: string; // HH:MM (default 17:00)
    lookbackDays: number; // start reminders this many days before (default 7)
  };
  salary: { enabled: boolean; daysBefore: number };
  supplier: { enabled: boolean; daysBefore: number };
  interstore: boolean;
  lowStock: boolean;
  alerts: {
    warrantyExpiryDays: number;
    pendingRepairs: boolean;
    slowMoving: boolean;
    unusualExpense: boolean;
    belowCost: boolean;
    backupFailed: boolean;
    suspiciousLogin: boolean;
    unusualExpenseMultiplier: number; // × trailing average to flag
  };
  channels: {
    email: ChannelHttpConfig;
    sms: ChannelHttpConfig;
    whatsapp: ChannelHttpConfig;
  };
}

export const DEFAULT_AUTOMATION: AutomationConfig = {
  enabled: true,
  debt: {
    enabled: true,
    reminderDays: [7, 3, 1],
    frequency: 'daily',
    minOutstanding: '1',
    time: '08:30',
    summaryTime: '09:00',
  },
  rent: { enabled: true, dueDay: 1, morning: '08:00', evening: '17:00', lookbackDays: 7 },
  salary: { enabled: true, daysBefore: 5 },
  supplier: { enabled: true, daysBefore: 7 },
  interstore: true,
  lowStock: true,
  alerts: {
    warrantyExpiryDays: 30,
    pendingRepairs: true,
    slowMoving: true,
    unusualExpense: true,
    belowCost: true,
    backupFailed: true,
    suspiciousLogin: true,
    unusualExpenseMultiplier: 3,
  },
  channels: {
    email: { enabled: false, providerUrl: '', apiKey: '', from: '' },
    sms: { enabled: false, providerUrl: '', apiKey: '', from: '' },
    whatsapp: { enabled: false, providerUrl: '', apiKey: '', from: '' },
  },
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isTime(v: unknown): v is string {
  return typeof v === 'string' && TIME_RE.test(v);
}

function mergeChannel(raw: unknown, fallback: ChannelHttpConfig, path: string): ChannelHttpConfig {
  if (raw === undefined) return fallback;
  if (raw === null || typeof raw !== 'object') throw new AccountingError(`invalid_${path}`, 400);
  const o = raw as Record<string, unknown>;
  const out: ChannelHttpConfig = { ...fallback };
  if (o.enabled !== undefined) {
    if (typeof o.enabled !== 'boolean') throw new AccountingError(`invalid_${path}`, 400);
    out.enabled = o.enabled;
  }
  for (const k of ['providerUrl', 'apiKey', 'from'] as const) {
    if (o[k] !== undefined) {
      if (typeof o[k] !== 'string' || (o[k] as string).length > 500) {
        throw new AccountingError(`invalid_${path}`, 400);
      }
      out[k] = (o[k] as string).trim();
    }
  }
  if (out.enabled) {
    // an enabled channel must be a valid, authorized configuration
    if (!out.providerUrl || !out.apiKey || !out.from) {
      throw new AccountingError(`incomplete_${path}`, 400);
    }
    let parsed: URL;
    try {
      parsed = new URL(out.providerUrl);
    } catch {
      throw new AccountingError(`invalid_${path}`, 400);
    }
    const localHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !localHost) {
      throw new AccountingError(`insecure_${path}`, 400); // authorized services only over https
    }
  }
  return out;
}

/** Validate + merge a partial config over the current one. */
export function sanitizeAutomation(raw: unknown, current: AutomationConfig): AutomationConfig {
  if (raw === null || typeof raw !== 'object') throw new AccountingError('invalid_automation', 400);
  const o = raw as Record<string, unknown>;
  const out: AutomationConfig = structuredClone(current);

  if (o.enabled !== undefined) {
    if (typeof o.enabled !== 'boolean') throw new AccountingError('invalid_automation', 400);
    out.enabled = o.enabled;
  }
  if (o.debt !== undefined) {
    const d = o.debt as Record<string, unknown>;
    if (typeof d !== 'object' || d === null) throw new AccountingError('invalid_debt_config', 400);
    if (d.enabled !== undefined) {
      if (typeof d.enabled !== 'boolean') throw new AccountingError('invalid_debt_config', 400);
      out.debt.enabled = d.enabled;
    }
    if (d.reminderDays !== undefined) {
      if (
        !Array.isArray(d.reminderDays) ||
        d.reminderDays.length === 0 ||
        d.reminderDays.length > 10 ||
        !d.reminderDays.every((n) => Number.isInteger(n) && n >= 0 && n <= 90)
      ) {
        throw new AccountingError('invalid_reminder_days', 400);
      }
      out.debt.reminderDays = [...new Set(d.reminderDays as number[])].sort((a, b) => b - a);
    }
    if (d.frequency !== undefined) {
      if (!['daily', 'weekly', 'thursday'].includes(d.frequency as string)) {
        throw new AccountingError('invalid_frequency', 400);
      }
      out.debt.frequency = d.frequency as AutomationConfig['debt']['frequency'];
    }
    if (d.minOutstanding !== undefined) {
      const v = String(d.minOutstanding);
      if (!/^\d+(\.\d{1,6})?$/.test(v)) throw new AccountingError('invalid_amount', 400);
      out.debt.minOutstanding = v;
    }
    if (d.time !== undefined && !isTime(d.time)) throw new AccountingError('invalid_time', 400);
    else if (d.time !== undefined) out.debt.time = d.time;
    if (d.summaryTime !== undefined && !isTime(d.summaryTime)) throw new AccountingError('invalid_time', 400);
    else if (d.summaryTime !== undefined) out.debt.summaryTime = d.summaryTime;
  }
  if (o.rent !== undefined) {
    const r = o.rent as Record<string, unknown>;
    if (typeof r !== 'object' || r === null) throw new AccountingError('invalid_rent_config', 400);
    if (r.enabled !== undefined) {
      if (typeof r.enabled !== 'boolean') throw new AccountingError('invalid_rent_config', 400);
      out.rent.enabled = r.enabled;
    }
    if (r.dueDay !== undefined) {
      if (!Number.isInteger(r.dueDay) || Number(r.dueDay) < 1 || Number(r.dueDay) > 28) {
        throw new AccountingError('invalid_due_day', 400);
      }
      out.rent.dueDay = Number(r.dueDay);
    }
    if (r.morning !== undefined && !isTime(r.morning)) throw new AccountingError('invalid_time', 400);
    else if (r.morning !== undefined) out.rent.morning = r.morning;
    if (r.evening !== undefined && !isTime(r.evening)) throw new AccountingError('invalid_time', 400);
    else if (r.evening !== undefined) out.rent.evening = r.evening;
    if (r.lookbackDays !== undefined) {
      if (!Number.isInteger(r.lookbackDays) || Number(r.lookbackDays) < 1 || Number(r.lookbackDays) > 30) {
        throw new AccountingError('invalid_lookback', 400);
      }
      out.rent.lookbackDays = Number(r.lookbackDays);
    }
  }
  if (o.salary !== undefined) {
    const v = o.salary as Record<string, unknown>;
    if (v.enabled !== undefined && typeof v.enabled === 'boolean') out.salary.enabled = v.enabled;
    if (v.daysBefore !== undefined) {
      if (!Number.isInteger(v.daysBefore) || Number(v.daysBefore) < 0 || Number(v.daysBefore) > 60) {
        throw new AccountingError('invalid_days_before', 400);
      }
      out.salary.daysBefore = Number(v.daysBefore);
    }
  }
  if (o.supplier !== undefined) {
    const v = o.supplier as Record<string, unknown>;
    if (v.enabled !== undefined && typeof v.enabled === 'boolean') out.supplier.enabled = v.enabled;
    if (v.daysBefore !== undefined) {
      if (!Number.isInteger(v.daysBefore) || Number(v.daysBefore) < 1 || Number(v.daysBefore) > 90) {
        throw new AccountingError('invalid_days_before', 400);
      }
      out.supplier.daysBefore = Number(v.daysBefore);
    }
  }
  if (o.interstore !== undefined) {
    if (typeof o.interstore !== 'boolean') throw new AccountingError('invalid_automation', 400);
    out.interstore = o.interstore;
  }
  if (o.lowStock !== undefined) {
    if (typeof o.lowStock !== 'boolean') throw new AccountingError('invalid_automation', 400);
    out.lowStock = Boolean(o.lowStock);
  }
  if (o.alerts !== undefined) {
    const a = o.alerts as Record<string, unknown>;
    if (typeof a !== 'object' || a === null) throw new AccountingError('invalid_alerts', 400);
    if (a.warrantyExpiryDays !== undefined) {
      if (!Number.isInteger(a.warrantyExpiryDays) || Number(a.warrantyExpiryDays) < 1 || Number(a.warrantyExpiryDays) > 365) {
        throw new AccountingError('invalid_days', 400);
      }
      out.alerts.warrantyExpiryDays = Number(a.warrantyExpiryDays);
    }
    if (a.unusualExpenseMultiplier !== undefined) {
      const m = Number(a.unusualExpenseMultiplier);
      if (!Number.isFinite(m) || m < 1.5 || m > 20) throw new AccountingError('invalid_multiplier', 400);
      out.alerts.unusualExpenseMultiplier = m;
    }
    for (const k of ['pendingRepairs', 'slowMoving', 'unusualExpense', 'belowCost', 'backupFailed', 'suspiciousLogin'] as const) {
      if (a[k] !== undefined) {
        if (typeof a[k] !== 'boolean') throw new AccountingError('invalid_alerts', 400);
        out.alerts[k] = a[k] as boolean;
      }
    }
  }
  if (o.channels !== undefined) {
    const c = o.channels as Record<string, unknown>;
    if (typeof c !== 'object' || c === null) throw new AccountingError('invalid_channels', 400);
    out.channels.email = mergeChannel(c.email, out.channels.email, 'email_config');
    out.channels.sms = mergeChannel(c.sms, out.channels.sms, 'sms_config');
    out.channels.whatsapp = mergeChannel(c.whatsapp, out.channels.whatsapp, 'whatsapp_config');
  }
  return out;
}

export function getAutomation(db: Db, tenantId: number): AutomationConfig {
  const stored = getSetting<AutomationConfig>(db, 'tenant', tenantId, 'automation');
  if (!stored) return structuredClone(DEFAULT_AUTOMATION);
  try {
    // re-merge through the sanitizer so persisted partials become complete
    return sanitizeAutomation(stored, DEFAULT_AUTOMATION);
  } catch {
    return structuredClone(DEFAULT_AUTOMATION);
  }
}

export function setAutomation(db: Db, tenantId: number, raw: unknown, userId: number | null): AutomationConfig {
  const next = sanitizeAutomation(raw, getAutomation(db, tenantId));
  setSetting(db, 'tenant', tenantId, 'automation', next, userId);
  return next;
}

/** Business time zone from general settings (default Asia/Kabul). */
export function businessTimeZone(db: Db): string {
  const g = getSetting<{ timeZone?: string }>(db, 'global', null, 'general');
  const tz = g?.timeZone;
  return typeof tz === 'string' && tz.length > 0 && tz.length <= 64 ? tz : 'Asia/Kabul';
}

export interface ZonedNow {
  date: string; // YYYY-MM-DD in business tz
  time: string; // HH:MM
  hour: number;
  minute: number;
  dow: number; // 0=Sunday … 6=Saturday
  iso: string; // full ISO instant
}

const DOW_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Current instant expressed in the business time zone. */
export function zonedNow(tz: string, at: Date = new Date()): ZonedNow {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = fmt.formatToParts(at);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '00';
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return {
    date,
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    hour,
    minute,
    dow: DOW_INDEX[get('weekday')] ?? 0,
    iso: at.toISOString(),
  };
}

/**
 * UTC instant for a wall-clock date+time in a zone (one-pass offset solve —
 * exact for fixed-offset zones like Asia/Kabul and correct across DST edges
 * for common zones).
 */
export function zonedToUtc(date: string, time: string, tz: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const probe = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(guess));
  const g = (t: string): number => Number(probe.find((p) => p.type === t)?.value ?? '0');
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'));
  return new Date(guess - (asUtc - guess));
}

/** Add days to a YYYY-MM-DD string (UTC math, calendar-safe). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Day difference b − a (calendar days). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Compare a decimal string against the configured minimum. */
export function meetsMinimum(amount: string, minimum: string): boolean {
  return decCmp(amount, minimum) >= 0;
}

export { getFunctionalCurrency };
