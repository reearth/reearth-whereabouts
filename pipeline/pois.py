"""POI indexes: shops, stations, landmarks, kept apart from the place names.

A POI index (`"payload": "poi"` in its definition) is built here instead of
by build.py's place-name path. It reads the same intermediate records, but:

- one file per country (`"shard": "country"`), each with that country as its
  region, and its own manifest, so that place-name completion never fills
  with convenience stores and the two are versioned apart;
- a prior made from what a POI source has (confidence, category, brand), as
  places have no population or name counts to rank by (`rank`);
- records with the same name within about 100 m are one (`dedupe_key`);
- a chain's branch filed as a mall earns no landmark bonus (`Chains`), and a
  landmark's misplaced copy, far from where another source (GeoNames) has a
  feature of its name, is lowered (`misplaced_copies`);
- the payload adds category, city and the record's attribution codes, which
  say which of the source's datasets a result came from, so that a response
  carries the credits of the records it returns (docs/datasets.md, "POI
  indexes");
- with `"near"`, a second file per country whose terms are a name keyed by
  the geohash cell the POI is in, `xn76u:セブン-イレブン 渋谷店`, so that a
  reader completes what was typed within the cells around a point (`near_key`,
  docs/datasets.md, "The near index"), and the manifest lists the coarse
  cells it has POIs in (`cover`), so that a reader skips it far from them;
- with `"exclude_names"`, records named as an ATM or a parcel locker under
  another category are left out, as exclude_categories leaves out those
  filed as one (`NAMED_KINDS`);
- with `"stations"`, a source of a country's railway stations (国土数値情報
  N02) is indexed beside the others as landmarks ranked by ridership, and
  is where another source's station records are checked against: one near
  a station of its name is that station again and is left out, one far from
  every station of its name is a misplaced copy (`Stations`);
- with `"facilities"`, sources of a country's schools and public offices
  (国土数値情報 P29 and P05) are indexed under Overture's categories for
  them (`as_facility`), and another source's record of the same name near
  one of them is that facility again and is left out (`Facilities`);
- with `"supplements"`, sources that add what the others lack (厚生労働省's
  restaurant permits): a record of one is left out where another source has
  a place of its name within 300 m (`Supplements`), and indexed under the
  category its kind maps to (`as_supplement`) otherwise.

The corpus line:

    names ⇥ display ⇥ lon ⇥ lat ⇥ (empty) ⇥ rank ⇥ id ⇥ labels ⇥ category ⇥ city ⇥ codes ⇥ lines ⇥ wikidata

`lines` (from pois-v6) is a station's lines, U+001F between them, each its
name and its operator with U+001E between: `山手線␞東日本旅客鉄道␟京王線␞京王電鉄`.
`wikidata` (from pois-v7) is the record's Wikidata item id, `Q183536`, or
empty (policy.wikidata); only GeoNames records have one.

The first seven columns are the places' (population is empty), so the
Worker's completion code reads them unchanged, except the id: from pois-v2 a
`<source>:<uuid>` id is written compact (`compact_id`), the UUID's 16 bytes
in unpadded base64url, 22 characters instead of the 52 of
`overture-places:2ded953a-e9cd-45a3-b7fe-f87ca5dfe288`. The file's metadata
says what to put back in front (`id_prefix=overture-places:`), and the Worker
answers with the id written out (packages/whereabouts/src/complete.ts, `expandId`). An id with a
colon in it is written out already, as every id was in pois-v1.
"""

import base64
import datetime
import json
import math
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

import formats
import geohash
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
    "bus_station", "town_hall", "library", "onsen", "hot_springs", "mountain", "beach", "lake", "river",
    "waterfall", "island", "botanical_garden", "movie_theater", "theatre_venue", "event_venue",
    "visitor_center", "lighthouse", "garden",
}
# Businesses with no place to visit by name (companies, contractors),
# parking lots (named by block: 三井のリパーク alone is 30,000) and records
# with no category rank below shops.
LOW = {"services_and_business", "parking"}
TIER = {"landmark": 1.0, "facility": 0.5, "low": -0.25, "unknown": -0.25}
BRAND = 0.25
# A station's ridership (`importance.ridership`, people a day, from a
# stations source; 国土数値情報 S12): RIDERSHIP for every factor of ten above
# RIDERSHIP_FROM, on top of STATION_CONFIDENCE. 新宿駅 (2.7 million) is
# 2,243, 札幌駅 (172,084) 2,124, 上野駅 (529,457) 2,172; 上野幌駅 (4,516)
# 1,965 and a station with no number 1,900, among Overture's landmarks of good
# confidence (東京タワー 1,990, 上野の森美術館 1,994) rather than above them.
# Lines were tried first and say little of a station's size: 札幌駅 is one
# line in N02 (the subway's is さっぽろ), and with confidence below 1 it was
# not in the first 15 for `札幌`; at 1 every station of one line came before
# every landmark (`上野`: 上野幌駅 and 上野目駅 before 上野の森美術館).
RIDERSHIP = 0.1
RIDERSHIP_FROM = 1000
STATION_CONFIDENCE = 0.9

# Datasets, by attribution code, whose category earns the landmark and
# facility bonus by itself. Measured in release 2026-09-23.1 (docs/datasets.md,
# "Category trust"): of the records each dataset puts in those tiers, the
# name ends in a word of the category (駅, 空港, 美術館, ホテル...) for 62% of
# Meta's landmarks and 56% of Foursquare's, and those that do not are mostly
# real places with other names (高野カナート, SoLaDo原宿); for 9% of
# Microsoft's, whose landmarks are mostly showrooms, ATM booths and shops in
# a mall (タカラスタンダード 福井ショールーム, Starbucks as shopping_mall). Of
# AllThePlaces' facilities, most `library` records are companies and
# universities. Any other dataset's record gets the bonus only when its name
# agrees with the category (`name_agrees`).
CATEGORY_TRUSTED = {"m", "f", "n", "e", "c", "w"}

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
    "river": "川 河 江 river",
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

# Misplaced copies (docs/datasets.md, "Misplaced copies"). Meta has a famous
# landmark's name at places where people checked in to it: 仙台駅 at 13
# points, the best-confidence one (0.96) in さいたま市, 新大阪駅 in 長岡京市,
# 羽田空港 in 川越市 and 岡山市. Confidence cannot tell such a copy from the
# place, so the place is found in another source: a GeoNames feature of the
# same name (an anchor) says where the landmark is. A landmark record of
# that name within CONFIRM_KM of an anchor is the place; one more than
# COPY_KM from every anchor and from every record so confirmed is a copy,
# when there are at least MIN_COPIES of them for the name. A name copied
# once is left alone: about a sixth of the measured lone copies were real
# namesakes GeoNames does not have (永山駅 in 多摩市, 荒井駅 in 仙台市,
# 御厨駅 in 磐田市). A name GeoNames does not have is left alone too. A copy
# is lowered, not dropped, so that a record wrongly taken for one still
# completes when typed in full.
CONFIRM_KM = 3
# A loosely named record (loose_station_names) is the station only nearer:
# 鞍手駅 (国鉄), 3 km from N02's, is the old one.
LOOSE_KM = 1.0
COPY_KM = 5
MIN_COPIES = 2
STATION_NODES = {"train_station", "metro_station"}
STATION_FEATURES = {"S.RSTN", "S.RSTNQ", "S.MTRO", "S.STNM"}
# Landmarks that are many places by one name: a university's campuses, a
# chain's malls and department stores, a hall's venues.
COPY_SKIP = {"college_university", "shopping_mall", "department_store", "exhibition_and_trade_fair_venue"}
_ANCHOR_FOLD = str.maketrans({"ヶ": "ケ", "ヵ": "カ"})
_STATION_TAIL = re.compile(r"(?:駅|站|えき|ステーション|station|sta\.|eki)$")

