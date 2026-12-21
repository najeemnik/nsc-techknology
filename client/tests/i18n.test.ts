// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import en from '../src/locales/en.json';
import fa from '../src/locales/fa.json';
import ps from '../src/locales/ps.json';
import { applyLang, formatDate, formatNumber, getInitialLang, makeT } from '../src/i18n';

const dicts = { en, fa, ps } as const;

describe('translation resources', () => {
  it('Persian and Pashto expose every English key (no missing translations)', () => {
    const enKeys = Object.keys(en).sort();
    expect(Object.keys(fa).sort()).toEqual(enKeys);
    expect(Object.keys(ps).sort()).toEqual(enKeys);
  });

  it('no empty translation values', () => {
    for (const dict of [fa, ps]) {
      for (const [key, value] of Object.entries(dict)) {
        expect(value.length, `empty value for ${key}`).toBeGreaterThan(0);
      }
    }
  });
});

describe('language switching and LTR/RTL direction', () => {
  afterEach(() => {
    localStorage.clear();
    applyLang('en');
  });

  it('defaults to English when no preference is saved', () => {
    localStorage.clear();
    expect(getInitialLang()).toBe('en');
  });

  it('English applies ltr direction', () => {
    applyLang('en');
    expect(document.documentElement.dir).toBe('ltr');
    expect(document.documentElement.lang).toBe('en');
  });

  it('Persian and Pashto apply rtl direction instantly', () => {
    applyLang('fa');
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('fa');
    applyLang('ps');
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('ps');
  });

  it('switching back to English restores ltr', () => {
    applyLang('fa');
    applyLang('en');
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('selected language persists across reloads', () => {
    applyLang('ps');
    expect(getInitialLang()).toBe('ps');
  });

  it('makeT returns the localized string and falls back safely', () => {
    expect(makeT('fa')('signIn')).toBe(fa.signIn);
    expect(makeT('ps')('signIn')).toBe(ps.signIn);
    expect(makeT('fa')('definitely_missing_key')).toBe('definitely_missing_key');
  });
});

describe('localized formatting', () => {
  it('formats numbers and dates for all languages without throwing', () => {
    for (const lang of ['en', 'fa', 'ps'] as const) {
      expect(formatNumber(lang, 1_234_567.5)).toBeTruthy();
      expect(formatDate(lang, '2026-12-19 10:30:00')).toBeTruthy();
    }
  });

  it('Persian digits differ from English digits', () => {
    expect(formatNumber('fa', 1234)).not.toBe(formatNumber('en', 1234));
  });

  it('invalid dates pass through unchanged instead of crashing', () => {
    expect(formatDate('en', 'not-a-date')).toBe('not-a-date');
  });

  it('translation dictionaries are plain string maps', () => {
    for (const dict of Object.values(dicts)) {
      for (const value of Object.values(dict)) expect(typeof value).toBe('string');
    }
  });
});
