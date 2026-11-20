# 食品衛生申請等システム オープンデータ（食品等営業許可・届出一覧）、飲食店営業

Japan's restaurants as their permits list them: 厚生労働省's open data of
food business permits and notifications, a CSV per prefecture, 保健所設置市
and 特別区 (157 files, 416,537 permits of 飲食店営業 as of the end of October
2026), of the permits applied for through 食品衛生申請等システム whose
applicants agreed to their publication. `normalize` keeps 210,249
restaurants with a name and a point, and the POI index adds the ones no other
source has (docs/datasets.md, "Restaurants from permits").

## License, and how we decided it

**Decision (2026-11-21): we use the data under 公共データ利用規約（第1.0版）
(PDL1.0), which permits commercial use and redistribution with a credit, as
`LicenseRef-JP-PDL-1.0`, in the `permissive` family. We have not asked
厚生労働省; the reasons for reading the terms this way are below, with the
pages as they read that day. If 厚生労働省 says otherwise, this source comes
out of the index.**

### What the terms say

The site's terms (`https://i2fas.mhlw.go.jp/termsofuse.htm`, `LICENSE.pdf`,
printed 2026-11-21) have three parts: the system's terms of use (for those who
apply through it), the use of the site's content, and a disclaimer.

- Part 2, 「本サイトのコンテンツの利用について」 (page 6 of `LICENSE.pdf`):
  「本サイトで掲載・発信している情報（以下「コンテンツ」といいます。）の著作権は、
  特記されていない限り厚生労働省に帰属し、権利表記の記載がない限り
  「公共データ利用規約（第1.0版）」（PDL1.0）が適用されています。」 It then gives
  how to credit: 「出典：「食品衛生申請等システム」（厚生労働省）（当該ページのURL）」, and for
  content that is edited, 「上記出典とは別に、編集・加工等を行ったこと及びその主体を
  記載してください。」 and not to present it 「あたかも国又は府省等…が作成した
  未加工のままであるかのような態様で」, with the example
  「「食品衛生申請等システム」（厚生労働省）（当該ページのURL）を加工して作成」.
- Part 3, 「免責事項・著作権」, 2) 著作権について (page 7):
  「イ 本サイトで提供している記事、写真、イラスト等に関する著作権は、厚生労働省又は
  情報提供者に帰属します。」 and 「ウ 利用者は、これらの情報について営利目的での複製・
  頒布等、再利用しないことに同意するものとします。」

### Why we read 3.2)ウ as not covering the data

1. **Its object is イ's**: 「これらの情報」 are 「記事、写真、イラスト等」, the
   site's articles and images, of which 厚生労働省 *or the provider* may hold
   the copyright. The open data is content under part 2, whose terms are
   PDL1.0 「権利表記の記載がない限り」, and the CSVs carry no other notice.
2. **The site publishes the data as open data**: the list page
   (`DATASET.pdf`) calls the files オープンデータ, and the FAQ (`FAQ-OPEN-DATA.pdf`,
   「開示情報設定」とは？) points applicants to 総務省's page on what open data is.
   Open data in 総務省's sense allows commercial use; a data set published as
   open data under a no-commercial-use term would be a contradiction the
   site does not state.
3. **Others read it the same way**: 徳島県 republishes its file from the
   system, with the system named as its source and maker, under a CC BY
   badge (`https://opendata.pref.tokushima.lg.jp/dataset/4615.html`,
   `EVIDENCE-TOKUSHIMA.pdf`, printed 2026-11-21). Japan Food Facilities
   (`https://food.japan-facilities.com/attribution.html`), which OpenPOI API
   draws on, credits it as PDL1.0. Municipalities that publish their own
   permit lists put them under terms that allow commercial use (青森市:
   「営利目的も含めた二次利用が可能な利用ルール」; 岡崎市 CC BY; 広島県 PDL1.0).
4. Publishing our index free of charge would not settle it otherwise:
   3.2)ウ, were it to cover the data, would bar what our users may do with
   it (the `permissive` family promises commercial use), not only what we
   do.

We found no statement by 厚生労働省 on the point, for or against. Asking
them would settle it, and is the step to take before relying on this source
for anything that cannot be withdrawn.

### Credit