# Chains (docs/datasets.md, "Chains"). A chain's branch is not a landmark,
# even where a dataset files it as a mall (ユニクロ 原宿, セブンーイレブン
# 博多区博多駅前3丁目站). Which brands are chains comes from the records'
# brand field, not from a list of names: a brand on CHAIN_MIN records or
# more, most of them shops or restaurants (CHAIN_ROOTS). The name a chain's
# branches are written with is the longest prefix at least half of its
# records' names share (ユニクロ for the brand Uniqlo), so a branch without
# the brand field is found by its name (Chains.branch). A chain with at least CHAIN_STORES
# of its records malls or department stores (イオン) runs malls; one of
# its records named with no branch marker (イオンモール常滑) is a mall and
# keeps the bonus.
CHAIN_MIN = 20
CHAIN_ROOTS = {"shopping", "food_and_drink"}
CHAIN_STORES = 0.1
CHAIN_PREFIX_MIN = 3
# A prefix that is a company's legal form, not a chain's name.
_LEGAL = ("株式会社", "有限会社", "合同会社", "(株)")
_BRANCH = re.compile(r"(?:店|支店|号店|売場|売り場|ショップ|store|shop)(?:$|[\s(（])")
_CHAIN_FOLD_DROP = set(" \t　-‐‑–—―ーｰ・·")


# Records named as what exclude_categories leaves out, under another category
# (docs/datasets.md, "Named exclusions"). Microsoft files a convenience
# store's ATM booth as the store (セブン銀行ATM セブン-イレブン 渋谷中央街店
# 共同出張所, a convenience_store), and Meta a parcel locker as the shop it
# stands in (Pudoステーション ウエルシア 名古屋代官町店, a pharmacy). Matched
# on the name folded (NFKC, case). An ATM: a 共同出張所 (a bank's ATM booth
# shared with a shop) or キャッシュコーナー, or ATM as a word in a name with a
# word for a bank, a branch or a corner (ATM Kurume Quán, a restaurant, and
# 日本ATMヒューマン・ソリューション, a company, have none). A parcel locker:
# the networks' names.
_ATM_WORD = re.compile(r"(?<![a-z])atm(?![a-z])")
_ATM_COMPANY = re.compile(r"銀行|バンク|bank|郵便局|ゆうちょ|イーネット|e-net|出張所|支店|コーナー|corner|(?<![a-z])ja(?![a-z])")
_LOCKER = re.compile(r"pudo\s*ステーション|amazon\s*(?:ロッカー|locker)|楽天\s*box|宅配便?ロッカー|はこぽす")
NAMED_KINDS = {
    "atm": lambda n: ("共同出張所" in n or "キャッシュコーナー" in n
                      or bool(_ATM_WORD.search(n) and _ATM_COMPANY.search(n))),
    "package_locker": lambda n: bool(_LOCKER.search(n)),
}


def named_kind(name, kinds):
    """The first of `kinds` (NAMED_KINDS) the name says the record is, or
    None."""
    folded = unicodedata.normalize("NFKC", name).casefold()
    return next((k for k in kinds if NAMED_KINDS[k](folded)), None)


def category_path(record):
    return record.get("category_path") or ([record["category"]] if record.get("category") else [])


def tier_node(record):
    """(tier, the category node that put the record in it): the deepest node
    of the category path in LANDMARK, else in FACILITY; or (tier, None)."""
    path = category_path(record)
    if not path:
        return "unknown", None
    # A facilities source's record it names a landmark (as_facility).
    if record.get("landmark"):
        return "landmark", path[-1]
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


def tier_bonus(record, code, chains=None, copy=False):
    """The tier's share of the prior, and why: the landmark and facility
    bonus needs a category the record's dataset is trusted for, or a name
    that agrees with it, and a name that is not a shop's. A landmark that is
    a chain's branch (`chains`, a Chains) earns none, and one that is a
    misplaced copy (`copy`, from misplaced_copies) is lowered as a low
    record is. Low and unknown records are lowered whatever their dataset."""
    t, node = tier_node(record)
    if t not in ("landmark", "facility"):
        return TIER.get(t, 0.0), t
    name = head(record["name"])
    if shop_name(name, record, node):
        return 0.0, f"{t}, named as a shop"
    if not (set(code or "") & CATEGORY_TRUSTED or name_agrees(name, node)):
        return 0.0, f"{t}, category alone"
    if t == "landmark" and chains is not None and chains.branch(record, node):
        return 0.0, f"{t}, a chain's branch"
    if copy:
        return TIER["low"], f"{t}, misplaced copy"
    return TIER[t], t


def rank(record, code=None, chains=None, copy=False):
    """The prior: confidence (0 to 1), plus 1 for a landmark (stations,
    airports, museums, malls...), 0.5 for a facility (parks, hotels,
    hospitals, temples...) where the category is to be trusted (tier_bonus),
    0.25 for a brand Wikidata knows (a chain), and 0.25 less for a business
    with nothing to visit or no category, or a landmark's misplaced copy;
    and 0.1 for every factor of ten of a station's ridership above 1,000 a
    day (RIDERSHIP); times 1,000. A station at 0.7 confidence (1,700)
    outranks a chain store at 0.99 (1,240), which outranks an unbranded shop at 0.99 (990). `code`
    is the record's attribution codes (`codes`); `chains` and `copy` as for
    tier_bonus."""
    score = record.get("confidence", 0.5)
    score += tier_bonus(record, code, chains, copy)[0]
    if (record.get("brand") or {}).get("wikidata"):
        score += BRAND
    riders = (record.get("importance") or {}).get("ridership")
    if riders:
        score += RIDERSHIP * max(0.0, math.log10(riders / RIDERSHIP_FROM))
    return max(0, int(round(1000 * score)))


def chain_fold(s):
    """A name as chains compare it: NFKC, case, and no spaces, dashes or
    middle dots, which branches write every way (セブン-イレブン,
    セブンーイレブン, セブンイレブン)."""
    return "".join(c for c in unicodedata.normalize("NFKC", s).casefold() if c not in _CHAIN_FOLD_DROP)


MALL_WORDS = tuple(dict.fromkeys(chain_fold(w) for w in HEADS["shopping_mall"].split()))


class Chains:
    """Chains, from the brand field of every record kept (`add`, then
    `finish`)."""

    def __init__(self):
        self._stats = {}  # brand: [records, malls and department stores, shops and restaurants, Counter of names]
        self.chains = {}  # brand: (records, runs malls)
        self.prefixes = {}  # folded prefix: brand

    def add(self, record):
        brand = (record.get("brand") or {}).get("name")
        if not brand:
            return
        s = self._stats.get(brand)
        if s is None:
            s = self._stats[brand] = [0, 0, 0, Counter()]
        path = category_path(record)
        s[0] += 1
        s[1] += bool(set(path) & STORES)
        s[2] += bool(path and path[0] in CHAIN_ROOTS)
        s[3][chain_fold(record["name"])[:16]] += 1

    def finish(self):
        for brand, (n, stores, retail, names) in self._stats.items():
            if n < CHAIN_MIN or retail * 2 < n:
                continue
            self.chains[brand] = (n, stores >= CHAIN_STORES * n)
            prefix = None
            for length in range(16, CHAIN_PREFIX_MIN - 1, -1):
                top = Counter()
                for name, c in names.items():
                    if len(name) >= length:
                        top[name[:length]] += c
                if top:
                    p, c = top.most_common(1)[0]
                    if c * 2 >= n:
                        prefix = p
                        break
            if prefix and not prefix.startswith(_LEGAL):
                other = self.prefixes.get(prefix)
                if other is None or self.chains[other][0] < n:
                    self.prefixes[prefix] = brand
        self._stats = None
        return self

    def of(self, record):
        """(brand, the rest of the name after the chain's prefix) of the
        chain a record's name starts with; else (brand, None) when its brand
        field names a chain; else None."""
        folded = chain_fold(record["name"])
        for length in range(min(len(folded), 16), CHAIN_PREFIX_MIN - 1, -1):
            b = self.prefixes.get(folded[:length])
            if b:
                return b, folded[length:]
        brand = (record.get("brand") or {}).get("name")
        if brand in self.chains:
            return brand, None
        return None

    def branch(self, record, node):
        """Whether a mall or department store record is a chain's branch:
        named as one (…店, …ショップ, … store) and a chain's by its name or
        its brand field, or named after a chain that does not run malls and
        not named as a mall (ニトリモール宮崎 is one, ユニクロ 原宿 is not). A
        record of a chain by its brand field alone is a branch only when
        named as one: on a mall the field is often a tenant's (アトレ川崎
        under Lush, 飯田橋メトロピア under Uniqlo)."""
        if node not in STORES:
            return False
        found = self.of(record)
        if found is None:
            return False
        brand, rest = found
        if _BRANCH.search(head(record["name"])):
            return True
        if rest is None or self.chains[brand][1]:
            return False
        return not any(w in rest for w in MALL_WORDS)


