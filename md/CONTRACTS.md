# CONTRACTS.md — Export yüzeyi ve veri invariants

## Public export yüzeyi

Public API `package.json` `exports` alanıdır; her entry `dist/` altına build edilir ve
`npm run check:exports` (scripts/check-exports.mjs) her entry'nin var olduğunu ve yüklendiğini
doğrular. `exports` listesine entry eklemek/çıkarmak public API değişikliğidir. Engine'in runtime
dependency'si yoktur.

Bir modül yalnız bir host'un ona ihtiyacı varsa `exports` listesine girer; geri kalanı
[scripts/internal-modules.json](../scripts/internal-modules.json) içindedir. `testing/*` girişleri iç runtime
sınıflarıdır: yalnız host testleri kullanabilir, semver kapsamında değildir ve herhangi bir sürümde değişebilir.

## History / live / repair birim ve veri invariants

Kaynak: [src/features/chart/historyContracts.ts](../src/features/chart/historyContracts.ts),
[src/features/chart/ChartDataPipeline.ts](../src/features/chart/ChartDataPipeline.ts),
[src/core/types.ts](../src/core/types.ts), [src/core/time.ts](../src/core/time.ts),
[src/core/priceStep.ts](../src/core/priceStep.ts).

- **HistoryQuery / HistoryBatch:** `HistoryQuery` market listesi, `from`/`to` (ms epoch bucket
   aralığı), `interval` (**milisaniye**) ve `priceStep` taşır. Birimler source'ta ms'dir:
   history yükleme boru hattı her sorguda `interval` alanını ms olarak gönderir
   ([historyLoad.ts](../src/features/chart/pipeline/historyLoad.ts) :544 / :555 / :616 / :640 / :704 / :720 / :833 / :959),
   bucket hesapları `bucketStart`/`bucketEnd` ms parametrelidir
   ([time.ts](../src/core/time.ts)); `AggTrade.time` ve `FootprintBar.startTime` de ms epoch'tur.
   `rebuild`, `includeFootprint`, `preferCache`,
   `candleCoverage: "required"` ve `purpose` isteğin öncelik/kapsam sözleşmesini değiştirir.
   `HistoryBatch.bars` `FootprintBar` listesidir; `sequence` batch sırasını, `cellCount` coalescing
   öncesi hücre sayısını bildirir.
- **Envelope meta:** `onMeta` callback'i `EnvelopeMeta` (`meta.degraded`, `meta.provenance`) taşır;
  pipeline bunu degraded-data sinyaline çevirir, transport katmanı UI framework'üne bağımlı değildir.
- **Birleştirilen zaman dilimlerinde kısmi yanıt:** özel dilimler (3m, 10m) taban barlardan birleştirilir.
  Kaynak hatası (`provenance[].error`, `candleCoverage.status: "error"`, `footprint.available: false`,
  `footprintCoverage.status` `degraded`/`error`), `droppedBars > 0` ve nedeni bilinmeyen `degraded`
  yanıtın bütün barlarında mevcut mumu korur. `provenance[].completeness: "partial"` ve yalnız
  `footprint.mismatchedBars` kaynaklı `degraded` ise bar düzeyindedir: taban barları tam olan bar
  hücreleriyle uygulanır, uyumsuz dakikayı içeren bar `partial` kalır. `pending` kapsamda
  `coveredFrom..coveredThrough` içinde kalan kapalı bar eksik sayılmaz. Grafikteki hücreli bar daha eksik
  veriyle değişmez: kapsam dışındaki barda mevcut hücreler kalır, `partial` gelen bar tam barın hücrelerini
  değiştirmez, son 36 saatin onarımı taban barı eksik olan kapanmış barı uygulamaz. Hücreleri kalan
  barda daha önce sayılmış bir trade yeniden gelirse tekrar eklenmez, bucket'ın repair sahipliği de
  hücrelerle birlikte kalır. Replay ertelenen hücreleri aynı kuralla alır
  (`tests/issue661-aggregated-partial-coverage-guard.test.mjs`,
  `tests/issue766-aggregated-open-candle-cells.test.mjs`,
  `tests/issue775-kept-cells-replayed-trade.test.mjs`).
