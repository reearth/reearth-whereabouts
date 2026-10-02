"""POI indexes: shops, stations, landmarks, kept apart from the place names.

A POI index (`"payload": "poi"` in its definition) is built here instead of
by build.py's place-name path. It reads the same intermediate records, but:

- one file per country (`"shard": "country"`), each with that country as its
  region, and its own manifest, so that place-name completion never fills
  with convenience stores and the two are versioned apart;
- a prior made from what a POI source has (confidence, category, brand), as
  places have no population or name counts to rank by (`rank`);
- records with the same name within about 100 m are one (`dedupe_key`);
- the payload adds category, city and the record's attribution codes, which
  say which of the source's datasets a result came from, so that a response
  carries the credits of the records it returns (docs/datasets.md, "POI
  indexes").

The corpus line:

    names ⇥ display ⇥ lon ⇥ lat ⇥ (empty) ⇥ rank ⇥ id ⇥ labels ⇥ category ⇥ city ⇥ codes

The first seven columns are the places' (population is empty), so the
Worker's completion code reads them unchanged, except the id: from pois-v2 a
`<source>:<uuid>` id is written compact (`compact_id`), the UUID's 16 bytes
in unpadded base64url, 22 characters instead of the 52 of
`overture-places:2ded953a-e9cd-45a3-b7fe-f87ca5dfe288`. The file's metadata
says what to put back in front (`id_prefix=overture-places:`), and the Worker
answers with the id written out (src/complete.js, `expandId`). An id with a
colon in it is written out already, as every id was in pois-v1.
"""

import base64
import datetime
import json
import os
import pathlib
import re
import resource
import subprocess
import sys
import time
import unicodedata
import uuid
from collections import Counter

import policy

ROOT = pathlib.Path(__file__).resolve().parent.parent

# Category tiers, by Overture taxonomy node: a record is in a tier when its
# primary category or any of its ancestors is listed. Nodes are chosen so
# that no unwanted child inherits them (theatre_venue, not
# performing_arts_venue, whose children include karaoke).
LANDMARK = {
    "airport", "train_station", "metro_station", "stadium_arena", "museum", "zoo", "aquarium",
    "amusement_park", "castle", "observatory", "shopping_mall", "department_store",
    "college_university", "national_park", "exhibition_and_trade_fair_venue",
}
FACILITY = {
    "park", "hotel", "resort", "hospital", "place_of_worship", "historic_site", "memorial_site",
    "bus_station", "town_hall", "library", "onsen", "hot_springs", "mountain", "beach", "lake",
    "waterfall", "island", "botanical_garden", "movie_theater", "theatre_venue", "event_venue",
    "visitor_center", "lighthouse", "garden",
}
# Businesses with no place to visit by name (companies, contractors),
# parking lots (named by block: 三井のリパーク alone is 30,000) and records
# with no category rank below shops.
LOW = {"services_and_business", "parking"}
TIER = {"landmark": 1.0, "facility": 0.5, "low": -0.25, "unknown": -0.25}
BRAND = 0.25

# Datasets, by attribution code, whose category earns the landmark and
# facility bonus by itself. Measured in release 2026-09-23.1 (docs/datasets.md,
# "Category trust"): of the records each dataset puts in those tiers, the
# name ends in a word of the category (駅, 空港, 美術館, ホテル...) for 58% of
# Meta's landmarks and 57% of Foursquare's, and those that do not are mostly
# real places with other names (高野カナート, SoLaDo原宿); for 8% of
# Microsoft's, whose landmarks are mostly showrooms, ATM booths and shops in
# a mall (タカラスタンダード 福井ショールーム, Starbucks as shopping_mall). Of
# AllThePlaces' facilities, most `library` records are companies and
# universities. Any other dataset's record gets the bonus only when its name
# agrees with the category (`name_agrees`).
CATEGORY_TRUSTED = {"m", "f"}