def anchor_key(name, station):
    """A name as anchors are matched: NFKC, case, ヶ as ケ, no spaces, dots
    or hyphens, no leading JR; a station's without its 駅 (站, Station, Eki),
    and marked as a station's. A trailing part in parentheses is kept, so
    that 川崎駅 (秋田県), a namesake Wikipedia's title tells apart, is not
    川崎駅."""
    s = unicodedata.normalize("NFKC", name).casefold().translate(_ANCHOR_FOLD)
    s = "".join(c for c in s if not c.isspace() and c not in "・·-‐")
    if s.startswith("jr"):
        s = s[2:]
    if station:
        s = _STATION_TAIL.sub("", s)
        return "駅:" + s if s else None
    return s or None


def km(lat1, lon1, lat2, lon2):
    la1, lo1, la2, lo2 = map(math.radians, (lat1, lon1, lat2, lon2))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 12742 * math.asin(math.sqrt(min(1.0, h)))


def read_anchors(path, countries, languages):
    """{(country, anchor_key): [(lat, lon)]} of a GeoNames records file's
    features in `countries` other than populated places and administrative
    divisions, by their current names with no language, in English or in
    the country's language (`languages`), transliterations aside."""
    import gzip  # noqa: PLC0415
    anchors = {}
    needles = [f'"country":"{c}"' for c in countries]
    with gzip.open(path, "rt", encoding="utf-8") as f:
        for line in f:
            if not any(n in line for n in needles):
                continue
            g = json.loads(line)
            category = g.get("category", "")
            if g.get("country") not in countries or not category or category[0] in "PA":
                continue
            station = category in STATION_FEATURES
            langs = {None, "en", languages.get(g["country"])}
            keys = set()
            for n in g["names"]:
                if policy.current(n) and not n.get("transliterated") and n.get("lang") in langs:
                    k = anchor_key(n["name"], station)
                    if k:
                        keys.add(k)
            for k in keys:
                anchors.setdefault((g["country"], k), []).append((g["lat"], g["lon"]))
    return anchors


def misplaced_copies(candidates, anchors):
    """The ids among `candidates`, (id, country, anchor_key, lat, lon) of
    landmark records, that are misplaced copies (CONFIRM_KM, COPY_KM,
    MIN_COPIES), and how many names had them."""
    groups = {}
    for c in candidates:
        groups.setdefault((c[1], c[2]), []).append(c)
    copies, names = set(), 0
    for key, group in groups.items():
        points = anchors.get(key)
        if not points:
            continue
        confirmed, far = [], []
        for c in group:
            d = min(km(c[3], c[4], lat, lon) for lat, lon in points)
            if d <= CONFIRM_KM:
                confirmed.append(c)
            elif d > COPY_KM:
                far.append(c)
        far = [c for c in far if all(km(c[3], c[4], o[3], o[4]) > COPY_KM for o in confirmed)]
        if len(far) >= MIN_COPIES:
            copies.update(c[0] for c in far)
            names += 1
    return copies, names


# A stations source's records, as the index sees them: railway stations of
# the Overture taxonomy, so that the tiers, the payload's category and the
# Worker treat them as any station, at STATION_CONFIDENCE.
STATION_CATEGORY = "train_station"
STATION_PATH = ["travel_and_transportation", "ground_transport_facility_or_service", "rail_facility_or_service",
                "train_station"]


# Operators N02 puts in front of a station's name, where another operator's
# station shares the rest of it (京王永山 beside 小田急永山, 京成八幡 near 本八幡).
# Not old provinces (会津, 土佐, 伊豆): 会津坂本 is not 坂本. JR is dropped by
# anchor_key already.
OPERATOR_PREFIXES = ("京成", "京急", "京王", "小田急", "東武", "西武", "相鉄", "東急", "近鉄", "京阪", "阪急", "阪神",
                     "南海", "山陽", "神鉄", "名鉄", "西鉄", "嵐電", "地下鉄")


def as_station(record):
    """A stations source's record as the index sees it, and named without
    its operator too (OPERATOR_PREFIXES): 京王永山駅 is found by 永山駅, as
    Overture's record of it was, which Stations leaves out. Its short
    names (新宿, without 駅) are left out: a prefix of 新宿駅 finds it as well,
    and as names they are exact matches for words (公園 for 公園駅, 800 km
    from a reader in 東京 asking for parks near them)."""
    names = [n for n in record["names"] if not n.get("short")]
    have = {n["name"] for n in names}
    for n in list(names):
        if n.get("lang") != "ja":
            continue
        for prefix in OPERATOR_PREFIXES:
            rest = n["name"][len(prefix):]
            if n["name"].startswith(prefix) and _STATION_TAIL.sub("", rest) and rest not in have:
                names.append({**n, "name": rest})
                have.add(rest)
    return {**record, "names": names, "category": STATION_CATEGORY, "category_path": STATION_PATH,
            "confidence": STATION_CONFIDENCE}


class Stations:
    """A country's railway stations from a source that has every one of them
    (`"stations"`; 国土数値情報 N02), by station name as anchors are matched
    (anchor_key). Another source's station record (a train or metro station
    by its category) of a name the stations have is:

    - within CONFIRM_KM of one of them, that station again (`same`), and left
      out: Overture's 新宿駅 records beside N02's;
    - more than COPY_KM from all of them, a misplaced copy (`copy`), lowered
      as one found by GeoNames is, however many there are: N02 has the
      namesakes GeoNames lacks (荒井駅 in 仙台市), which kept a lone copy
      from being acted on;
    - in between, left alone.

    A name the stations do not have (新大阪駅 20番線ホーム, 渋谷駅 ハチ公口) is
    left to the anchors.

    A station named with its operator in front (京王永山, 小田急永山, 京成八幡,
    近鉄郡山; OPERATOR_PREFIXES) is also known without it, since that is how
    other sources name it: Overture's 永山駅 in 多摩市 is 京王永山 and 小田急永山,
    not a copy of 旭川市's 永山."""

    def __init__(self, records):
        self.points = {}
        for r in records:
            # The record's names, its operator-less ones among them (as_station).
            keys = {anchor_key(n["name"], True) for n in r["names"]}
            for k in keys - {None}:
                self.points.setdefault((r["country"], k), []).append((r["lat"], r["lon"]))

    def check(self, record):
        """None, "same" or "copy", for a record of another source."""
        if tier_node(record)[1] not in STATION_NODES:
            return None
        country = record.get("country")
        k = anchor_key(record["name"], True)
        points = self.points.get((country, k)) if k else None
        if points:
            d = min(km(record["lat"], record["lon"], lat, lon) for lat, lon in points)
            if d <= CONFIRM_KM:
                return "same"
            if d > COPY_KM:
                return "copy"
            return None
        # A name the stations have only once dressed up (loose_station_names)
        # is the station again when it is near, and nothing otherwise: so
        # loose a match lowers nothing as a copy.
        for loose in loose_station_names(record["name"]):
            points = self.points.get((country, anchor_key(loose, True)))
            if points and min(km(record["lat"], record["lon"], lat, lon) for lat, lon in points) <= LOOSE_KM:
                return "same"
        return None


# How other sources dress a station's name (Overture's, from OpenStreetMap
# and Meta): 志津駅 (Shizu Sta.) (KS32), 門田屋敷停留場, 県庁前電停, 富山車站,
# 丸ノ内線 新宿駅 (M08), 南郷7丁目駅 (Nango 7-chome Sta.) T14, 阪急桜井駅.
_LOOSE_NOTES = re.compile(r"(?:\s*(?:[(（][^()（）]*[)）]|[A-Z]{1,2}\d{1,3}))+$")
_LOOSE_TAIL = re.compile(r"(?:停留場|停留所|電停|車站)$")
_LOOSE_LINE = re.compile(r"^\S*(?:線|鉄道|電鉄|地下鉄)\s+(?=\S)")
# A note naming a railway is a closed one's station, as Wikipedia titles
# them: 飾磨駅 (国鉄), 児島駅 (下津井電鉄), 秦野駅 (湘南軌道).
_LOOSE_OLD = re.compile(r"国鉄|鉄道|電鉄|軌道")