- **Host'un verdiği hücreler (CE #804):** `setHostFootprintSupport` ile beyan edilen markette zaman barlarının
  hücreleri yalnız host parçalarından ve onların devamı olan canlı trade'lerden gelir; geçmiş yanıtındaki ya da
  beyandan önce sayılmış hücreler kullanılmaz. Bir barın hücreleri ya tamdır ya da yoktur (mum çizilir); her
  trade numarası bir kez sayılır. Kullanım: [INTEGRATION.md](INTEGRATION.md)
  (`tests/issue804-host-footprint.test.mjs`).
- **Live trade stream:** `TradeStreamSession` (`generation`, `epoch`, `session`, `boundaryAt`) canlı
  akış oturumlarını tanımlar; open bar seed `fetchLiveOhlc`/`fetchSharedLiveOhlc` ile yapılır ve
  aynı bar seed'i fiyat değişimlerini izler (`tests/chartHistoryLiveSeed.test.mjs`,
  `tests/chartLiveOhlcSeedPriceChange.test.mjs`).
- **Repair:** `RepairHistoryQuery` reconnect sonrası bir market/aralık için **trade-id-exact** footprint
  okur; repair tamamlanmadan partial footprint alanları assertions'la korunur
  (`tests/chartRepairBoundaries.test.mjs`, `tests/liveRepairRetryPolicy.test.mjs`,
  `tests/footprintRepairSupportRegression.test.mjs`).
- **Revision:** `FootprintBar` üzerinde `cellRevision` bu bar'ın hücreleri değiştiğinde artan
  bar-local bir cache-invalidation sayacıdır; render cache'leri buna anahtarlanır
  ([types.ts](../src/core/types.ts) :84-89). Global değildir, hiçbir zaman serialize edilmez.
  `updatedAt` trade'ten alınan wall clock'tur, aynı ms içinde tekrar edebilir veya geri gidebilir;
  bar otoritesi `completeness`, veri kökeni ise `sources` (`history`/`live`/`recovery`) alanlarıyla
  source'ta doğrudan taşınır.
- **Revision/birlik kuralları:** zaman bucket'ları `src/core/time.ts` (`bucketEnd`), fiyat grid'i
  `src/core/priceStep.ts` ile normalize edilir; repair ve history birimlerinin bu grid'e uyması
  invariant'tır (`tests/priceStep.test.mjs`, `tests/time.test.mjs`,
  `tests/chartHistoryContractGuards.test.mjs`, `tests/chartHistoryFlushInvariant.test.mjs`).

Bu belge invariantları **kaynakta ve testlerde** doğrulanmış haliyle işaret eder; burada listelenmeyen
bir davranış için source'a bakın, bu belgeden davranış çıkarmayın.

## Fixed-range volume profile kaynak ve coverage davranışı

Kaynak: [rangeProfile.ts](../src/core/analysis/rangeProfile.ts),
[analysisDrawings.ts](../src/core/render/analysisDrawings.ts),
[orderFlowProfile.ts](../src/core/analysis/orderFlowProfile.ts).

- Seçili bardaki `cells.size > 0`, o bar için exact footprint coverage sayılır. `coverage`, seçili
  barların kaçının exact hücresi bulunduğunu (`coveredBars / totalBars`) bildirir; `complete`, boş
  olmayan seçimin her barında exact hücre olduğu zaman true'dur. `missingDays`, hücresi olmayan
  seçili barların takvim günlerini listeler.
- Fixed Range çiziminde yalnız `coverage === 1` exact hesaplamaya gider; mevcut footprint hücreleri,
  metric, yön ve seviyeler değiştirilmeden kullanılır. En az bir seçili barın hücresi yoksa tüm aralık
  OHLCV fallback'iyle yeniden hesaplanır: hesaplayıcıya verilen kopyalarda bütün `cells` map'leri
  boşaltılır. Böylece partial exact hücrelerle tahmini hacim aynı histogramda hiçbir zaman karışmaz.
- OHLCV fallback yalnız `volume` / `total` için kullanılabilir. Delta, buy/sell, trade count ve average
  trade size seçimleri `availability: "unavailable"` ve `unavailableReason: "exact-footprint-required"`
  döndürür; tahmini hacim bu metriklere aktarılmaz. Tahmini kaynakta `capabilities.metrics` ve
  `capabilities.sides`, kullanılabilen `volume` / `total` seçimi dışındaki ayarları false bildirir.
  `volume` / `total` tahmini sonucu `availability: "available"` taşır. Bu alanlar hem Order Flow
  Profile indikatör snapshot'ında (`profile`) hem Fixed Range çizim snapshot'ında (`profile`) bulunur;
  kullanıcıya gösterilen unavailable nedeni aktif chart locale'inde yerelleştirilir. Exact kaynakta
  yeni availability/capability alanları eklenmez. Estimator yalnız seçili aralığın zaten chart
  serisinde bulunan mumlarını okur; history isteği, backfill veya abonelik açmaz.