`source.json`'s credit follows part 2's example and names who edited it:
「食品衛生申請等システム」（厚生労働省）（https://i2fas.mhlw.go.jp/faspub/IO_S011001.do）を
加工してRe:Earth Placesが作成, 公共データ利用規約（第1.0版）. A POI index carries it
for the records it returns that come from here (`w`).

### Personal information

The CSVs hold, for a sole proprietor, the proprietor's name (法人名, for
an individual 「代表者氏名」, FAQ) and address (法人住所, 「食品等事業者基本情報の住所」),
which the applicant agreed to publish on 厚生労働省's site, and which is not
an agreement to anyone else's republishing. **None of the operator's
columns is published**: not 法人名, 法人番号 or 法人住所, nor the telephone
number, the permit's number and conditions, nor the facility's street
address (a sole proprietor's shop can be their home). A record has the
facility's name and its reading, its kind, its municipality and its
point. The CSVs stay in the working directory and are not uploaded.

## Obtaining

```sh
python3 sources/jp-mhlw-food/fetch.py --out work/jp-mhlw-food
python3 sources/jp-mhlw-food/normalize.py --dir work/jp-mhlw-food --out work/jp-mhlw-food/records.ndjson.gz
```

`fetch.py` reads the list page, which says the data's date (「2026年10月末現在」,
recorded as `upstream_version` 2026-10) and names the files, then
downloads each (`opendatadownload.jsp?param=<code>_food_business_all.csv`,
which the page's own script asks for, in the session the list page opens;
371 MB in all, about two minutes at half a second apart), the terms, the
FAQ and 国土数値情報's code list of municipalities. The data is made on the
15th of each month (FAQ); a permit closed or set to private leaves the next
month's files, so this source is rebuilt monthly. `normalize.py` takes 10
seconds.

## What normalize does with the data

Of the 416,537 permits of 飲食店営業 (営業の種類 ① 飲食店営業):

| | permits |
|---|---|
| no facility name: set to private (開示情報設定), so blank | 113,817 |
| a stall, a kitchen car or a temporary permit (業態 露店, キッチンカー, 自動車, 屋台, 仮設, 臨時) | 36,748 |
| no point | 24,375 |
| a supermarket's, a convenience store's or an inn's kitchen (業態) | 19,873 |
| named as a kitchen for residents or staff (病院, 介護, 保育, 学校, 給食, 社員食堂, 寮), or a vehicle | 8,192 |
| the same name at the same point (one facility, several permits) | 1,986 |
| closed (許可(廃業), or a 廃業年月日) or expired | 1,290 |
| **records** | **210,249** |

- `id` is `jp-mhlw-food:` and a hash of the municipality's code, the permit
  number and the folded name: a permit can cover several facilities, and
  the number itself is not published.
- `name` is 営業施設名称、屋号又は商号 as written (株式会社 and full-width spaces
  included), and its フリガナ, in NFKC, a second name flagged `reading`.
- `category` is `飲食店営業:<業態>`, 業態 being free text that each
  municipality writes its own way (居酒屋, 一般食堂A, 味噌らーめん店(飲食店)), or
  `飲食店営業` where it is blank (72,684). The POI pipeline maps it to
  Overture's categories (`pipeline/pois.py`, `SUPPLEMENT_KINDS`).
- `address` is the municipality, found in 営業施設所在地: the prefecture it
  starts with, then the longest of that prefecture's municipalities and
  wards in 国土数値情報's code list that the rest starts with, a 郡 taken
  off. 209,718 have one; the rest have the prefecture.
- The point is the CSV's 緯度 and 経度, as the system gives them; it does not
  say how they were made. Where Overture has the same restaurant, its point
  is a median of 10 m away, and within 98 m for nine in ten.

## Caveats

- **Only permits since June 2021**: the system took applications from the
  2021 reform on, so a restaurant permitted before then is here only once it
  renewed through it (95% of the records were first permitted in 2021 or
  later). Municipalities' own lists (大阪市, 東京都's 多摩 and islands) have
  the older ones, under their own terms.
- **A third of the names are private**, and so not here.
- The filters are by words in 業態 and the name, and miss some: a kitchen
  car whose 業態 is blank, a company's canteen named after the company.
- Names are often the company's (株式会社中沢商事) rather than the shop's.
- `sample.ndjson` is five records of chains' shops from a normalize run,
  which CI checks against `schema/record.schema.json`.