def loose_station_names(name):
    """A station's name without the notes and line other sources put around
    it, ending in 駅, and then without an operator in front too, as far as
    there was something to take off; tried in that order, since 名鉄名古屋駅
    is a station of its own. None for a closed railway's (_LOOSE_OLD). Only
    what is around the name goes: 溝の口駅 西口 and 上野駅11番線ホーム are an
    exit and a platform, not the station."""
    notes = _LOOSE_NOTES.search(name.strip())
    if notes and _LOOSE_OLD.search(notes.group()):
        return []
    s = _LOOSE_NOTES.sub("", name.strip())
    s = _LOOSE_LINE.sub("", s)
    s = _LOOSE_TAIL.sub("駅", s)
    out = [s] if s != name else []
    for prefix in OPERATOR_PREFIXES:
        if s.startswith(prefix) and len(s) > len(prefix) + 1:
            out.append(s[len(prefix):])
            break
    return [x for x in out if _STATION_TAIL.search(x.casefold())]


# A facilities source's categories (its own codes, as its normalize writes
# them) as the Overture taxonomy nodes the tiers are of, with their paths:
# a university is a landmark and a town hall a facility, as Overture's are.
_SCHOOL = ["education", "place_of_learning", "school"]
_SPECIALTY = ["education", "place_of_learning", "specialty_school"]
_COLLEGE = ["education", "place_of_learning", "college_university"]
_TOWN_HALL = ["community_and_government", "government_office", "town_hall"]
_COMMUNITY = ["community_and_government", "social_or_community_service", "community_center"]
_LAND = ["geographic_entities", "land_feature"]
_WATER = ["geographic_entities", "water_feature"]
FACILITY_KINDS = {
    "P29-16001": _SCHOOL + ["elementary_school"],    # 小学校
    "P29-16002": _SCHOOL + ["middle_school"],        # 中学校
    "P29-16003": _SCHOOL,                            # 中等教育学校
    "P29-16004": _SCHOOL + ["high_school"],          # 高等学校
    "P29-16005": _COLLEGE,                           # 高等専門学校
    "P29-16006": _COLLEGE,                           # 短期大学
    "P29-16007": _COLLEGE,                           # 大学
    "P29-16011": _SCHOOL + ["preschool"],            # 幼稚園
    "P29-16012": _SCHOOL,                            # 特別支援学校
    "P29-16013": _SCHOOL + ["preschool"],            # 幼保連携型認定こども園
    "P29-16014": _SCHOOL,                            # 義務教育学校
    "P29-16015": _SPECIALTY,                         # 各種学校
    "P29-16016": _SPECIALTY + ["vocational_and_technical_school"],  # 専修学校
    "S.AIRP": ["travel_and_transportation", "air_transport_facility_or_service", "airport"],  # GeoNames' airports
    # GeoNames' natural features (NATURAL_FEATURES), as Overture's nodes for them.
    "T.MT": _LAND + ["mountain"],                    # 山
    "T.PK": _LAND + ["mountain"],                    # 峰
    "T.VLC": _LAND + ["mountain"],                   # 火山
    "T.HLL": _LAND + ["mountain"],                   # 丘、低い山
    "T.MTS": _LAND + ["mountain"],                   # 連峰
    "T.PLAT": _LAND + ["mountain"],                  # 高原
    "T.PASS": _LAND + ["mountain"],                  # 峠
    "T.ISL": _LAND + ["island"],                     # 島
    "T.ISLS": _LAND + ["island"],                    # 諸島
    "T.BCH": _LAND + ["beach"],                      # 浜
    "H.STM": _WATER + ["river"],                     # 川
    "H.LK": _WATER + ["lake"],                       # 湖
    "H.LKS": _WATER + ["lake"],                      # 湖群
    "H.PND": _WATER + ["lake"],                      # 池
    "H.RSV": _WATER + ["lake"],                      # 貯水池
    "H.LGN": _WATER + ["lake"],                      # 潟
    "H.FLLS": _WATER + ["waterfall"],                # 滝
    "H.SPNT": _WATER + ["hot_springs"],              # 温泉
    "P05-1": _TOWN_HALL,                             # 本庁
    "P05-2": _TOWN_HALL,                             # 支所・出張所・連絡所
    "P05-3": ["community_and_government", "government_office"],     # その他の行政サービス施設
    "P05-4": _COMMUNITY,                             # 公立公民館
    "P05-5": _COMMUNITY,                             # 集会施設
}
# Kinds of a facilities source that are landmarks, whatever their Overture
# node's tier: a city's, ward's, town's or village's own office (本庁), the
# place 札幌市役所 means, against a facility at 1,400 that a misfiled landmark
# of its name (札幌市役所観光文化局スポーツ部東区体育館 as an amusement park,
# Overture 2026-11-18.0) kept from coming first as an exact match.
FACILITY_LANDMARKS = {"P05-1"}
# GeoNames' mountains, rivers, lakes, islands, waterfalls, hot springs and
# beaches, landmarks too: the places 富士山, 利根川 and 琵琶湖 mean. Overture
# has them as Meta's pages, a mountain at 0.5 below a museum and scattered
# (富士山 at 30 points, the summit's at 0.39 confidence, others in 渋谷区 and
# 大阪市), so that 富士山 typed in full found the radar dome museum and the
# station first and no mountain at all. A feature with no Japanese name
# (Tone Gawa alone) is left out: Japan's POIs are found by Japanese names.
NATURAL_FEATURES = {code for code, path in FACILITY_KINDS.items() if path[0] == "geographic_entities"}
FACILITY_LANDMARKS |= NATURAL_FEATURES
# How well known a natural feature is, for namesakes to come in that order:
# its Wikipedia articles, as Wikidata counts them (`importance.sitelinks`,
# sources/wikidata-geonames). GeoNames has 高尾山 at nine places, and 東京's
# came after five others: they were one rank, in file order. The confidence
# goes from NATURAL_CONFIDENCE (no article) up NATURAL_FAME for every
# factor of ten of articles, to NATURAL_CONFIDENCE_MAX: 高尾山 in 八王子市
# (23 articles) at 0.85 and a namesake with one at 0.77
# (docs/datasets.md, "Natural features").
NATURAL_CONFIDENCE = 0.75
NATURAL_FAME = 0.07
NATURAL_CONFIDENCE_MAX = 0.95
_JA = re.compile(r"[\u3040-\u30ff\u4e00-\u9fff]")
# As sure of a facility as of a station (STATION_CONFIDENCE): the authority
# that lists it says it is there.
FACILITY_CONFIDENCE = 0.9
# Another source's record of a facility's name within this is that facility.
FACILITY_KM = 1.0
# Kinds whose every place a facilities source has, so that a record of one's
# name far from all of them is a misplaced copy, lowered as a station's is:
# airports (GeoNames has Japan's 133). Not schools or halls, whose names
# repeat from town to town in places a source may lack.
FACILITY_COPIES = {"airport"}