- Sonuçtaki `provenance` / `isEstimated`, profildeki kaynak türünü gösterir. `coverage` exact footprint
  kapsamını, `dataComplete` ise hesaplanan metriğin geçerliliğini anlatır; estimate'in exact veri
  olduğunu belirtmez. Çizim etiketi ile Fixed Range analysis snapshot/tooltip, `Estimated (OHLCV)` /
  `Tahmini (OHLCV)` kaynağını aktif chart locale'iyle görünür kılar; tamamen exact sonuçların snapshot
  alanları değişmez.

## Formasyon okuması

Kaynak: [src/core/analysisSnapshot.ts](../src/core/analysisSnapshot.ts) (`AnalysisDrawingPatternSnapshot`).

`ChartAnalysisSnapshot.drawings` içinde dokuz formasyon aracı (`harmonic-*`, `elliott-*`, `wyckoff-*`)
grafiğin çizdiğini taşıyan isteğe bağlı bir `pattern` nesnesiyle gelir:

```json
{
  "harmonicPattern": "gartley",
  "waveDegree": "minor",
  "ratios": [{ "name": "AB/XA", "value": 0.618 }, { "name": "AD/XA", "value": 0.95, "outsideRange": true }],
  "ruleBreaks": ["wave-3-shortest"],
  "points": [{ "label": "X", "time": 1796366700000, "price": 51240.6 }]
}
```

- `harmonicPattern` yalnız `harmonic-xabcd`'de vardır: kullanıcının seçtiği ya da noktaların uyduğu
  formasyon, uyan yoksa `null`. `waveDegree` yalnız Elliott araçlarında vardır.
- `ratios` grafikte yazan üç ondalıklı değerlerdir. Harmonikte ad "ölçülen bacak/kıyas bacağı", Elliott'ta
  "dalga/kıyas dalgası"dır (`3/1`). `outsideRange` yalnız kullanıcı formasyonu kendisi seçtiyse ve oran ona uymuyorsa gelir.
- `ruleBreaks` Elliott itkisinin bozduğu kuralların adıdır: `wave-2-past-wave-1-start`, `wave-3-shortest`,
  `wave-4-past-wave-1-end`. Kural bozulmadıysa boş dizidir.
- `points` çizim sırasındadır. `label` grafikteki etikettir (Elliott'ta dereceye göre yazılır, Wyckoff'ta
  olay adıdır), etiketsiz noktada `null`.
- Formasyon modülü henüz yüklenmediyse nesne gelmez, çizimin `warnings` listesine uyarı eklenir ve yükleme
  başlar; sonraki okuma nesneyi taşır.

## TPO history coverage

Daily, weekly and monthly TPO groups use all bars already loaded for the selected session, even
when the viewport shows only part of it. A missing session boundary or an internal interval gap
marks the group `partial`; the overlay and `ChartAnalysisSnapshot.tpoProfiles` expose a localized
coverage label. Complete groups retain their existing counts and levels. Replay only calculates
from its completed-bar prefix at virtual time `t`, so its result matches live calculation over the
same prefix. TPO rendering and snapshot creation do not request more history or start backfill.

## GPU loss counters

`gpu.device.lost` counts each lost shared WebGPU device once. `chart.gpu.contextLost`
counts affected chart contexts once per loss; losing one device used by four charts
therefore produces 1 device event and 4 chart events. Both diagnostics and performance
telemetry use the same event writers in [gpuDiagnostics.ts](../src/core/gpu/gpuDiagnostics.ts).
WebGL context events are chart events; they do not increment the WebGPU device counter.

Live repair retains at least 90 seconds of trade references up to a hard cap of
200,000 entries (10,000 minimum at low rates). Four immediate overflow resyncs
are followed by the transport retry ladder, retaining the original gap start.
While deferred, live cells resume and data stays degraded until an authoritative
snapshot repairs the gap. `pipeline.repair.buffer_high_water` reports the aggregate
high-water entries and `pipeline.repair.overflow_deferred` counts deferred overflows.
The independent live flush queue keeps its existing bound; it is not a history journal.

