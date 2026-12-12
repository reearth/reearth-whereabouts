// The language names are shown in: lang= as a request gives it, else
// Accept-Language (/v1/places, /v1/jp-pois, /v1/autocomplete and
// /v1/places/near).

import type { Refused } from "@reearth/whereabouts/internal/jp";

// Languages the files carry names in (pipeline/policy.py LABEL_LANGS).
export const LANGS = ["ja", "en", "ko", "zh-Hans", "zh-Hant", "fr", "de", "es"];
const HANT_REGIONS = ["TW", "HK", "MO"];
const BCP47 = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

/** lang= as the language names are shown in (langOf), null when not given,
 * or `{ error }`. */
export function parseLang(params: URLSearchParams): string | null | Refused {
  const raw = params.get("lang")?.trim();
  if (!raw) return null;
  if (!BCP47.test(raw)) return { error: "lang must be a BCP 47 language tag, such as ja or en-GB" };
  return langOf(raw);
}

/** The language a BCP 47 tag asks names in: its primary subtag, lowercased,
 * except for Chinese, which the files have in two scripts: `zh-Hans` and
 * `zh-Hant` by the script subtag, else by region (CN, SG and MY write
 * Simplified, TW, HK and MO Traditional), and plain `zh` is `zh-Hans`, the
 * script most readers of Chinese use. */
export function langOf(tag: string): string {
  const [primary, ...rest] = tag.trim().split("-");
  const base = primary.toLowerCase();
  if (base !== "zh") return base;
  const script = rest.find((p) => /^[A-Za-z]{4}$/.test(p))?.toLowerCase();
  if (script === "hans" || script === "hant") return script === "hans" ? "zh-Hans" : "zh-Hant";
  const region = rest.find((p) => /^[A-Za-z]{2}$/.test(p))?.toUpperCase();
  return region !== undefined && HANT_REGIONS.includes(region) ? "zh-Hant" : "zh-Hans";
}

/** The language to show names in when lang= is not given: the first entry of
 * Accept-Language, by weight, whose language (langOf) the files have names in;
 * or null, for the display name. */
export function acceptLanguage(header: string | null | undefined): string | null {
  const entries = (header ?? "")
    .split(",")
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)).find(Boolean);
      const t = tag.trim();
      return { lang: t && t !== "*" ? langOf(t) : null, q: q ? Number(q[1]) : 1, i };
    })
    .filter((e): e is { lang: string; q: number; i: number } => Boolean(e.lang) && e.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  return entries.find((e) => LANGS.includes(e.lang))?.lang ?? null;
}