# The words a name of each tier category ends in: Japanese puts the kind of
# place last (金沢21世紀美術館, 東京タワー, 大阪国際空港). Latin words match
# anywhere as a word, since English puts it first or last (Hotel Indigo
# Inuyama, Osaka International Airport).
HEADS = {
    "airport": "空港 飛行場 ターミナル airport terminal",
    "train_station": "駅 停留場 停留所 ステーション station sta.",
    "metro_station": "駅 station sta.",
    "stadium_arena": "スタジアム アリーナ 球場 競技場 体育館 ドーム 武道館 グラウンド グランド ホール センター stadium arena dome",
    "museum": "館 ミュージアム ギャラリー 資料室 museum gallery",
    "zoo": "動物園 サファリパーク 動物公園 牧場 zoo",
    "aquarium": "水族館 アクアリウム シーワールド 海遊館 aquarium",
    "amusement_park": "ランド パーク 遊園地 ワールド 村 land park world",
    "castle": "城 城跡 城址 castle",
    "observatory": "タワー 展望台 展望デッキ 展望室 天文台 テラス デッキ tower observatory",
    "shopping_mall": ("モール ショッピングセンター センター プラザ タウン ビル 館 アウトレット ヒルズ 商店街 地下街 街 市場 "
                      "スクエア テラス ガーデン ウォーク パーク シティ ゲート ステーション mall outlet plaza center centre "
                      "square town hills terrace walk"),
    "department_store": ("百貨店 デパート 高島屋 タカシマヤ 三越 伊勢丹 大丸 丸井 マルイ そごう 西武 阪急 阪神 東急 近鉄 松坂屋 "
                         "パルコ 松屋 鶴屋 天満屋 山形屋 井筒屋 藤崎 福屋 一畑 トキハ 岩田屋 東武 小田急 京王 京急 名鉄 遠鉄 "
                         "大和 さくら野 中三 department"),
    "college_university": "大学 大学院 学園 学院 カレッジ キャンパス 短期大学 専門学校 高専 学部 研究科 university college campus",
    "national_park": "国立公園 国定公園 公園 park",
    "exhibition_and_trade_fair_venue": "展示場 メッセ ビッグサイト 会館 ホール センター ドーム 会場 コンベンション hall center messe",
    "park": "公園 パーク 緑地 広場 ひろば 庭園 森 園 park garden",
    "hotel": ("ホテル 旅館 イン 宿 荘 館 リゾート ホステル ゲストハウス ペンション 民宿 亭 閣 ロッジ ステイ ヴィラ "
              "hotel inn resort hostel lodge suites villa stay"),
    "resort": "リゾート ホテル 旅館 温泉 荘 村 ランド ヴィラ コテージ キャンプ場 館 resort hotel inn villa",
    "hospital": "病院 医療センター センター 医院 クリニック 診療所 hospital clinic",
    "place_of_worship": ("神社 寺 宮 院 教会 社 堂 稲荷 八幡 天神 大師 不動 観音 地蔵 大社 権現 明神 霊園 廟 祠 庵 "
                         "チャペル shrine temple church chapel mosque"),
    "historic_site": "跡 址 碑 史跡 遺跡 城 墓 塚 古墳 門 邸 屋敷 館 家 蔵 橋 陣屋 宿 historic ruins monument",
    "memorial_site": "碑 記念碑 慰霊碑 墓 塚 像 跡 memorial monument",
    "bus_station": "バスターミナル ターミナル バス停 停留所 停 駅 乗り場 のりば 営業所 bus terminal station",
    "town_hall": "役場 役所 市役所 区役所 庁舎 庁 支所 出張所 hall office",
    "library": "図書館 図書室 文庫 ライブラリー library",
    "onsen": "温泉 湯 スパ 銭湯 浴場 風呂 onsen spa",
    "hot_springs": "温泉 湯 スパ 銭湯 浴場 風呂 onsen spa",
    "mountain": "山 岳 峰 峠 丘 高原 mt. mount",
    "beach": "浜 海岸 ビーチ 海水浴場 渚 浦 磯 岬 beach",
    "lake": "湖 池 沼 ダム 潟 lake pond",
    "waterfall": "滝 falls waterfall",
    "island": "島 嶋 island",
    "botanical_garden": "植物園 ガーデン 園 庭園 garden",
    "movie_theater": "シネマ 映画館 劇場 シアター 座 cinema theater theatre cinemas",
    "theatre_venue": "劇場 シアター 座 ホール 会館 演芸場 能楽堂 theater theatre hall",
    "event_venue": ("ホール 会館 会場 センター プラザ ドーム アリーナ スタジオ ハウス ガーデン テラス ルーム ステージ 館 "
                    "式場 迎賓館 チャペル hall center studio house garden room stage"),
    "visitor_center": "ビジターセンター 案内所 観光案内所 インフォメーション センター 道の駅 館 visitor center information",
    "lighthouse": "灯台 lighthouse",
    "garden": "庭園 園 ガーデン 庭 garden",
}
_HEADS = {
    node: (tuple(w for w in words.split() if not w.isascii()),
           re.compile(r"\b(?:" + "|".join(re.escape(w) for w in words.split() if w.isascii()) + r")(?:\b|$)"))
    for node, words in HEADS.items()
}
# A name that is a shop's says so whatever the category: a branch (`…店`,
# 福岡空港店, 東山動物園店) unless the category is a store, or a word for food
# and drink (ラーメン大学城北キャンパス, a restaurant; スターバックス コーヒー
# 葛西臨海公園店) unless it is a museum (ラーメン博物館). From every dataset.
EATERY = re.compile(
    r"ラーメン|らーめん|拉麺|中華そば|蕎麦|うどん|寿司|鮨|焼肉|焼き肉|居酒屋|食堂|レストラン|カフェ|珈琲|コーヒー|喫茶|"
    r"スターバックス|マクドナルド|バーガー|ピザ|ベーカリー|製麺|酒場|ダイニング|キッチン|弁当|定食|"
    r"\b(?:restaurant|cafe|café|coffee|starbucks|burger|pizza|bakery|dining|kitchen)\b")