## Timeframes sözleşmesi

Kaynak: [src/core/timeframes.ts](../src/core/timeframes.ts).

- `TIMEFRAMES` listelenmiş standart aralıkları (`1m`..`12M`) tanımlar; `MAX_CUSTOM_TIMEFRAME_DAYS = 365` özel gün bazlı aralıkların üst sınırıdır.
- `selectBaseTimeframe(intervalMs)`: pozitif tam sayı `intervalMs` değerini kanonik `ResolvedTimeframeSpec` (`label`, `ms`, `isCustom`, `baseLabel`, `baseMs`, `factor`) nesnesine ve `intervalMs`'i tam bölen en büyük backend destekli temel aralığa eşler; geçersiz aralıkta `null` döner. Gün içi özel aralıklar `1440` dakikalık UTC günü tam bölmelidir; gün bazlı özel aralıklar `1..365` gün olmalıdır.
- `parseTimeframeInputResult(raw)`: kullanıcı girdisini doğrular ve `{ ok: true; label; ms; spec }` veya yapısal hata kodu (`TimeframeParseErrorCode`: `EMPTY_INPUT`, `INVALID_FORMAT`, `NON_POSITIVE_OR_FRACTIONAL`, `UNSUPPORTED_UNIT`, `INTRADAY_NOT_DAY_DIVISOR`, `UNSUPPORTED_WEEK_MULTIPLE`, `UNSUPPORTED_MONTH_MULTIPLE`, `OUT_OF_RANGE`) döndürür. Hafta yalnızca `1w`/`2w`, ay yalnızca `1M`/`2M`/`3M`/`6M`/`12M` destekler.

## Position entry ladder sözleşmesi

Kaynak: [src/core/analysis/positionLadder.ts](../src/core/analysis/positionLadder.ts).

- `calculatePositionEntryLadder(drawing, settings)` yalnız `long-position` ve `short-position` çizimleri için çalışır; geçerli girişlerde `orders` (emir başına `price`, `usd`, `qty`, `entryFee`, `stopFee`, `targetFee`, `stopLoss`, `grossReward`, `netReward`), `cumulativeFills` ve özet metrikleri (`avgEntry`, `totalUsd`, `totalQty`, `totalStopLoss`, `riskReward`, `netRiskReward`, `riskBudget`, `scaleFactor`), geçersiz girişlerde ise açık `PositionLadderErrorCode` ile `{ valid: false, errorCode, errorMessage }` döner.
- `normalizePositionEntryLadderPreset` şablonların fiyattan bağımsız kalması için `rangeEnd` olmadan kopyalar; `normalizePositionEntryLadder` doğrulamanın yakalayabilmesi için geçersiz sayısal alanları sessizce kırpmaz.
- `formatLadderOrders(result, options)` borsa tick/lot yuvarlaması yapmayan salt görüntüleme amaçlı pano biçimlendiricisidir.

## GEX duvarı ve gösterge yükleme sözleşmesi

