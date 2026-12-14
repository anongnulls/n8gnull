// Zero-dependency English pass-through for gt-i18n and gt-react.
// Keeps 100% upstream call-site compatibility without shipping locale JSONs or external i18n runtime.
// Uses zero runtime imports so it works seamlessly in Node, Electron main, and React 19.

const pluralRules = new Intl.PluralRules("en");
const ordinalRules = new Intl.PluralRules("en", { type: "ordinal" });

let currentLocale = "en";
const localeListeners = new Set();
const messageListeners = new Set();

function resolveValue(expr, values) {
  if (expr === null || expr === undefined) return "";
  if (typeof expr === "string" || typeof expr === "number" || typeof expr === "boolean") {
    return String(expr);
  }
  if (expr === n) {
    return "__GT_PLURAL_N__";
  }
  if (typeof expr === "function") {
    return String(expr(values) ?? "");
  }
  if (typeof expr === "object") {
    const keys = Object.keys(expr);
    if (keys.length === 1) {
      const key = keys[0];
      const override = values && key in values ? values[key] : expr[key];
      return resolveValue(override, values);
    }
  }
  return String(expr);
}

function renderTemplate(strings, exprs, values) {
  let out = strings[0] ?? "";
  for (let i = 0; i < exprs.length; i++) {
    out += resolveValue(exprs[i], values) + (strings[i + 1] ?? "");
  }
  return out;
}

function makeTag() {
  const tag = function tagged(first, ...exprs) {
    if (Array.isArray(first) && Object.prototype.hasOwnProperty.call(first, "raw")) {
      return renderTemplate(first, exprs);
    }
    if (first && typeof first === "object" && !Array.isArray(first)) {
      // Curried options form: msg({ context: "..." })`text` or msg({ id: "..." })("text")
      return tag;
    }
    return String(first ?? "");
  };
  return tag;
}

export const msg = makeTag();
export const part = makeTag();

export function isMsg(value) {
  return typeof value === "string";
}

function unwrapSingleKey(input, values) {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const keys = Object.keys(input);
    if (keys.length === 1) {
      const key = keys[0];
      return values && key in values ? values[key] : input[key];
    }
  }
  return input;
}

export function n(value, options) {
  const num = Number(unwrapSingleKey(value));
  if (!Number.isFinite(num)) return String(value ?? "");
  return options ? new Intl.NumberFormat("en", options).format(num) : String(num);
}

function formatPluralBranch(chosen, num) {
  if (typeof chosen === "function") return String(chosen({ __pluralCount: num }) ?? "");
  return String(chosen ?? "").replaceAll("__GT_PLURAL_N__", String(num));
}

export function plural(countInput, branches) {
  const raw = unwrapSingleKey(countInput);
  const num = Number(raw);
  const exactKey = `=${num}`;
  const category = Number.isFinite(num) ? pluralRules.select(num) : "other";
  const chosen =
    (branches && Object.prototype.hasOwnProperty.call(branches, exactKey)
      ? branches[exactKey]
      : undefined) ??
    (branches && Object.prototype.hasOwnProperty.call(branches, category)
      ? branches[category]
      : undefined) ??
    branches?.other ??
    "";
  return formatPluralBranch(chosen, num);
}

export function ordinal(countInput, branches) {
  const raw = unwrapSingleKey(countInput);
  const num = Number(raw);
  const exactKey = `=${num}`;
  const category = Number.isFinite(num) ? ordinalRules.select(num) : "other";
  const chosen =
    (branches && Object.prototype.hasOwnProperty.call(branches, exactKey)
      ? branches[exactKey]
      : undefined) ??
    (branches && Object.prototype.hasOwnProperty.call(branches, category)
      ? branches[category]
      : undefined) ??
    branches?.other ??
    "";
  return formatPluralBranch(chosen, num);
}

export function select(valueInput, branches) {
  const key = String(unwrapSingleKey(valueInput) ?? "");
  const chosen =
    (branches && Object.prototype.hasOwnProperty.call(branches, key)
      ? branches[key]
      : undefined) ??
    branches?.other ??
    "";
  return resolveValue(chosen);
}

export function mFallback(message, _values) {
  if (message === undefined) return undefined;
  if (typeof message === "string") return message;
  return String(message ?? "");
}

export const m = mFallback;

export function initializeGT(_config) {
  currentLocale = "en";
  return Promise.resolve();
}

export function getLocale() {
  return currentLocale;
}

export function setLocale(_locale) {
  currentLocale = "en";
  for (const listener of localeListeners) listener(currentLocale);
  for (const listener of messageListeners) listener(mFallback);
  return Promise.resolve();
}

export function onLocaleChange(listener) {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

export function getCurrentMessages() {
  return mFallback;
}

export function onCurrentMessagesChange(listener) {
  messageListeners.add(listener);
  return () => {
    messageListeners.delete(listener);
  };
}

export function getTranslationsSnapshot(_locale) {
  return Promise.resolve({});
}

const gtFunction = makeTag();

export function useGT() {
  return gtFunction;
}

export function useMessages() {
  return mFallback;
}

export function useLocale() {
  return currentLocale;
}

export function GTProvider({ children }) {
  return children ?? null;
}

export function T({ children }) {
  return children ?? null;
}

export function Var({ children }) {
  return children ?? null;
}

export function Select({ value, children, ...branches }) {
  const key = value !== undefined && value !== null ? String(value) : "";
  const matched =
    key && Object.prototype.hasOwnProperty.call(branches, key) ? branches[key] : undefined;
  return matched ?? children ?? null;
}