STORES = {"department_store", "shopping_mall"}
_TRAILING = re.compile(r"\s*[(\[<（【［〈][^()\[\]<>（）【】［］〈〉]*[)\]>）】］〉]\s*$")


def category_path(record):
    return record.get("category_path") or ([record["category"]] if record.get("category") else [])


def tier_node(record):
    """(tier, the category node that put the record in it): the deepest node
    of the category path in LANDMARK, else in FACILITY; or (tier, None)."""
    path = category_path(record)
    if not path:
        return "unknown", None
    for name, nodes in (("landmark", LANDMARK), ("facility", FACILITY)):
        hits = [n for n in path if n in nodes]
        if hits:
            return name, hits[-1]
    return ("low" if set(path) & LOW else None), None


def tier(record):
    return tier_node(record)[0]


def head(name):
    """The name folded (NFKC, case), without trailing parenthesized parts:
    `千綿食堂 （千綿駅）` is 千綿食堂."""
    s = unicodedata.normalize("NFKC", name).casefold().strip()
    while (m := _TRAILING.search(s)) and m.start() > 0:
        s = s[:m.start()]
    return s


def name_agrees(name, node):
    words, latin = _HEADS[node]
    return name.endswith(words) or bool(latin.search(name))


def shop_name(name, record, node):
    if name.endswith("店") and node not in STORES:
        return True
    return bool(EATERY.search(name)) and "museum" not in category_path(record)


def tier_bonus(record, code):
    """The tier's share of the prior, and why: the landmark and facility
    bonus needs a category the record's dataset is trusted for, or a name
    that agrees with it, and a name that is not a shop's. Low and unknown
    records are lowered whatever their dataset."""
    t, node = tier_node(record)
    if t not in ("landmark", "facility"):
        return TIER.get(t, 0.0), t
    name = head(record["name"])
    if shop_name(name, record, node):
        return 0.0, f"{t}, named as a shop"
    if set(code or "") & CATEGORY_TRUSTED or name_agrees(name, node):
        return TIER[t], t
    return 0.0, f"{t}, category alone"


def rank(record, code=None):
    """The prior: confidence (0 to 1), plus 1 for a landmark (stations,
    airports, museums, malls...), 0.5 for a facility (parks, hotels,
    hospitals, temples...) where the category is to be trusted (tier_bonus),
    0.25 for a brand Wikidata knows (a chain), and 0.25 less for a business
    with nothing to visit or no category; times 1,000. A station at 0.7
    confidence (1,700) outranks a chain store at 0.99 (1,240), which
    outranks an unbranded shop at 0.99 (990). `code` is the record's
    attribution codes (`codes`)."""
    score = record.get("confidence", 0.5)
    score += tier_bonus(record, code)[0]
    if (record.get("brand") or {}).get("wikidata"):
        score += BRAND
    return max(0, int(round(1000 * score)))


def compact_id(record_id, prefix):
    """`<prefix><uuid>` as the UUID's bytes in unpadded base64url (RFC 4648
    §5): 22 characters, none of them a tab, U+001F or a colon. Anything else
    is kept as it is."""
    if prefix and record_id.startswith(prefix):
        rest = record_id[len(prefix):]
        try:
            u = uuid.UUID(rest)
        except ValueError:
            return record_id
        if str(u) == rest:
            return base64.urlsafe_b64encode(u.bytes).rstrip(b"=").decode("ascii")
    return record_id


def fold(s):
    s = unicodedata.normalize("NFKC", s).casefold()
    return "".join(s.split())