- `options-gex-wall` "auto" ayarında varlığı sembolün tamamından bulur (`SOLVUSDT` SOLV'dur, SOL değil). Opsiyonu
  olmayan varlıkta (BTC, ETH, SOL, HYPE ve XRP dışında) istek atmaz, `no-data` döner ve başlıkta "veri yok" yazar.
  Kullanıcının elle seçtiği varlık her grafikte istenir. Seviye etiketi 1.000'in altında dört anlamlı basamak gösterir.
- Yüklenemeyen gösterge tanımı ([IndicatorManager.ts](../src/features/indicators/IndicatorManager.ts)) 2 sn, 10 sn,
  30 sn ve 2 dk sonra kendiliğinden yeniden denenir. Dördü de düşerse yalnız sonraki `restore` çağrısı, en çok
  5 dakikada bir dener. Bekleyen bütün grafikler tek yüklemeyi paylaşır.

## Expected Move sözleşmesi

Kaynak: [src/core/analysis/expectedMove.ts](../src/core/analysis/expectedMove.ts).

- `EXPECTED_MOVE_STALE_MS` (`3` saat) üzerindeki yüzey zaman damgaları `stale: true` işaretlenir; `EXPECTED_MOVE_HORIZON_DAYS` desteklenen ufukları (`"1d": 1`, `"1w": 7`, `"1m": 30`) tanımlar.
- `resolveExpectedMoveBaseAsset(market)` BTC/ETH piyasalarını doğrudan, diğer tüm sembolleri ise açık `"BTC"` rozetiyle (`isFallback: true`) BTC tabanına çözer; `resolveStrictExpectedMoveBaseAsset(market)` fallback yapmadan `"BTC" | "ETH" | null` döner.
- `computeExpectedMovePct` / `computeExpectedMoveFromSurface` vade yapısında hedef ufku çevreleyen vadeler arasında toplam-varyans (`iv^2 * t`) lineer enterpolasyonu uygular (çevreleyen vade yoksa en yakın gelecek vadeyi kullanır; sabit 30g kovası kullanmaz) ve 1-sigma beklenen hareketi `ivHorizonPct * sqrt(horizonDays / 365)` olarak hesaplar. `computeExpectedMoveBand(referencePrice, movePct, sigma)` yüzde ölçekli hareketi üst/alt fiyat bandına çevirir.

## Live Trade Bubbles sözleşmesi

Kaynak: [src/features/indicators/builtins/liveTradeBubbles.ts](../src/features/indicators/builtins/liveTradeBubbles.ts), [src/features/indicators/metricContracts.ts](../src/features/indicators/metricContracts.ts).

- `LiveTradeBubblesSettings`: `kinds` (`"both" | "trades" | "liquidations"`), `scope` (`"base" | "market"`), `thresholdMode?: "fixed" | "auto"` (varsayılan `"fixed"`), `minTradeNotionalUsd`, `minLiquidationNotionalUsd`, `scaleMode` (`"relative" | "fixed"`).
- `thresholdMode === "auto"` iken işlem (`"trade"`) olayları için `IndicatorDataSource.evaluateLiveTradeThresholds` opsiyonel port metodu çağrılır (`LiveTradeThresholdRequest` → `LiveTradeThresholdEvaluation`); değerlendirme sonucu baloncuk meta verisinde (`thresholdMode`, `appliedThresholdUsd`, `appliedMultiplier`) ve readout çıktısında taşınır.
- Halka tamponlar piyasa/kapsam başına `MAX_LIVE_TRADE_EVENTS_PER_MARKET = 5_000` kayıt ve en fazla `MAX_LIVE_TRADE_MARKETS = 16` aktif tampon ile LRU sınırlıdır.

## Trade bar sözleşmesi (CE #533)

Kaynak: [src/core/tradeBars/](../src/core/tradeBars/), testler `tests/tradeBars533.test.mjs`,
`tests/tradeBarSeries533.test.mjs`, `tests/tradeBarRuntime533.test.mjs`, `tests/tradeBarAxisDuration533.test.mjs`,
`tests/tradeBarGapRepair731.test.mjs`.

- Tel biçimi backend fixture'ındaki `GET /history/trade-bars` vakalarıyla aynıdır
  (`tests/fixtures/tradeBars/backendHttpTradeBars.json`): bar alanları `ot, ct, o, h, l, c, v, bv, sv, n, tc,
  fid, lid, close (threshold | session | open), cells`; hücre satırı `[fiyat, buy, sell, 0, 0, fills, buyFills,
  sellFills]`. Yanıt `market, barType, priceStep, from, to, bars, truncated, nextTo, degraded, days, limits`.
- Sınırlar: tek istekte en çok 3 UTC gün ve 5000 bar (`TRADE_BARS_MAX_DAYS`, `TRADE_BARS_MAX_BARS`).
- Seri anahtarı `max(ot, öncekiAnahtar + 1)` olur; gerçek açılış zamanı `bar.tradeBar.openTime` içindedir.
  Anahtarlar benzersiz ve artandır, eksen bar indeksine göre çizilir.
- Canlı ve geçmiş aynı sınırda kapanır: `TradeBarBuilder` backend kurallarını uygular, agg trade id'leri
  kesin artar. Bir boşluk, onu kapsayan geçmiş sayfası gelene dek `FootprintSeries.tradeBarGap` içinde
  durur (CE #731). Ana iş parçacığı ve worker aynı girdiyle aynı barları üretir.
- Zaman modunda davranış ve istekler değişmez; mevcut testler değiştirilmedi.
