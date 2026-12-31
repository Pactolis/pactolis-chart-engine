# INTEGRATION.md — Host entegrasyonu

Engine'in network erişimi ve kalıcı state'i yoktur; ihtiyacı olan her şey port'lardan gelir ve
mount'tan **önce** configure edilmelidir.

## Port'lar ve gerçek gereklilikleri

| Configure fonksiyonu | Modül | Zorunluluk |
|---|---|---|
| `configureChartDataSource` | [src/features/chart/chartDataSource.ts](../src/features/chart/chartDataSource.ts) | Mount'tan önce zorunlu; configure edilmezse ilk chart mount hata verir |
| `configureChartHost` | [src/features/chart/chartHost.ts](../src/features/chart/chartHost.ts) | Mount'tan önce zorunlu; runtime kaydı ve chart-type hafızası buraya gider |
| `configureChartLocale` | [src/core/chartLocale.ts](../src/core/chartLocale.ts) | Mount'tan önce zorunlu; locale/time zone/çeviri |
| `configureIndicatorDataSource` | [src/features/indicators/indicatorDataSource.ts](../src/features/indicators/indicatorDataSource.ts) | İndikatörler ek veri istiyorsa zorunlu |
| `configureOrderbookHeatmapSettingsSource` | [src/features/orderbook/heatmapSettingsSource.ts](../src/features/orderbook/heatmapSettingsSource.ts) | Orderbook heatmap kullanılıyorsa zorunlu |
| `configureFootprintBootstrapMarkets` | [src/core/syncAllowlist.ts](../src/core/syncAllowlist.ts) | İsteğe bağlı; footprint varsayımı |
| `setHostFootprintSupport` | [src/core/syncAllowlist.ts](../src/core/syncAllowlist.ts) | İsteğe bağlı; footprint hücrelerini host'un sağladığı market ([Hücreleri host'un verdiği footprint](#hücreleri-hostun-verdiği-footprint-ce-804)) |
| `configurePerformanceTelemetry` | [src/core/performanceTelemetry.ts](../src/core/performanceTelemetry.ts) | İsteğe bağlı opt-in telemetri: `{ enabled: boolean }` ile açılır, ölçümler in-memory tutulur ve `snapshotPerformanceTelemetry()` ile snapshot olarak okunur; callback/sink API'si yoktur |
| `configureGpuSettingsSource` | [src/core/gpu/gpuSettings.ts](../src/core/gpu/gpuSettings.ts) | İsteğe bağlı; GPU arka uç tercihi (`auto`/`webgpu`/`webgl2`/`canvas2d`), `residentHeatmap`, `asyncCapture`, `nativeWebGpu`, `nativeWebGpuText`, `webgpuRollout` ve `webgpuKillSwitch` yönetimi |

`ChartDataSource` implementasyonunun tüm üyeleri [src/features/chart/chartDataSource.ts](../src/features/chart/chartDataSource.ts)
interface'indedir: `streamHistory`/`collectHistory`/`fetchHistory`, open-bar seed için `fetchLiveOhlc`/
`fetchSharedLiveOhlc`, reconnect sonrası trade-gap onarımı için `fetchRepairHistory`, backend rebuild için
`startRefresh`/`fetchRefreshStatus`, candle-only market bildirimi `isDirectCandleMarket` ve açılış
geçmişi uzunluğu `initialHistoryBars`. Sorgu/yanıt şekilleri [src/features/chart/historyContracts.ts](../src/features/chart/historyContracts.ts)'tedir.

## Ekrana uyarlama: `ChartHost.displayOptions`

Host isteğe bağlı olarak `displayOptions(): ChartDisplayOptions` ile grafiğin çalıştığı ekrana uyarlanmasını ister
([chartDisplayOptions.ts](../src/core/model/chartDisplayOptions.ts); alanlar yazılmadıkça masaüstü varsayılanları
geçerlidir, yani bu üye hiç tanımlanmayan bir host seçenekler eklenmeden önceki davranışın aynısını alır).
Seçenekler grafik mount olurken okunur; host durumu değiştirdiğinde (telefon döndü, pencere sınıf değiştirdi)
mount edilmiş her runtime'da `runtime.refreshDisplayOptions()` çağrılır. Geçersiz bir alan yalnız kendi
varsayılanına döner, diğer alanlar korunur.

| Alan | Varsayılan | Etkisi | Mount edilmiş grafikte |
|---|---|---|---|
| `density` | `regular` | `compact`: zaman ekseni şeridi 22 → 32 px (etiketler şeritte ortalı kalır), canlı fiyat etiketi "Price" başlığını bırakıp fiyat eksenini kaplar | `refreshDisplayOptions()` yeniden yerleşim yapar; zoom ve konum oynamaz |
| `priceAxisWidth`, `timeAxisHeight` | 62 / 22 (`compact`: 62 / 32) | Eksen boyutları (CSS px); yoğunluğun değerini tek tek ezer | aynı |
| `labels` | İngilizce (`Trades`, `Range`, `Chg`, `Vol`, `Price`) | HUD alan başlıklarını kısmi olarak değiştirir; belirtilmeyen başlıklar İngilizce kalır | `refreshDisplayOptions()` sonraki çizimde uygular |
| `numberLocale` | `en-US` | HUD sayıları, fiyat ekseni tick'leri, canlı fiyat marker'ı ve crosshair fiyatını BCP 47 locale ile biçimler; geçersiz locale `en-US`'a döner ve varsayılan hassasiyet korunur | `refreshDisplayOptions()` sonraki çizimde uygular |
| `defaultFitColumns` | 250 | İlk ve reset yatay sığdırmanın hedeflediği sütun sayısı (dar plotta daha az sütun, daha okunur mum) | Yalnız sonraki sığdırma/reset'i etkiler; açık grafiğin zoom'u kendiliğinden değişmez |
| `maxDevicePixelRatio` | yok (pencerenin `devicePixelRatio`'su) | Üç canvas'ın, footprint ve heatmap çizicilerinin kullandığı en yüksek piksel oranı (≥ 1); düşük sınır keskinlik yerine GPU belleği ve dolgu hızı kazandırır | Sonraki frame'de canvas'lar yeniden boyutlanır |
| `smoothPriceAutoScale` | `false` | `true` iken kullanıcı kaydırınca veya yakınlaştırınca otomatik fiyat ekseni yeni aralığına sıçramak yerine kısa sürede geçer (CE #851). Aynı hareket yaklaşık iki kat kare çizer ve yoğun sahnede kare süresini uzatabilir; bu yüzden varsayılan kapalıdır. Sistemde "hareketi azalt" açıksa ayar ne olursa olsun geçiş yapılmaz | `refreshDisplayOptions()` hemen uygular; süren geçiş sonraki frame'de biter |
| `antialias`, `powerPreference` | `true`, `default` | WebGL2 / WebGPU donanım özniteliği | Yalnız mount: context ilk `getContext` çağrısında sabitlenir, açık grafik değişmez; WebGPU cihaz seçiminde (`requestWebGpuDevice`) `powerPreference` kullanılır; sonradan mount edilenler yeni değeri alır |

Bar özeti (O/H/L/C, Vol, Δ, Trades, Range, Chg) plotun genişliğine sığmıyorsa yoğunluktan bağımsız olarak
satırlara sarılır ([hudLayout.ts](../src/core/render/hudLayout.ts); plot ≥ 400 px yüksekse en çok 3 satır,
≥ 220 px ise 2, daha kısa panelde 1). Satırlara da sığmıyorsa sırayla Range, Trades, Δ, Vol, Chg bırakılır;
O/H/L/C hiç bırakılmaz. Dokunma modunda `⋯` düğmesinin sütunu (`TOUCH_MENU_BUTTON_RESERVE`, 50 px) özetin
genişliğinden düşülür. Dokunma modunda `O`/`L` düğmelerinin kapladığı aralıktaki fiyat etiketleri çizilmez.

Telemetri açıkken (`configurePerformanceTelemetry({ enabled: true })`) WebGL bağlamı için üç sayaç tutulur:
`chart.gpu.contextLost` (bağlam kaybı), `chart.gpu.contextRestored` (geri gelip kullanılabilir oldu) ve
`chart.gpu.contextCreateFailed` (`getContext("webgl2")` mount'ta ya da geri gelirken null döndü; telefonun bağlam
sınırına çarpan bir mount `canvas contexts unavailable` ile başarısız olur ve yüzey modeli `failed` olur).
Davranışı değiştirmezler; telefonda `?perf` ile gerçek cihaz ölçümünün okuduğu değerlerdir.

Harness bu seçenekleri URL'den okur: `?density=compact&fit=70&axisw=62&axish=32&dprcap=2&smoothaxis=1&antialias=0&power=low-power`
([harness/chart.ts](../harness/chart.ts)); `setDisplayOptions(...)` aynı cevabı çalışırken değiştirir.

## Emir defteri profili: `setBookProfile`

Grafiğin bir kenarına anlık emir defterinin fiyat seviyesi başına derinliğini çizer. Varsayılanı kapalıdır;
kapalıyken gelen snapshot'lar yalnız saklanır, çizim ve çizim kodunun yüklenmesi olmaz. Tipler
`@pactolis/chart-engine/features/orderbook/bookProfileContracts`'tadır.

- `runtime.setBookProfile({ bids, asks, ts, unit, flow? })`: seviyeler `[fiyat, miktar]`, `unit` miktarın birimi
  (`base` ya da `usd`). `null` profili temizler. Her çağrı yalnız profil katmanını yeniden çizdirir.
  İsteğe bağlı `flow: { bids, asks }`, `[fiyat, eklenen, azalan]` seviyelerini aynı birimde taşır; miktarlar 0 ya da
  pozitiftir. Motor bu farkı kendisi hesaplamaz: hesap her borsanın kendi defterini ister, o da yalnız host'ta vardır.
- `runtime.setBookProfileSettings(partial)`: `enabled`, `position` (`price-axis`: sağ, fiyat ekseninin yanı;
  `toolbar`: sol), `width` (24–400 px), `opacity` (0,05–1), `unit` (gösterim birimi), `cumulative` (en iyi
  fiyattan dışa doğru toplam), `labelTopN` (en büyük N görünür seviyeye etiket, 0–20), `showFlow` ve `highlightWalls` (ikisi de varsayılan kapalı,
  CE #834; aşağıda). Ayarlar birleştirilir;
  `enabled: true` çizim modülünü dinamik olarak yükler.
- `showFlow`: şeridin iç kenarının yanına, şeridin dışına 40 px'lik bir sütun çizer. Her fiyat kovasında eklenen
  miktar orta çizgiden profile doğru, azalan miktar ters yöne uzar; `toolbar` konumunda yön aynalanır. İki tarafın
  akışı kova başına toplanır, kovalar ve birim çevrimi profil çubuklarıyla aynıdır, `cumulative` akışı etkilemez.
  Ölçek görünen en büyük akıştır, profil çubuklarının ölçeği değişmez. Görünen akış yoksa ya da çizim alanında şeridin
  yanında en az 20 px yer kalmıyorsa sütun çizilmez.
- `highlightWalls`: her iki yanındaki 5'er kovanın (`BOOK_PROFILE_WALL_NEIGHBOURS`) medyanının 4 katını
  (`BOOK_PROFILE_WALL_MEDIAN_MULTIPLE`) ve kendi tarafındaki görünen kovaların medyanını aşan kovayı tam opak ve kenar
  çizgili çizer. Yan yana duran en çok 5 büyük kova tek duvardır; daha uzun bir dizi o fiyat aralığının olağan derinliği
  sayılır. Duvarlar büyükten küçüğe, tarafta 3 kova (`BOOK_PROFILE_WALL_BUCKET_LIMIT`) işaretlenene kadar seçilir; duvar
  bölünmediği için son duvar bu sayıyı aşabilir. Tarafta 8'den az görünen kova varsa hiçbiri işaretlenmez.
  Duvarın değeri `labelTopN`'den bağımsız yazılır; ayar açıkken etiketler üst üste binmez,
  yer bulamayan etiket yazılmaz. `cumulative` açıkken karar da etiket de kovanın kendi miktarıdır.
- Fiyatlar heatmap'in bucket adımına gruplanır; heatmap kapalıysa heatmap ayarındaki sabit adım, o da yoksa
  serinin fiyat adımı kullanılır.
- Gruplama yalnız yeni snapshot gelince, yerleşim ve boyama yalnız fiyat ekseni ya da ayar değişince çalışır;
  diğer karelerde hazır şerit kopyalanır. Telemetri sayaçları: `chart.bookProfile.group`, `.layout`, `.paint`,
  `.blit`, `.direct`.
- Worker'da aynı yol `WorkerChartHostBridge.sendBookProfile(snapshot)` ve
  `sendBookProfileSettings(partial)` ile (ya da `WorkerChartStatePatch.bookProfile` /
  `bookProfileSettings` alanlarıyla) sürülür; ana iş parçacığıyla aynı denetleyici ve çizim kodu çalışır.

## GPU diagnostics feature paths

The diagnostics snapshot `featurePaths` ([gpuDiagnostics.ts](../src/core/gpu/gpuDiagnostics.ts)) reports the active rendering path for enabled features:

- `featurePaths["orderbook-heatmap"]`: `"webgpu" | "webgl2" | "cpu" | "cpu-raster"` — `"webgpu"` after a successful WebGPU heatmap frame (resident or immediate), `"webgl2"` after a successful WebGL2 heatmap GPU frame, `"cpu-raster"` while CPU raster mode is active, and `"cpu"` during CPU fallback or pending/failed GPU rendering ([ChartHeatmapGpuCoordinator.ts](../src/features/chart/ChartHeatmapGpuCoordinator.ts)). The key is absent (`undefined`) while the heatmap is hidden or its GPU path is disabled.
- `featurePaths["heatmap"]`: `"webgpu-native" | "webgpu-immediate" | "webgl2" | "cpu" | "cpu-raster" | "off"` (or `undefined` when cleared/disposed) — finer-grained heatmap pipeline path reported alongside `orderbook-heatmap`; `"off"` while the heatmap is hidden, whatever the GPU state is ([ChartHeatmapGpuCoordinator.ts](../src/features/chart/ChartHeatmapGpuCoordinator.ts), [heatmapOverlay.ts](../src/features/orderbook/heatmapOverlay.ts)).
- `featurePaths["scene"]`: `"webgpu-native" | "immediate-quads"` — active primary candlestick/footprint scene path ([footprintRenderer.ts](../src/core/render/footprintRenderer.ts)).
- `featurePaths["footprintText"]`: `"webgpu-sdf" | "canvas2d"` — `"webgpu-sdf"` when `WebGpuNativeGlyphPipeline` renders footprint cell labels on WebGPU, otherwise `"canvas2d"` ([footprintRenderer.ts](../src/core/render/footprintRenderer.ts)).

`featurePaths` is page-wide: with several charts it holds what the chart that drew last reported. `ChartRuntime.getDiagnostics().heatmap` answers for one chart. There a hidden heatmap has `heatmapPath: "off"`, `fallbackReason: null` and `fallbackActive: false`; a reason is set only when a shown heatmap really fell back to the CPU. `lastPreparedCells` is `null` when the last frame prepared no cell list, and the `gpuUpload*`, `gpuTexSubImageCalls` and `gpuBufferSubDataCalls` counters are `null` on backends other than WebGL2. In `getGpuDiagnostics().frame` a timing without samples is left out instead of reading 0, and `engine` is the `package.json` version of the built package.

Consumers (including FE/#703) should rely on these stable values rather than infer feature paths from the global backend.

## Generic host mount/dispose wiring (minimal)

```ts
configureChartDataSource(mySource);
configureChartHost(myHost);
configureChartLocale(myLocale);

const runtime = mountChartRuntime(
  panelRoot, panelState, myChartRuntimeServices, panelId, surfaceModel,
  (next) => persist(next),
);
// ...
runtime.updateState(nextState);
runtime.dispose(); // tüm listener/timer/RAF ve host kaydını geri alır
```

`mountChartRuntime` senkron olarak `ChartMountHandle` döndürür; gerçek kurulum asenkrondur
([ChartRuntime.ts](../src/features/chart/ChartRuntime.ts) :2664-2706). Runtime hazır olana kadar `updateState` çağrısı (örnekteki `runtime` değişkeni bu handle'dır)
pending olarak saklanır: tek bir pending state slotu tutulur ve en son gelen state geçerli olur;
kurulum tamamlanınca yalnız bu en son state uygulanır. Kurulum
tamamlanmadan `dispose()` çağrılırsa eventual olarak kurulmuş runtime dispose edilir.

`ChartRuntimeServices` [src/features/chart/ChartServicePorts.ts](../src/features/chart/ChartServicePorts.ts)'te,
runtime port'ları [src/features/chart/ChartRuntimePorts.ts](../src/features/chart/ChartRuntimePorts.ts)'te
tanımlıdır; mount API'si [src/features/chart/ChartRuntime.ts](../src/features/chart/ChartRuntime.ts)'tedir.
Host mount/dispose sırasında `registerRuntime`/`unregisterRuntime` çağrılarını alır. Yayımlanmış
paket tüketimi örn. `import { mountChartRuntime } from "@pactolis/chart-engine/features/chart/ChartRuntime"`
şeklindedir (paket yolu; repoda karşılığı `src/features/chart/ChartRuntime.ts`).

## Grafiği worker'da çalıştırma (CE #842)

`mountChartRuntime` ile açılan grafiğin aynısı bir dedicated worker'da da açılır: aynı öğeler, aynı `ChartSurfaceModel`,
aynı olaylar (`chartcontextmenu`, `charthelp`, gösterge ayar penceresi). Worker dosyası port'ları sayfanın yaptığı gibi
configure eder ve motoru başlatır:

```ts
// chartWorker.ts
import { startChartEngineWorker } from "@pactolis/chart-engine/features/chart/engineWorker/engineWorker";
import "./chartPorts"; // configureChartHost, configureChartDataSource, ...

startChartEngineWorker({ services: ({ panelId, state, hostData }) => createServices(panelId, state, hostData) });
```

```ts
// Sayfa
import { ChartEngineWorkerHost, missingEngineWorkerFeatures } from "@pactolis/chart-engine/features/chart/engineWorker/engineWorkerHost";

const worker = new ChartEngineWorkerHost({
  createWorker: () => new Worker(new URL("./chartWorker.ts", import.meta.url), { type: "module" }),
  keyboardTarget: () => activePanelId,
});
const chart = missingEngineWorkerFeatures().length === 0
  ? worker.mount(root, state, panelId, surface, { onStateChange, onCrash: (message) => reopen(message) })
  : mountChartRuntime(root, state, services, panelId, surface, onStateChange);
```

- **Paylaşım:** bir `ChartEngineWorkerHost` bir worker'dır ve birden çok grafik taşır; hangi grafiğin hangi worker'a
  gideceğini host seçer. WebGL2 ile worker başına en çok 3 grafik verin (`MAX_WEBGL_CHARTS_PER_WORKER`): Chromium bir
  worker'da 4 WebGL bağlamı tutar (sayfada 16), beşincisi istenince en eskisini kapatır. Her grafik bir bağlam, gösterge
  çizgileri hep birlikte bir bağlam kullanır. WebGPU ve Canvas2D'de bu sınır yoktur. Worker ilk grafikle başlar, son
  grafik kapanınca biter. Aynı worker'ın grafikleri aynı pencerede olmalıdır; grafik başka pencereye taşınacaksa
  kapatılıp orada açılır.
- **Servisler worker'dadır.** Çizimler, analiz ve veri akışı `services` ile worker'ın içinde kurulur; `hostData` oraya
  kopyalanarak gider. `runtime` metotlarını sayfadan çağırmanın yolu henüz yoktur (CE #843). Host kendi mesajlarını
  `worker.worker` üzerinden yollayabilir, motor kendi mesajlarını `channel` alanından tanır.
- **Çökme:** worker `answerTimeoutMs` (varsayılan 10 sn) içinde cevap vermezse çökmüş sayılır: grafiklerinin öğeleri
  kaldırılır, `surface.status` `"failed"` olur ve `onCrash` çağrılır. Sonraki `mount` yeni worker ve yeni canvas'larla açar.
- **Hatalar:** bir grafiğin hatası `onError` ile gelir ve aynı worker'ın öteki grafiklerini etkilemez. Olaysız `input` gibi
  bozuk bir komut da böyle bildirilir ve yok sayılır (CE #862).
- **GPU:** WebGL2, WebGPU ve Canvas2D worker'da da çalışır; arka uç ayarları ve düşüş sırası aynıdır. Kaybolan bağlamın
  canvas'ı sayfadaki öğesiyle birlikte değişir.
- **Karşılaştırma:** `npm run benchmark:engine-worker` aynı grafikleri iki yerde ölçer ([TESTING.md](TESTING.md)).

## Gösterge ısınması ve üst zaman dilimli MA (CE #541)

Varsayılan olarak kapalıdır; açılmadıkça yükleme, istekler ve çizim eskisi gibidir.

- `runtime.setIndicatorWarmup(true)` ısınmayı açar, `getIndicatorWarmup()` durumu okur. Açıkken geçmiş
  yüklemesi, yüklenmiş ve görünür göstergelerin en büyük `warmupBars(settings)` değeri kadar OHLC-only barı
  pencerenin soluna ekler (`fetchHistory`, `includeFootprint: false`). Bütçe tek yüklemede
  `INDICATOR_WARMUP_MAX_BARS` (5.000) bardır; footprint hücresi istenmez, hücre akışı yüklenen pencerenin
  dışına çıkmaz. Sonradan yüklenen bir tanım ya da yeni bir gösterge için eksik barlar ayrıca istenir.
- Isınma önerileri: SMA `period`, EMA `3×period`, RSI `6×period+1`, MACD `max(fast, slow)×3+signal`.
  Isınmamış değerler çizilmez; görünür aralığın bir kısmı ısınmamışsa başlık ve fiyat etiketi
  "· ısınıyor" (`indicator.common.warmingUp`) ekler. Bütçeyi aşan çok uzun periyotlarda sol kenar boş kalır
  ve etiket bunu gösterir.
- Günlük/haftalık MA çizgileri kendi zaman diliminin OHLC'sini `IndicatorDataSource.fetchHigherTimeframeOhlc`
  ile ister (opsiyonel; `{ market, timeframe: "daily" | "weekly", bars }` → `{ startTime, endTime, close, ... }[]`,
  `endTime` hariç). Sonuç pazar ve zaman dilimi başına önbelleğe alınır (`features/indicators/higherTimeframeOhlc`).
  Host bu metodu sağlamazsa çizgi eskisi gibi grafik barlarından türetilir.
- Worker modunda geçmişi host yükler: `WorkerChartHostBridge.sendIndicatorWarmup(enabled)` ve
  `sendHigherTimeframeCandles(market, timeframe, candles)` worker'a aynı durumu taşır; host ısınma barlarını
  `maxIndicatorWarmupBars(instances)` (`features/indicators/warmup`) ile boyutlandırabilir.

## Tick, hacim ve range barlar (CE #533)

Varsayılan kapalıdır: `barType` alanı olmayan panel (eski layout'lar dahil) zaman barlarıyla açılır ve
hiçbir istek değişmez.

- Panel durumu `barType?: string` taşır: `"time"`, `"tick:N"`, `"volume:V"` veya `"range:R"`.
  `runtime.setBarType(value)` geçersiz değerde `false` döner ve hiçbir şey değiştirmez; geçerli değeri panel
  durumuna yazar (`onStateChange` ile kaydedilir). `getBarType()` grafiğin o an çizdiği tipi okur.
  Yalnız `candlestick` ve `footprint` trade bar çizer; diğer grafik tipleri kayıtlı değeri tutar ama zaman
  barı çizer.
- Geçmiş, opsiyonel `ChartDataSource.fetchTradeBars(query)` portundan gelir. Port `{ status, body,
  retryAfterSeconds? }` döndürür; `body` backend'in `GET /history/trade-bars` yanıtıdır, olduğu gibi.
  Sorgu `{ market, barType, from, to, priceStep?, signal? }` ve tek istek en fazla 3 UTC gün kapsar.
  İlk yükleme 1 saatlik pencereyle başlar, görünür bar sayısı ve pay kadar bar dolana dek 3 gün içinde
  genişler; daha eskisi kaydırınca sol kenara 20 bar kala `nextTo` ile istenir.
- `404 TRADE_BARS_DISABLED` ve `403 SYMBOL_NOT_ALLOWED` yeniden denenmez: `getTradeBarStatus()`
  `{ mode: "trade", history: "unsupported", code }` verir ve barlar canlı işlemlerden kurulur. Port yoksa
  kod `TRADE_BARS_UNAVAILABLE` olur. `429 RATE_LIMITED` `Retry-After` kadar beklenir, sonra üstel
  backoff (en çok 60 sn, en çok 6 deneme). Hook elemanı `data-bar-type` ve `data-trade-bar-history`
  özniteliklerini taşır.
- Canlı uçta barlar işlem akışından istemcide, backend kurallarıyla kapanır: tick `n >= N`, hacim
  `v >= V - min(max(v, V) * 1e-12, V * 1e-6)` (işlem bölünmez), range
  `high - low >= R - min(max(|high|, |low|, R) * 1e-12, R * 1e-6)`. Tolerans yalnız f64 yuvarlamasını
  karşılar, `priceStep`'e bağlı değildir; kural `tests/fixtures/trade-bars-close-rule.json` ile backend'le
  aynı tutulur. Her UTC gün 00:00'da açık bar `session` olarak kapanır. İlk geçmiş sayfası gelene kadar canlı işlemler bekletilir (en çok 100 000), sonra geçmişte
  olanlar atlanarak sürdürülür.
- Eksik canlı işlem (kopma, duraklatma, dolu kuyruk) agg trade id boşluğundan anlaşılır (CE #731). Panel
  hemen `degraded` bildirir, boşluğu kapsayan bar `partial` olur. Boşluğun başladığı bardan itibaren barlar
  aynı porttan yeniden istenir ve boşluktan beri gelen işlemler üzerine oynatılır. En çok 6 deneme yapılır
  (1, 5, 15, 30, 60, 60 sn arayla), bitmezse bütünlük durumu `error` olur ve yeni bağlantı onarımı yeniden
  başlatır. 3 sayfadan uzun boşlukta ya da geçmişsiz başlayan grafikte en yeni barlar baştan yüklenir,
  görünüm yerinde kalır. Kendi içinde boşluğu olan ya da eksik işlemlerin tamamını kapsamayan sayfa
  uygulanmaz. Geçmiş portu yoksa ya da backend `unsupported` yanıtı veriyorsa onarım mümkün değildir: bar
  `partial` kalır, grafik canlı işlemlerle devam eder. Boşluk yoksa yeniden bağlanma istek üretmez.
- Saatle hizalanan göstergeler bu modda çizilmez, başlıkta "Not supported on tick, volume or range bars"
  yazar ve analiz özetinde `status: "unsupported"` olur: `vwap`, `volume-profile`, open interest,
  funding, likidasyon, pozisyonlanma, `new-money`, `whale-vs-crowd`, `options-expected-move`,
  `live-trade-bubbles` ve günlük ya da haftalık çizgisi olan `moving-average`. Emir defteri heatmap'i
  de çizilmez. Gösterge listesi `core/tradeBars/tradeBarSupport` içinde (`TRADE_BAR_UNSUPPORTED_INDICATORS`,
  `tradeBarIndicatorSupport`); host seçicide bunları kapalı gösterebilir. Bu modda kapalı olan katmanlar:
  seanslar, funding, open interest, emir defteri heatmap'i.
- Eksen bar indeksine göredir: etiketler barın açılış zamanıdır, crosshair saniyesiyle gösterir, son
  barın ötesine zaman uydurulmaz.
- Bar süresi paneli `bar-duration` göstergesidir. Zaman barı kataloğunda yer almaz;
  `listTradeBarIndicatorDefinitions()` ile listelenir ve diğer göstergeler gibi yüklenir. Başlıktaki
  toplam görünür barların süresidir ve aralığın gerçek süresine eşittir (bar kendi açılışından bir
  sonrakinin açılışına kadar sürer).
- Worker: `sendStateUpdate({ barType })` aynı kuralla bar tipini değiştirir; host geçmişi history
  portuna `history:trade-bars` (`{ barType, placement: "latest" | "older" | "repair" | "none", bars, priceStep }`,
  `bars` backend tel biçiminde) olarak gönderir. Başka bar tipi için gelen sayfa atılır; `none`
  barları yalnız canlı işlemlerden kurar. Tanılamada `barType` alanı vardır.
  Eksik işlemde worker `main:diagnostic` ile `{ type: "trade-bar-gap", open: true, from, to }` gönderir;
  host `from` ve sonrasında açılan, `to` anını geçen barları `repair` sayfası olarak yollar (`from` null ise `latest`).
  Yüklenecek geçmiş yoksa `none` boşluğu düşürür.
  Boşluk kapanınca `open: false` gelir. Deneme döngüsü `core/tradeBars/tradeBarHistory` içindeki
  `TradeBarGapRepair` sınıfındadır (CE #731).
- Küçük worker motorunda (`WorkerChartHostBridge`) bozuk mesaj ve işlenirken düşen mesaj paneli durdurmaz (CE #854).
  Türü tanınmayan ya da zarfı eksik mesaj atılır ve `getDiagnostics().endpointStats.droppedMalformed` sayacına yazılır.
  Hata, `onError`'a `{ code, message, fatal: false }` olarak gelir: mesaj işlenirken `WORKER_HANDLER_FAILED`, çizimde
  `WORKER_FRAME_FAILED` (CE #859). Uygulanamayan geçmiş parçası da `history:ack` alır, gönderen beklemede kalmaz.
- Worker'a toplu işlem `ingress:ticks` ile gider. Şema 2 (`INGRESS_TICKS_STRIDE_V2`) işlem başına
  `[zaman, fiyat, miktar, yön, tradeId, tradeCount, bayrak]` taşır; sayısal olmayan id `ids` alanındadır
  (CE #733). Şema 1 id taşımaz: geçmişle çakışan ya da yeniden gelen işlem ayırt edilemez, bu yüzden
  yalnız geçiş için kabul edilir.
- Footprint hücre ertelemesi (CE #549) iki aşamalı zaman geçmişi yüklemesine aittir. Trade bar modunda bu
  yükleme çalışmaz: hiçbir hücre ertelenmez, 2. aşama hücre isteği yapılmaz ve footprint grafiği
  hücrelerini trade bar sayfalarından alır. Trade bar moduna geçiş, zaman yüklemesinin ertelediği hücreleri
  bırakır; zaman barlarına dönünce yeni yükleme CE #549 kuralını yeniden uygular.

## Çok panelli düzende kare bütçesi (CE #509)

Aynı penceredeki grafikler varsayılan olarak tek bir zamanlayıcıdan çizilir
([globalRenderScheduler.ts](../src/features/chart/globalRenderScheduler.ts)). Bir karede 10 ms dolunca kalan
paneller sonraki kareye geçer. Sıra: kullanıcının fareyle ya da tekerlekle son kullandığı grafik, bekleme
sınırını (100 ms) aşanlar, acil işler, etkin panel, görünür paneller, gizli paneller. Bu yüzden sürüklenen grafik
hemen çizilir, ona bağlı grafikler ise birkaç kare geriden gelebilir.

- Öncelik `panelPriority` mount seçeneği ya da `setPanelPriority()` ile verilir.
- Bütçe `configureGlobalRenderScheduler({ frameBudgetMs, maxStalenessMs })` ile değişir.
- Kapatmak için `configureGlobalRenderScheduler({ enabled: false })` ya da tek grafikte
  `useGlobalScheduler: false` kullanılır; her grafik kendi `requestAnimationFrame` geri çağrısına döner.
- `interactionQuality` seçeneği kapalı kalır; ölçüm kazanç göstermedi.

## Hücre okuyan yokken footprint hücrelerini erteleme (CE #549)

Varsayılan olarak açıktır (`deferFootprintCells: true`). İki aşamalı geçmiş yüklemesinde 1. aşama
(mumlar, HUD'un `d`/`n` alanları) her zaman yüklenir. Grafikte footprint hücresi okuyan hiçbir şey yoksa
2. aşama (hücre parçaları) istenmez ve yükleyici "hücreler yüklenmedi" durumunu kaydeder. Canlı trade'ler
açık bara hücre yazmaya devam eder.

- Hücre okuyanlar ([footprintCellDemand.ts](../src/core/footprintCellDemand.ts)): footprint ve footprint
  profili grafik tipleri, TPO grafiğinde açık order flow profili, hücre okuyan görünür göstergeler
  (`volume-profile`, `trade-count` ya da tanımında `readsFootprintCells: true` olan), sabit aralıklı hacim
  profili çizimi ve aracı, mıknatıs (bir çizim aracı ya da seçili çizim varken), replay, analiz anlık
  görüntüsü isteği ve `ChartHistoryServices.analysisReadsFootprintCells(market)` true dönen host analizi.
- `runtime.needsFootprintCells()` ve `getFootprintCellConsumers()` kuralı okur. Bir okuyan sonradan
  gelince 2. aşama yalnız görünür aralık ve tamponu için, en yeni parçadan başlayarak çalışır; sola
  kaydırınca devam eder.
- Kapatmak için mount seçeneği `deferFootprintCells: false` ya da `runtime.setDeferFootprintCells(false)`;
  kapatınca ertelenmiş hücrelerin hepsi yüklenir.
- Replay hemen başlar; ertelenmiş hücreler arka planda yüklenir ve replay barlarına eklenir. Replay'den
  çıkınca hücreler yeniden ertelenir. Veri durumunda ertelenmiş hücreler
  `footprint.reason = "CELLS_DEFERRED"` ile görünür ve grafik sağlıklı sayılır.
- Sonradan gelen hücreler mum değiştirmez. Bu yüzden `updateAnalysisFromSeries` yalnız host analizi hücre
  okuyorsa (`analysisReadsFootprintCells(market) === true`) yeniden çalışır; böylece yakalama ve analiz
  anlık görüntüsü okudukları analiz revizyonunu korur.
- Hücre okunana kadar kapanmış bara gelen işlemler tutulur ve yanıtın içermedikleri hücrelere bir kez
  eklenir. En çok 10.000 işlem tutulur; sınır aşılınca en eskiler düşer ve `history.cells.deferred.trade_dropped` artar.
- Telemetri sayaçları: `history.cells.deferred` (erteleme sayısı), `history.cells.deferred.chunk` ve
  `history.cells.deferred.error`.
- Worker'da geçmişi host yükler. Worker aynı kuralı uygular ve sonuç değişince
  `main:diagnostic` ile `{ type: "footprint-cell-demand", needed, consumers, deferCells }` bildirir;
  `WorkerChartStatePatch.deferFootprintCells` ayarı köprüler. Bildirime göre hücre yüklemek hostun işidir.

## Hücreleri host'un verdiği footprint (CE #804)

Sunucunun footprint vermediği bir markette hücreleri host uygulama sağlayabilir. Mumlar her zamanki geçmiş
yolundan gelir; host yalnız hücreleri verir. Paket ağ isteği yapmaz, veri saklamaz ve hücrelerin kaynağını
bilmez. Sözleşme isteğe bağlıdır: `setHostFootprintSupport` çağrılmayan markette hiçbir şey değişmez.

```ts
import { setHostFootprintSupport } from "@pactolis/chart-engine/core/syncAllowlist";

const market = "BINANCE_FUTURES:ondousdt";
setHostFootprintSupport(market, true);        // grafik takılmadan önce; `false` geri çeker

// Geçmiş yüklendikten sonra: eksik barları en yeniden eskiye, parça parça ver.
const missing = runtime.getHostFootprintGaps(); // bar açılış zamanları, en yeni önce
const { bars, lastTradeId } = await hostCells(missing.slice(0, 100)); // host'un kendi kaynağı
const { rejected, stale } = runtime.applyHostFootprintCells({
  market,
  intervalMs: 60_000,
  priceStep: runtime.getPriceStep(),
  bars,                                       // [{ startTime, cells: [{ priceBin, buyVol, sellVol, count }] }]
  throughTradeId: lastTradeId,                // yalnız parçanın en yeni barı hâlâ açıksa
});
```

- **Karar yeri:** footprint'in seçilip seçilemeyeceğini `isFootprintAvailable(market)` söyler: ya sunucu
  izin vermiştir ya da host sağlıyordur. `isFootprintSyncAllowed` yalnız sunucuyu anlatmaya devam eder.
  Sunucunun desteklediği markette host'un beyanı etkisizdir, hücreler sunucudan gelir.
- **Kayıtlı seçim:** beyan mount'tan önce yapılırsa kayıtlı `footprint` seçimi sunucu "yok" dese de korunur.
  Beyan geri çekilince grafik mum grafiğine döner ve host'un hücreleri kalkar.
- **Hücresi gelmemiş bar** normal mum olarak çizilir. Parça gelince yalnız o parçanın barları değişir;
  mumlar, görünüm ve fiyat ölçeği yerinde kalır. Mumu henüz yüklenmemiş barın hücreleri tutulur, mum gelince takılır.
- **Geçmişle canlının birleştiği yer:** açık bar için `throughTradeId`, hücrelerin saydığı son trade
  numarasıdır. Motor canlı akıştan yalnız sonraki numaraları ekler; iki taraf çakışırsa trade iki kez sayılmaz.
  Hücreler, canlı akışın bilinen ilk trade'inden önce bitiyorsa bar `rejected` içinde döner: daha yeni
  hücrelerle yeniden verilmelidir. Kapanmış barda numara gerekmez, bar tam sayılır; numara verilmişse yalnız
  parçanın en yeni barını sınırlar.
- **Canlı barlar:** hücreler bir kez birleşince yeni barları motor kendisi sayar. Akışta trade kaybolursa
  (numara atlarsa) etkilenen barlar yeniden mum olur ve `getHostFootprintGaps()` içinde görünür.
- **Trade numarası:** birleştirme, birer birer artan numara ister; bu Binance spot ve vadeli toplu trade
  numaralarında vardır. Diğer borsalarda açık bar mum kalır, bar kapanınca hücreleri verilir.
- **Ne zaman yeniden sorulur:** geçmiş yüklemesi, zaman dilimi ya da fiyat adımı değişimi ve bağlantı
  kesintisinden sonra `getHostFootprintGaps()` okunur. Trade bar modunda (tick, hacim, range)
  `getHostFootprintGaps()` boş liste döner ve host hücreleri veri durumunu etkilemez. Zaman dilimi ve fiyat adımı değişince eski hücreler
  bırakılır; başka market, dilim ya da adım için hazırlanmış parça `stale: true` döner ve bir şey değiştirmez.
- **Bozuk veri** (sonlu olmayan fiyat, negatif hacim, bar ızgarasına uymayan zaman) `DataContractError`
  fırlatır ve parçanın hiçbir barı uygulanmaz.
- **Worker:** worker'da geçmişi ve trade'leri host yükler; hücreli barları oradan verir. Bu iki metot yalnız ana
  iş parçacığındaki `ChartRuntime` üzerindedir.