def dedupe_key(record):
    """Same name, folded, in the same cell of 0.001° (about 110 m by 90 m in
    Japan). Two records of one place across a cell boundary are not caught."""
    return (fold(record["name"]), round(record["lat"] * 1000), round(record["lon"] * 1000))


def codes(record, datasets):
    """The record's attribution codes, sorted, from its sources' datasets;
    None if one is a dataset the source does not list, so that no record is
    published without the credit its license asks for."""
    out = set()
    for s in record.get("sources", []):
        d = datasets.get(s["dataset"])
        if d is None or d["license"] != s["license"]:
            return None
        out.add(d["code"])
    return "".join(sorted(out))


def city(record):
    a = record.get("address") or {}
    return policy.clean(a.get("locality") or a.get("region") or "")


def run(cmd, **kw):
    subprocess.run(cmd, check=True, **kw)


def build(definition, args, binary, mokuji_info, sources):
    from build import coord, git_state, read_records, sha256  # noqa: PLC0415 - build imports this module

    t0 = time.time()
    work = pathlib.Path(args.work)
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    tsv_dir = work / "build" / definition["id"]
    tsv_dir.mkdir(parents=True, exist_ok=True)
    if definition["shard"] != "country" or len(sources) != 1:
        sys.exit("a POI index has one source and one file per country (\"shard\": \"country\")")
    source = sources[0]
    datasets = {d["dataset"]: d for d in source["datasets"]}
    wanted = set(definition.get("countries", []))
    min_conf = definition.get("min_confidence", 0)
    exclude = set(definition.get("exclude_categories", []))
    dedupe = definition.get("dedupe", False)
    languages = {"JP": "ja"}  # a country's first language, for policy.split_names
    build_params = definition.get("build", {})
    records_path = work / source["id"] / "records.ndjson.gz"
    # Ids are written compact (compact_id) when the definition asks.
    id_prefix = f"{source['id']}:" if definition.get("compact_ids") else None
    counts = Counter()

    def kept(record):
        if wanted and record.get("country") not in wanted:
            counts["dropped: country"] += 1
            return False
        if record.get("confidence", 1) < min_conf:
            counts["dropped: confidence"] += 1
            return False
        path = set(record.get("category_path") or ([record["category"]] if record.get("category") else []))
        if path & exclude:
            counts["dropped: category"] += 1
            return False
        return True

    # Pass 1: the best record of every name and cell.
    best = {}
    if dedupe:
        for seq, record in enumerate(read_records(records_path)):
            if not kept(record):
                continue
            key = hash(dedupe_key(record))
            r = rank(record, codes(record, datasets))
            if key not in best or r > best[key][0]:
                best[key] = (r, seq)
        counts.clear()

    files = {}
    docs = Counter()
    for seq, record in enumerate(read_records(records_path)):
        counts["records"] += 1
        if not kept(record):
            continue
        if dedupe and best[hash(dedupe_key(record))][1] != seq:
            counts["dropped: same name within a cell"] += 1
            continue
        code = codes(record, datasets)
        if code is None:
            counts["dropped: dataset not in source.json"] += 1
            continue
        country = record["country"]
        r = rank(record, code)
        labels = policy.labels(record)
        main, other = policy.split_names(record, languages.get(country))
        brand = policy.clean((record.get("brand") or {}).get("name", ""))
        if brand and brand not in main and brand not in other:
            other.append(brand)
        tail = [policy.clean(record.get("category", "")), city(record), code]

        def doc(names, r):
            return "\t".join([
                "\x1f".join(names), policy.clean(record["name"]), coord(record["lon"]), coord(record["lat"]),
                "", str(r), compact_id(record["id"], id_prefix), labels, *tail,
            ]) + "\n"

        if country not in files:
            files[country] = open(tsv_dir / f"{country}.tsv", "w", encoding="utf-8")
        files[country].write(doc(main, r))
        docs[country] += 1
        if other:
            files[country].write(doc(other, policy.other_rank(r)))
            docs[country] += 1
            counts["documents for other names"] += 1
        counts["kept"] += 1
        counts[f"tier: {tier_bonus(record, code)[1] or 'shop or other'}"] += 1
        for c in code:
            counts[f"code: {c}"] += 1
        if labels:
            for part in labels.split("\x1f"):
                counts[f"places with a {part.split(':', 1)[0]} label"] += 1
        if city(record):
            counts["with a city"] += 1
    for f in files.values():
        f.close()
    t_read = time.time() - t0
    print(f"wrote corpora ({t_read:.0f} s): {dict(docs)}", file=sys.stderr)

    # Per-code credits travel in the file (SPEC.md §6 attrs) for a reader
    # that shows only the credits of the results it returns; the file's own
    # attribution is all of them, for a reader that does not.
    # Datasets that share a code share its credit (Overture's own entries).
    by_code = {}
    for d in datasets.values():
        if counts[f"code: {d['code']}"]:
            by_code.setdefault(d["code"], d)
    # Overture's own credit first, as the Worker gives it.
    by_code = dict(sorted(by_code.items(), key=lambda kv: (kv[0] != "o", kv[0])))
    used = [d for d in datasets.values() if counts[f"code: {d['code']}"]]
    license = " AND ".join(sorted({d["license"] for d in by_code.values()}))
    attribution = "; ".join(dict.fromkeys(d["attribution"] for d in by_code.values()))
    meta = ["--meta", f"id_prefix={id_prefix}"] if id_prefix else []
    for c, d in by_code.items():
        meta += ["--meta", f"attribution.{c}={d['attribution']}", "--meta", f"license.{c}={d['license']}"]
        if d.get("notice"):
            meta += ["--meta", f"notice.{c}={d['notice']}"]

    for country in sorted(files):
        src = tsv_dir / f"{country}.tsv"
        dst = src.with_suffix(".sorted.tsv")
        run(["sort", "-t", "\t", "-k6,6nr", "-s", "-S", "1G", "-T", str(tsv_dir), "-o", str(dst), str(src)],
            env={**os.environ, "LC_ALL": "C"})
        src.unlink()
        run([
            binary, "build", str(dst), str(out / f"{country}.mokuji"),
            "--tokenizer", definition["tokenizer"], "--no-doc-lengths",
            "--docs-per-payload-block", str(build_params.get("docs_per_payload_block", 256)),
            "--completions", build_params.get("completions", "1024,16384,20"),
            "--license", license, "--attribution", attribution, *meta,
        ], stdout=subprocess.DEVNULL)
        if not args.keep_tsv:
            dst.unlink()
    t_build = time.time() - t0 - t_read

    manifest = out / "manifest.json"
    if manifest.exists():
        manifest.unlink()
    countries = sorted(files)
    run([binary, "manifest", "new", "manifest.json", *[f"{c}.mokuji" for c in countries]], cwd=out, stdout=subprocess.DEVNULL)
    for c in countries:
        run([binary, "manifest", "region", "manifest.json", f"{c}.mokuji", c], cwd=out, stdout=subprocess.DEVNULL)

    (out / "sources").mkdir(exist_ok=True)
    dst = out / "sources" / f"{source['id']}.ndjson.gz"
    if dst.exists():
        dst.unlink()
    try:
        os.link(records_path, dst)
    except OSError:
        import shutil  # noqa: PLC0415
        shutil.copyfile(records_path, dst)
    stats_path = work / source["id"] / "records.stats.json"
    normalize = json.loads(stats_path.read_text()) if stats_path.exists() else {}
    peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    peak_mb = peak / (1 << 20) if sys.platform == "darwin" else peak / 1024
    self_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    self_mb = self_mb / (1 << 20) if sys.platform == "darwin" else self_mb / 1024
    lock = {
        "index": definition["id"],
        "built_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "pipeline": git_state(ROOT),
        "mokuji": mokuji_info,
        "files": json.loads((work / source["id"] / "fetch.lock.json").read_text()),
        "records": [{"source": source["id"], "file": f"sources/{dst.name}", "sha256": sha256(dst),
                     "bytes": dst.stat().st_size, "count": normalize.get("records")}],
        "counts": dict(counts),
        "segments": {c: {"documents": docs[c], "bytes": (out / f"{c}.mokuji").stat().st_size} for c in countries},
    }
    (out / "sources.lock.json").write_text(json.dumps(lock, indent=2, ensure_ascii=False) + "\n")
    (out / "attribution.json").write_text(json.dumps([
        {**{k: source[k] for k in ("id", "name", "producer", "website", "license", "license_url", "attribution")},
         "datasets": [{k: d[k] for k in ("dataset", "code", "license", "attribution") if k in d} for d in used]}
    ], indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({
        "seconds": {"corpora": round(t_read), "sort_and_build": round(t_build), "total": round(time.time() - t0)},
        "peak_rss_mb": {"self": round(self_mb), "children": round(peak_mb)},
        "counts": dict(counts),
        "segments": lock["segments"],
    }, indent=2, ensure_ascii=False), file=sys.stderr)
