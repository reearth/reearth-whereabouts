// The licenses the datasets are under, by the SPDX id (or LicenseRef) their
// sources' source.json give: a name to show, in English and Japanese, and
// the terms to link. The catalog lists them per dataset (`licenses`), and the
// landing page and /attribution show them from there. The URLs are those of
// sources/*/source.json `license_url`, except 公共データ利用規約's, the
// Digital Agency's page for the license itself rather than one source's.

/** A license's name to show, in English and Japanese, and its terms. */
export interface LicenseTerms {
  name: string;
  name_ja: string;
  url: string | null;
}

/** A license a dataset is under, as the catalog lists it. */
export interface License extends LicenseTerms {
  id: string;
}

export const LICENSES: Record<string, LicenseTerms> = {
  "CC0-1.0": { name: "CC0 1.0", name_ja: "CC0 1.0", url: "https://creativecommons.org/publicdomain/zero/1.0/" },
  "CC-BY-4.0": { name: "CC BY 4.0", name_ja: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/" },
  "Apache-2.0": { name: "Apache 2.0", name_ja: "Apache 2.0", url: "https://www.apache.org/licenses/LICENSE-2.0" },
  "ODbL-1.0": { name: "ODbL 1.0", name_ja: "ODbL 1.0", url: "https://opendatacommons.org/licenses/odbl/1-0/" },
  "CDLA-Permissive-2.0": { name: "CDLA Permissive 2.0", name_ja: "CDLA Permissive 2.0", url: "https://cdla.dev/permissive-2-0/" },
  "LicenseRef-JP-PDL-1.0": {
    name: "Public Data License 1.0", name_ja: "公共データ利用規約 1.0",
    url: "https://www.digital.go.jp/resources/open_data/public_data_license_v1.0",
  },
  "LicenseRef-JP-GSToU-2.0": { name: "Gov. Standard Terms 2.0", name_ja: "政府標準利用規約 2.0", url: "https://www.e-stat.go.jp/terms-of-use" },
  "LicenseRef-JP-JapanPost-ZipCode": {
    name: "Japan Post's terms", name_ja: "日本郵便の利用条件", url: "https://www.post.japanpost.jp/zipcode/dl/readme.html",
  },
};

/** A dataset's licenses, each once, from its files' SPDX expressions
 * ("AND" between those it combines), with their names and terms. */
export function licensesOf(expressions: string[]): License[] {
  const ids = [...new Set(expressions.flatMap((l) => l.split(" AND ")).map((l) => l.trim()).filter(Boolean))];
  return ids.map((id) => ({ id, ...(LICENSES[id] ?? { name: id, name_ja: id, url: null }) }));
}