def as_facility(record):
    """A facilities source's record as the index sees it, under the
    Overture category its code maps to (FACILITY_KINDS)."""
    path = FACILITY_KINDS.get(record.get("category"))
    if path is None:
        sys.exit(f"{record['id']}: no Overture category for {record.get('category')!r} (FACILITY_KINDS)")
    out = {**record, "category": path[-1], "category_path": path, "confidence": FACILITY_CONFIDENCE}
    if record.get("category") in FACILITY_LANDMARKS:
        out["landmark"] = True
    if record.get("category") in NATURAL_FEATURES:
        links = (record.get("importance") or {}).get("sitelinks", 0)
        out["confidence"] = min(NATURAL_CONFIDENCE_MAX, NATURAL_CONFIDENCE + NATURAL_FAME * math.log10(1 + links))
    if record.get("category") in NATURAL_FEATURES and not any(
            n.get("lang") == "ja" and _JA.search(n["name"]) for n in [{"name": record["name"], "lang": "ja"}, *record["names"]]):
        out["unnamed"] = True
    # GeoNames names a Japanese airport in English (Tokyo International
    # Airport); it is shown by its first Japanese name in kanji or kana
    # (東京国際空港), and found by all of them (羽田空港).
    if not _JA.search(record["name"]):
        ja = next((n["name"] for n in record["names"] if n.get("lang") == "ja" and _JA.search(n["name"])), None)
        if ja:
            out["name"] = ja
    # An international airport is also called without 国際: 成田国際空港 is
    # 成田空港 and 関西国際空港 関西空港.
    if path[-1] == "airport":
        have = {n["name"] for n in record["names"]}
        short = [{"name": n["name"].replace("国際空港", "空港"), "lang": "ja"} for n in record["names"]
                 if n.get("lang") == "ja" and n["name"].endswith("国際空港") and n["name"].replace("国際空港", "空港") not in have]
        out["names"] = record["names"] + short
    return out


class Facilities:
    """A country's schools and offices from sources that list them all
    (`"facilities"`; 国土数値情報 P29 and P05), by their names as `dedupe_key`
    folds them. Another source's record of one of their names within FACILITY_KM of
    one of them, whatever its category, is that facility again: Overture has
    a school as a school, a preschool or a community centre, and its point
    is often the gate or the office across the road."""

    def __init__(self, records):
        self.points = {}
        # The names of the kinds whose every place the facilities have
        # (FACILITY_COPIES), for a record far from all of them to be a copy.
        self.complete = set()
        # The names of natural features (NATURAL_FEATURES): a record of one
        # far from all of them that is no natural feature itself is a copy
        # (Meta's 華厳の滝, a historic site in 日光市's town 10 km from the
        # falls, which came first as the name shown). One that is a natural
        # feature is not: GeoNames lacks namesakes (高尾山 in 徳島県).
        self.natural = set()
        for r in records:
            # Every name: Overture's 麻布小学校 is P29's 港区立麻布小学校.
            for name in {fold(n["name"]) for n in r["names"]}:
                self.points.setdefault((r["country"], name), []).append((r["lat"], r["lon"]))
                if r.get("category") in FACILITY_COPIES:
                    self.complete.add((r["country"], name))
                if r["category_path"][0] == "geographic_entities":
                    self.natural.add((r["country"], name))

    def check(self, record):
        """None, "same" or "copy", for a record of another source: "copy"
        only for a name of a kind the facilities have every one of, more
        than COPY_KM from all of them (成田空港 filed in 千歳市)."""
        key = (record.get("country"), fold(record["name"]))
        points = self.points.get(key)
        if not points:
            return None
        d = min(km(record["lat"], record["lon"], lat, lon) for lat, lon in points)
        if d <= FACILITY_KM:
            return "same"
        if d > COPY_KM and key in self.complete:
            return "copy"
        if d > COPY_KM and key in self.natural and category_path(record)[:1] != ["geographic_entities"]:
            return "copy"
        return None


# A supplements source's kinds (厚生労働省's 業態, free text each
# municipality writes its own way: 居酒屋, 一般食堂A, 味噌らーめん店(飲食店)),
# by the first pattern that matches, as Overture's nodes; a restaurant
# otherwise. None of them is in a tier.
_BAR = ["food_and_drink", "alcoholic_beverage_venue", "bar"]
SUPPLEMENT_KINDS = [
    (re.compile(r"居酒屋|酒場|焼鳥|やきとり|焼き鳥"), _BAR + ["sake_bar"]),
    (re.compile(r"スナック|バー|パブ|ラウンジ|クラブ"), _BAR),
    (re.compile(r"カフェ|喫茶|珈琲|コーヒー"), ["food_and_drink", "casual_eatery", "cafe"]),
    (re.compile(r"ラーメン|らーめん|拉麺|そば|蕎麦|うどん|寿司|すし|鮨|焼肉|和食|定食|天ぷら|とんかつ|割烹|料亭"),
     ["food_and_drink", "restaurant", "asian_restaurant", "east_asian_restaurant", "japanese_restaurant"]),
]
SUPPLEMENT_DEFAULT = ["food_and_drink", "restaurant"]
# A permit says the place is open as of the data's month, but nothing of
# how well known it is: below a station's or a facility's 0.9.
SUPPLEMENT_CONFIDENCE = 0.85
# Another source's place of a supplement's name within this is the same
# place (a measurement on 2026-10's permits: of those Overture has, the
# median is 10 m and nine in ten are within 98 m).
SUPPLEMENT_KM = 0.3
# A name inside another's counts as the same from this many characters:
# 炉ばた is not 炉ばた 大将, while 田所商店 関内店 is 麺場 田所商店 関内店.
SUPPLEMENT_CONTAINS = 3


def as_supplement(record):
    """A supplements source's record as the index sees it, under the
    Overture category its kind maps to (SUPPLEMENT_KINDS)."""
    kind = (record.get("category") or "").partition(":")[2]
    path = next((p for rx, p in SUPPLEMENT_KINDS if rx.search(kind)), SUPPLEMENT_DEFAULT)
    return {**record, "category": path[-1], "category_path": path, "confidence": SUPPLEMENT_CONFIDENCE}


def _supplement_fold(name):
    s = fold(name)
    for w in _LEGAL:
        s = s.replace(fold(w), "")
    return "".join(c for c in s if c not in _CHAIN_FOLD_DROP and c not in "()（）「」『』【】[]")


class Supplements:
    """The names of the other sources' places, by cell of 0.005°, for a
    supplements source's record to be left out where one is the same place
    (SUPPLEMENT_KM): the same name, folded without legal forms and
    punctuation, or one inside the other (SUPPLEMENT_CONTAINS)."""

    CELL = 200

    def __init__(self):
        self.cells = {}

    def add(self, record):
        k = (int(record["lat"] * self.CELL), int(record["lon"] * self.CELL))
        self.cells.setdefault(k, []).append((_supplement_fold(record["name"]), record["lat"], record["lon"]))

    def check(self, record):
        name = _supplement_fold(record["name"])
        if len(name) < 2:
            return False
        y, x = int(record["lat"] * self.CELL), int(record["lon"] * self.CELL)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for other, lat, lon in self.cells.get((y + dy, x + dx), ()):
                    if not other:
                        continue
                    same = other == name or (min(len(other), len(name)) >= SUPPLEMENT_CONTAINS
                                             and (other in name or name in other))
                    if same and km(record["lat"], record["lon"], lat, lon) <= SUPPLEMENT_KM:
                        return True
        return False


def lines_column(record):
    return "\x1f".join(f"{policy.clean(x['name'])}\x1e{policy.clean(x['operator'])}" for x in record.get("lines", []))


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


# Unicode's White_Space, which name-list collapses (TOKENIZERS.md). Not
# str.split(): Python also splits on U+001C to U+001F, which are not.
_WHITE_SPACE = re.compile("[\t\n\x0b\x0c\r \x85\xa0  -     　]+")
# Between the cell and the name in a near term. ASCII, so that NFKC and
# lowercasing leave it and the cell alone, and not a space, which the
# tokenizer would fold with a space the name starts with.
NEAR_SEPARATOR = ":"
# The cells a near file's area is listed by in the manifest (`cover`): of 3
# characters (156 by 156 km at the equator), 66 for Japan's POIs, a few
# hundred bytes; of 4 they would be 979. The Worker skips a near file when
# none of the cells it would look in around a point is within one of them
# (packages/whereabouts/src/complete.ts, nearCovers), so the list only has to tell Japan from
# Seoul or Paris, not from the sea off its coast.
COVER_PRECISION = 3


def name_list(name):
    """A name as the name-list tokenizer normalizes it (TOKENIZERS.md):
    NFKC, the default lowercase mapping, White_Space runs as one space,
    stripped. What mokuji.js's nameList does to a query."""
    return _WHITE_SPACE.sub(" ", unicodedata.normalize("NFKC", name).lower()).strip(" ")


