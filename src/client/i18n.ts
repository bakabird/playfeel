import { english } from './en.js';

type Language = 'zh-CN' | 'en';
export type LocalizedText = string | (() => string);
const storageKey = 'totolook.language';
const bindings = new WeakMap<Element, Map<string, () => string>>();
const marker = 'data-i18n-bound';
let language: Language = 'zh-CN';

export function currentLanguage() {
  return language;
}

export function message(source: string, values: Record<string, LocalizedText | number> = {}) {
  return () => {
    const copy = language === 'en' && Object.hasOwn(english, source) ? english[source] : source;
    return copy.replace(/\{(\w+)\}/g, (token, key: string) => {
      if (!Object.hasOwn(values, key)) return token;
      const value = values[key];
      return typeof value === 'function' ? value() : String(value);
    });
  };
}

function write(target: Element, attribute: string, text: string) {
  if (!attribute) {
    if (target.textContent !== text) target.textContent = text;
  } else if (target.getAttribute(attribute) !== text) target.setAttribute(attribute, text);
}

export function setText(target: Element, text: LocalizedText, attribute = '') {
  let entries = bindings.get(target);
  if (typeof text === 'function') {
    if (!entries) {
      entries = new Map();
      bindings.set(target, entries);
      target.setAttribute(marker, '');
    }
    entries.set(attribute, text);
  } else entries?.delete(attribute);
  write(target, attribute, typeof text === 'function' ? text() : text);
}

function setLanguage(value: string | null) {
  language = value === 'en' ? 'en' : 'zh-CN';
  document.documentElement.lang = language;
  for (const target of document.querySelectorAll(`[${marker}]`)) {
    for (const [attribute, copy] of bindings.get(target) ?? []) write(target, attribute, copy());
  }
}

export function initializeLanguage() {
  const picker = document.querySelector<HTMLSelectElement>('#language');
  if (!picker) return;
  for (const target of document.querySelectorAll('[data-i18n], [data-i18n-attrs]')) {
    if (target.hasAttribute('data-i18n')) setText(target, message(target.textContent?.trim() ?? ''));
    for (const attribute of (target.getAttribute('data-i18n-attrs') ?? '').split(/\s+/).filter(Boolean)) {
      const source = target.getAttribute(attribute);
      if (source) setText(target, message(source), attribute);
    }
  }

  function restore() {
    try {
      setLanguage(localStorage.getItem(storageKey));
    } catch {
    }
    picker!.value = language;
  }

  restore();
  picker.hidden = false;
  picker.addEventListener('change', () => {
    setLanguage(picker.value);
    try {
      localStorage.setItem(storageKey, language);
    } catch {
    }
  });
  window.addEventListener('storage', event => {
    if (event.key !== storageKey) return;
    setLanguage(event.newValue);
    picker.value = language;
  });
  window.addEventListener('pageshow', event => { if (event.persisted) restore(); });
}