def near_key(cell, name):
    """A near index's term for a name in a cell: `xn76u:セブン-イレブン 渋谷店`.
    The name is normalized first, so that the tokenizer, which normalizes the
    whole term again, finds nothing to change, and the Worker builds the same
    key from a query as `<cell>:` + the query normalized (packages/whereabouts/src/complete.ts). None
    for a name that normalizes to nothing."""
    key = name_list(name)
    return f"{cell}{NEAR_SEPARATOR}{key}" if key else None


def dedupe_key(record):
    """Same name, folded, in the same cell of 0.001° (about 110 m by 90 m in
    Japan). Two records of one place across a cell boundary are not caught."""
    return (fold(record["name"]), round(record["lat"] * 1000), round(record["lon"] * 1000))


def codes(record, datasets):
    """The record's attribution codes, from its sources' datasets, in the
    order the source lists them (N02, S12, N03 for a station: `njg`), which
    is the order a reader credits them in; None if one is a dataset the
    source does not list, so that no record is published without the
    credit its license asks for."""
    out = set()
    for s in record.get("sources", []):
        d = datasets.get(s["dataset"])
        if d is None or d["license"] != s["license"]:
            return None
        out.add(d["code"])
    order = list(dict.fromkeys(d["code"] for d in datasets.values()))
    return "".join(sorted(out, key=order.index))


# A name's tail from where a word may start, for completing from the middle
# of a name (docs/datasets.md, "Names from the middle"): after a space, and
# where the script changes, since Japanese runs words together and the
# change from kanji to kana or kana to katakana is where one often begins
# (東京たらこスパゲティ 渋谷店: たらこスパゲティ 渋谷店, スパゲティ 渋谷店,
# 渋谷店). Not inside a run of one script: 渚西保育所 is not found by
# 西保育所, which would take bigrams. A tail starts with a letter and has
# at least SUFFIX_MIN characters, not a digit first (渋谷1丁目店 is not
# 1丁目店); a name gives at most SUFFIX_MAX, the longest first. They go to
# the near index too, so 近くのたらこ finds the shop.
SUFFIX_MIN = 2
SUFFIX_MAX = 6


def _script(c):
    o = ord(c)
    if 0x3041 <= o <= 0x309F:
        return "hiragana"
    if 0x30A1 <= o <= 0x30FA or c == "ー":
        return "katakana"
    if 0x4E00 <= o <= 0x9FFF or 0x3400 <= o <= 0x4DBF or c in "々〆ヶ":
        return "han"
    if c.isalnum():
        return "latin" if c.isascii() else "other"
    return None


def name_suffixes(name):
    """The tails of a name a reader may start typing it from (above)."""
    s = unicodedata.normalize("NFKC", name)
    out = []
    prev = None
    for i, c in enumerate(s):
        cur = _script(c)
        if i and cur is not None and cur != prev and not c.isdigit() and len(s) - i >= SUFFIX_MIN:
            tail = s[i:].strip()
            if len(tail) >= SUFFIX_MIN and tail not in out:
                out.append(tail)
        prev = cur
    return out[:SUFFIX_MAX]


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
    if definition["shard"] != "country":
        sys.exit("a POI index has one file per country (\"shard\": \"country\")")
    # Each source's datasets by name, and every code once across sources, so
    # that a code in the payload names one credit.
    datasets_of = {}
    code_owner = {}
    for s in sources:
        if not s.get("datasets"):
            sys.exit(f"{s['id']}: a POI index's sources list their datasets with codes (source.json datasets)")
        datasets_of[s["id"]] = {d["dataset"]: d for d in s["datasets"]}
        for d in s["datasets"]:
            if code_owner.setdefault(d["code"], s["id"]) != s["id"]:
                sys.exit(f"code {d['code']} is both {code_owner[d['code']]}'s and {s['id']}'s")
    datasets = {(s, name): d for s, ds in datasets_of.items() for name, d in ds.items()}
    station_source = definition.get("stations")
    if station_source and station_source not in datasets_of:
        sys.exit(f"stations: {station_source} is not one of the index's sources")
    facility_sources = set(definition.get("facilities", []))
    # Sources read for some of their categories alone (GeoNames' airports).
    source_categories = {sid: set(cats) for sid, cats in definition.get("source_categories", {}).items()}
    if unknown := facility_sources - datasets_of.keys():
        sys.exit(f"facilities: {sorted(unknown)} not among the index's sources")
    # Sources of names alone, and the source whose records they name
    # (Wikidata's Japanese names for GeoNames' features): read before the
    # rest, added to those records by id, and credited on them.
    name_sources = definition.get("names", {})
    if unknown := (set(name_sources) | set(name_sources.values())) - datasets_of.keys():
        sys.exit(f"names: {sorted(unknown)} not among the index's sources")
    supplement_sources = definition.get("supplements", [])
    if unknown := set(supplement_sources) - datasets_of.keys():
        sys.exit(f"supplements: {sorted(unknown)} not among the index's sources")
    # Last, so that pass 1 has every other source's names when it reaches them.
    if supplement_sources and [s["id"] for s in sources][-len(supplement_sources):] != supplement_sources:
        sys.exit("supplements: list them last among the sources, in the same order")
    # Sources whose records are kept over another's of the same name nearby.
    authorities = facility_sources | ({station_source} if station_source else set())
    wanted = set(definition.get("countries", []))
    min_conf = definition.get("min_confidence", 0)
    exclude = set(definition.get("exclude_categories", []))
    exclude_named = definition.get("exclude_names", [])
    if unknown := set(exclude_named) - NAMED_KINDS.keys():
        sys.exit(f"exclude_names: no names known for {sorted(unknown)}")
    dedupe = definition.get("dedupe", False)
    languages = {"JP": "ja"}  # a country's first language, for policy.split_names
    build_params = definition.get("build", {})
    records_paths = {s["id"]: work / s["id"] / "records.ndjson.gz" for s in sources}
    # Ids are written compact (compact_id) when the definition asks: the
    # first source's, whose ids are UUIDs; the others' have a colon and are
    # written out.
    id_prefix = f"{sources[0]['id']}:" if definition.get("compact_ids") else None
    counts = Counter()

    # The names each names source gives, by the id of the record it names.
    added_names = {}
    for nsid, target in name_sources.items():
        code = next(iter(datasets_of[nsid].values()))["code"]
        for r in read_records(records_paths[nsid]):
            added_names.setdefault(target, {})[r["id"]] = (r["names"], r.get("importance"), code)

    def named(sid, record):
        """The record with the names a names source gives it (the ones it
        lacks), and that source's code under `named_by`, and the importance
        it gives (Wikipedia articles), credited or not: a count is no name."""
        extra = added_names.get(sid, {}).get(record["id"])
        if not extra:
            return record
        names, importance, code = extra
        if importance:
            record = {**record, "importance": {**(record.get("importance") or {}), **importance}}
        have = {n["name"] for n in record["names"]}
        new = [n for n in names if n["name"] not in have]
        if not new:
            return record
        counts[f"names added: {sid}"] += 1
        return {**record, "names": record["names"] + new, "named_by": record.get("named_by", "") + code}

    def all_records():
        """(source id, record) of every source in turn, a stations or
        facilities source's records as the index sees them (as_station,
        as_facility)."""
        for s in sources:
            if s["id"] in name_sources:
                continue
            turn = (as_station if s["id"] == station_source else as_facility if s["id"] in facility_sources
                    else as_supplement if s["id"] in supplement_sources else None)
            only = source_categories.get(s["id"])
            for record in read_records(records_paths[s["id"]]):
                if only is not None and record.get("category") not in only:
                    continue
                record = named(s["id"], record)
                if record["id"] in found_cities:
                    record = {**record, "address": found_cities[record["id"]]}
                yield s["id"], (turn(record) if turn else record)

    # Facilities with no municipality (GeoNames' airports) are given the one
    # their point is in, by a stations source's municipal areas (`"cities"`:
    # 国土数値情報 N03 through sources/jp-ksj-n02/normalize.py, which places the
    # stations so), and credited for it.
    found_cities = {}
    city_code = None
    if (cities := definition.get("cities")) and facility_sources:
        import importlib.util  # noqa: PLC0415
        csid, cds = cities["source"], cities["dataset"]
        city_code = datasets_of[csid][cds]["code"]
        spec = importlib.util.spec_from_file_location("cities_normalize", ROOT / "sources" / csid / "normalize.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        need = {}
        for sid in sorted(facility_sources):
            only = source_categories.get(sid)
            for r in read_records(records_paths[sid]):
                if (only is None or r.get("category") in only) and (not wanted or r.get("country") in wanted) \
                        and not (r.get("address") or {}).get("locality"):
                    need[r["id"]] = [(r["lon"], r["lat"])]
        if need:
            places, _ = mod.municipalities(work / csid, need)
            found_cities = {k: {"region": v[0], "locality": v[1]} for k, v in places.items()}
        print(f"cities ({csid} {cds}): {len(found_cities)} of {len(need)} facilities with none", file=sys.stderr)

    def record_codes(sid, record):
        # A source of one dataset whose records name none (GeoNames) is credited by it.
        if not record.get("sources") and len(datasets_of[sid]) == 1:
            d = next(iter(datasets_of[sid].values()))
            code = d["code"]
        else:
            code = codes(record, datasets_of[sid])
        if code is not None and record["id"] in found_cities and city_code not in code:
            code += city_code
        if code is not None and record.get("named_by"):
            code += "".join(c for c in record["named_by"] if c not in code)
        return code

    def kept(record):
        if wanted and record.get("country") not in wanted:
            counts["dropped: country"] += 1
            return False
        if record.get("unnamed"):
            counts["dropped: no Japanese name"] += 1
            return False
        if record.get("confidence", 1) < min_conf:
            counts["dropped: confidence"] += 1
            return False
        path = set(record.get("category_path") or ([record["category"]] if record.get("category") else []))
        if path & exclude:
            counts["dropped: category"] += 1
            return False
        if exclude_named and (k := named_kind(record["name"], exclude_named)):
            counts[f"dropped: named as {k}"] += 1
            return False
        return True

    # The stations, read first: pass 1 checks other sources' stations
    # against them.
    stations = None
    if station_source:
        stations = Stations(as_station(r) for r in read_records(records_paths[station_source]) if kept(as_station(r)))
    facilities = None
    if facility_sources:
        facilities = Facilities(as_facility(named(sid, r)) for sid in sorted(facility_sources)
                                for r in read_records(records_paths[sid])
                                if (sid not in source_categories or r.get("category") in source_categories[sid])
                                and kept(as_facility(named(sid, r))))
    station_checks = {}
    # The other sources' names, filled in pass 1 before the supplements,
    # which come last, are checked against them.
    supplements = Supplements() if supplement_sources else None

    # Pass 1: the best record of every name and cell, the chains, and the
    # landmarks that may be misplaced copies.
    best = {}
    chains = Chains() if definition.get("chains") else None
    anchor_sources = definition.get("anchors", [])
    candidates = []
    for seq, (sid, record) in enumerate(all_records()):
        if not kept(record):
            continue
        if stations is not None and sid != station_source and (check := stations.check(record)):
            station_checks[seq] = check
            if check == "same":
                continue
        if supplements is not None:
            if sid in supplement_sources:
                if supplements.check(record):
                    station_checks[seq] = "supplement"
                    continue
            else:
                supplements.add(record)
        if facilities is not None and sid not in authorities and (fcheck := facilities.check(record)):
            if fcheck == "same":
                station_checks[seq] = "facility"
                continue
            station_checks[seq] = "copy"
        code = record_codes(sid, record)
        if dedupe:
            key = hash(dedupe_key(record))
            # A station of the stations source is kept over any other
            # record of its name in its cell, whatever their ranks: Overture
            # files 陶磁資料館南駅, a Linimo station, as a museum, at 1,959
            # against the station's 1,900.
            # So is a facility of a facilities source.
            r = (sid in authorities, rank(record, code))
            if key not in best or r > best[key][0]:
                best[key] = (r, seq)
        if chains is not None:
            chains.add(record)
        if anchor_sources and seq not in station_checks:
            t, node = tier_node(record)
            if t == "landmark" and node not in COPY_SKIP and tier_bonus(record, code)[0] == TIER["landmark"]:
                k = anchor_key(record["name"], node in STATION_NODES)
                if k:
                    candidates.append((seq, record["country"], k, record["lat"], record["lon"]))
    counts.clear()
    if chains is not None:
        chains.finish()
        counts["chains"] = len(chains.chains)
        counts["chains running malls"] = sum(1 for _, malls in chains.chains.values() if malls)
    copies = {seq for seq, check in station_checks.items() if check == "copy"}
    if station_source:
        counts[f"station records of other sources near one of {station_source}"] = sum(
            1 for c in station_checks.values() if c == "same")
        counts[f"misplaced copies ({station_source})"] = len(copies)
    if facility_sources:
        counts["records of other sources named as a facility near it"] = sum(
            1 for c in station_checks.values() if c == "facility")
    if supplements is not None:
        supplements = None  # what pass 1 needed of it, freed
    anchor_files = []
    for a in anchor_sources:
        path = work / a / "records.ndjson.gz"
        anchors = read_anchors(path, wanted or {c for _, c, *_ in candidates}, languages)
        found, names = misplaced_copies(candidates, anchors)
        copies |= found
        counts[f"names with misplaced copies ({a})"] = names
        anchor_files.append({"source": a, "file": f"{a}/records.ndjson.gz", "sha256": sha256(path), "bytes": path.stat().st_size,
                             "fetch": json.loads((work / a / "fetch.lock.json").read_text()),
                             "anchors": len(anchors)})
    t_pass1 = time.time() - t0
    print(f"pass 1 ({t_pass1:.0f} s): {len(copies)} misplaced copies, "
          f"{len(chains.chains) if chains else 0} chains", file=sys.stderr)

    files = {}
    docs = Counter()
    # The near index: the same documents, each name keyed by the cell of
    # every precision asked for, numbered by the coarsest cell, then rank.
    # Within a term (one cell's names) documents stay in rank order, so a
    # completion list is still a prefix's best; and the documents of a cell
    # are neighbours, so the payload of one cell's results shares blocks.
    near = definition.get("near")
    precisions = sorted(near["precisions"]) if near else []
    near_files = {}
    near_terms = Counter()
    # The area a near file covers, as the cells of COVER_PRECISION its POIs
    # are in, listed in the manifest for a reader to skip the file around a
    # point it has nothing near (COVER_PRECISION).
    cover_precision = near.get("cover_precision", COVER_PRECISION) if near else None
    if near and cover_precision > precisions[0]:
        sys.exit("near: cover_precision must be no finer than the coarsest of the precisions")
    near_cover = {}
    for seq, (sid, record) in enumerate(all_records()):
        counts["records"] += 1
        counts[f"records: {sid}"] += 1
        if not kept(record):
            continue
        if station_checks.get(seq) == "same":
            counts[f"dropped: the same station as one of {station_source}"] += 1
            continue
        if station_checks.get(seq) == "facility":
            counts["dropped: the same facility as one of the facilities sources"] += 1
            continue
        if station_checks.get(seq) == "supplement":
            counts["dropped: a supplement another source has"] += 1
            continue
        if dedupe and best[hash(dedupe_key(record))][1] != seq:
            counts["dropped: same name within a cell"] += 1
            continue
        code = record_codes(sid, record)
        if code is None:
            counts["dropped: dataset not in source.json"] += 1
            continue
        country = record["country"]
        copy = seq in copies
        r = rank(record, code, chains, copy)
        labels = policy.labels(record)
        main, other = policy.split_names(record, languages.get(country))
        brand = policy.clean((record.get("brand") or {}).get("name", ""))
        if brand and brand not in main and brand not in other:
            other.append(brand)
        # Tails of the names, ranked as other names are, below the whole.
        have = set(main) | set(other)
        for n in list(main):
            for tail in name_suffixes(n):
                if tail not in have:
                    other.append(tail)
                    have.add(tail)
                    counts["names from the middle"] += 1
        tail = [policy.clean(record.get("category", "")), city(record), code, lines_column(record), policy.wikidata(record)]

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
        if precisions:
            if country not in near_files:
                near_files[country] = open(tsv_dir / f"{country}.near.tsv", "w", encoding="utf-8")
            cells = [geohash.encode(record["lat"], record["lon"], p) for p in precisions]
            for names, nr in ((main, r), (other, policy.other_rank(r))):
                keys = list(dict.fromkeys(k for c in cells for n in names if (k := near_key(c, n))))
                if not keys:
                    continue
                # Sort keys first (the coarsest cell, the rank), cut off
                # before mokuji build reads the line.
                near_files[country].write(f"{cells[0]}\t{nr}\t{doc(keys, nr)}")
                near_cover.setdefault(country, set()).add(cells[0][:cover_precision])
                docs[f"near-{country}"] += 1
                near_terms[country] += len(keys)
        counts["kept"] += 1
        counts[f"tier: {tier_bonus(record, code, chains, copy)[1] or 'shop or other'}"] += 1
        for c in code:
            counts[f"code: {c}"] += 1
        if labels:
            for part in labels.split("\x1f"):
                counts[f"places with a {part.split(':', 1)[0]} label"] += 1
        if city(record):
            counts["with a city"] += 1
        if record.get("lines"):
            counts["with lines"] += 1
    for f in [*files.values(), *near_files.values()]:
        f.close()
    t_read = time.time() - t0
    print(f"wrote corpora ({t_read:.0f} s): {dict(docs)}", file=sys.stderr)

    # What the passes kept goes before mokuji starts: the update runs on a
    # runner of 7.9 GB, where mokuji takes 5 GB and Python held 1.5 GB of
    # what it no longer needs, and a runner left swapping that hard was lost
    # (2026-11-24). glibc keeps freed memory unless asked to return it.
    best = chains = candidates = station_checks = stations = facilities = supplements = found_cities = None  # noqa: F841
    import gc  # noqa: PLC0415
    gc.collect()
    if sys.platform.startswith("linux"):
        import ctypes  # noqa: PLC0415
        try:
            ctypes.CDLL("libc.so.6").malloc_trim(0)
        except OSError:
            pass

    # Per-code credits travel in the file (SPEC.md §6 attrs) for a reader
    # that shows only the credits of the results it returns; the file's own
    # attribution is all of them, for a reader that does not.
    # Datasets that share a code share its credit (Overture's own entries).
    by_code = {}
    for d in datasets.values():
        if counts[f"code: {d['code']}"]:
            by_code.setdefault(d["code"], d)
    used_of = {sid: [d for d in ds.values() if counts[f"code: {d['code']}"]] for sid, ds in datasets_of.items()}
    # Overture's own credit first, then the datasets in the order the
    # sources list them, for the file's own attribution.
    by_code = dict(sorted(by_code.items(), key=lambda kv: kv[0] != "o"))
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
    t_main = time.time() - t0 - t_read

    for country in sorted(near_files):
        # By the coarsest cell, then rank, highest first; input order among
        # equals, which is the main file's order. The sort keys are cut off
        # on the way into mokuji build.
        src = tsv_dir / f"{country}.near.tsv"
        dst = src.with_suffix(".sorted.tsv")
        c_locale = {**os.environ, "LC_ALL": "C"}
        run(["sort", "-t", "\t", "-k1,1", "-k2,2nr", "-s", "-S", "1G", "-T", str(tsv_dir), "-o", str(dst), str(src)],
            env=c_locale)
        src.unlink()
        with open(dst, "rb") as f:
            cut = subprocess.Popen(["cut", "-f3-"], stdin=f, stdout=subprocess.PIPE, env=c_locale)
            proc = subprocess.Popen([
                binary, "build", "/dev/stdin", str(out / f"{country}.near.mokuji"),
                "--tokenizer", definition["tokenizer"], "--no-doc-lengths",
                "--docs-per-payload-block", str(near.get("docs_per_payload_block", 256)),
                "--completions", near.get("completions", "1024,16384,20"),
                "--license", license, "--attribution", attribution, *meta,
                "--meta", f"near_precisions={','.join(map(str, precisions))}",
                "--meta", f"near_separator={NEAR_SEPARATOR}",
            ], stdin=cut.stdout, stdout=subprocess.DEVNULL)
            cut.stdout.close()
            if proc.wait() or cut.wait():
                sys.exit(f"building {country}.near.mokuji failed")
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
    if near_files:
        # Listed apart from the segments, by country, as a places manifest
        # lists its country files: their documents are the segments' again,
        # and a reader completing a prefix must not see `xn76u:…` terms.
        m = json.loads(manifest.read_text())
        m["pois_near"] = {
            c: {"path": f"{c}.near.mokuji", "content_hash": f"sha2-256:{sha256(out / f'{c}.near.mokuji')}",
                "length": (out / f"{c}.near.mokuji").stat().st_size, "precisions": precisions,
                "cover": {"precision": cover_precision, "cells": sorted(near_cover.get(c, ()))}}
            for c in sorted(near_files)
        }
        manifest.write_text(json.dumps(m, indent=2) + "\n")
    if station_source:
        # Which records are the stations, for a reader that spreads them out
        # among the rest (packages/whereabouts/src/complete.ts, spreadStations; from pois-v6).
        m = json.loads(manifest.read_text())
        m["pois_stations"] = station_source
        manifest.write_text(json.dumps(m, indent=2) + "\n")
    manifest.write_text(json.dumps(formats.stamp(json.loads(manifest.read_text()), "pois"), indent=2) + "\n")

    (out / "sources").mkdir(exist_ok=True)
    record_files = []
    for s in sources:
        src = records_paths[s["id"]]
        dst = out / "sources" / f"{s['id']}.ndjson.gz"
        if dst.exists():
            dst.unlink()
        try:
            os.link(src.resolve(), dst)
        except OSError:
            import shutil  # noqa: PLC0415
            shutil.copyfile(src, dst)
        stats_path = work / s["id"] / "records.stats.json"
        normalize = json.loads(stats_path.read_text()) if stats_path.exists() else {}
        record_files.append({"source": s["id"], "file": f"sources/{dst.name}", "sha256": sha256(dst),
                             "bytes": dst.stat().st_size, "count": normalize.get("records", counts[f"records: {s['id']}"])})
    peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    peak_mb = peak / (1 << 20) if sys.platform == "darwin" else peak / 1024
    self_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    self_mb = self_mb / (1 << 20) if sys.platform == "darwin" else self_mb / 1024
    lock = {
        "index": definition["id"],
        "built_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "pipeline": git_state(ROOT),
        "mokuji": mokuji_info,
        "files": [f for s in sources for f in json.loads((work / s["id"] / "fetch.lock.json").read_text())],
        "records": record_files,
        # Read to find misplaced copies, not indexed: nothing of them is in the file.
        "anchors": anchor_files,
        "counts": dict(counts),
        "segments": {c: {"documents": docs[c], "bytes": (out / f"{c}.mokuji").stat().st_size} for c in countries},
    }
    if near_files:
        lock["near"] = {c: {"precisions": precisions, "documents": docs[f"near-{c}"], "terms": near_terms[c],
                            "cover": {"precision": cover_precision, "cells": len(near_cover.get(c, ()))},
                            "bytes": (out / f"{c}.near.mokuji").stat().st_size} for c in sorted(near_files)}
    (out / "sources.lock.json").write_text(json.dumps(lock, indent=2, ensure_ascii=False) + "\n")
    (out / "attribution.json").write_text(json.dumps([
        {**{k: s[k] for k in ("id", "name", "producer", "website", "license", "license_url", "attribution")},
         "datasets": [{k: d[k] for k in ("dataset", "code", "license", "attribution") if k in d} for d in used_of[s["id"]]]}
        for s in sources
    ], indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({
        "seconds": {"corpora": round(t_read), "sort_and_build": round(t_build), "near": round(t_build - t_main),
                    "total": round(time.time() - t0)},
        "peak_rss_mb": {"self": round(self_mb), "children": round(peak_mb)},
        "counts": dict(counts),
        "segments": lock["segments"],
        "near": lock.get("near"),
    }, indent=2, ensure_ascii=False), file=sys.stderr)
