# TESTING.md — Test ve doğrulama kapıları

Komut kaynakları: [package.json](../package.json) scripts, [scripts/run-tests.mjs](../scripts/run-tests.mjs),
[scripts/check-exports.mjs](../scripts/check-exports.mjs), [scripts/check-default-import-graph.mjs](../scripts/check-default-import-graph.mjs), [playwright.config.ts](../playwright.config.ts).

## Kapılar

| Komut | Ne yapar |
|---|---|
| `npm run check` | `tsc --noEmit` tip kontrolü |
| `npm test` | Önce `npm run build` (`dist/` temizliği, `tsc -p tsconfig.build.json` ve `node scripts/stamp-engine-version.mjs`), sonra `node --test` ile `tests/**/*.test.mjs` unit suite'i; Node 22/23+ isolation flag farkını `scripts/run-tests.mjs` çözümler |
| `npm run check:exports` | `exports` listesindeki her entry'nin var olduğunu ve yüklendiğini doğrular |
| `npm run check:default-import-graph` | [scripts/check-default-import-graph.mjs](../scripts/check-default-import-graph.mjs), `dist/features/chart/ChartRuntime.js` ve `dist/features/chart/worker/chartWorkerRuntime.js` statik import grafiklerinde opsiyonel GPU/heatmap modüllerinin (`heatmap(Gpu)Renderer`/`heatmap(Gpu)Shaders`, `webgpuDevice`/`webgpuSurface`, `heatmapOverlay`), varsayılan kapalı özellik modüllerinin (`heikinAshi`, `bookProfileController`, `higherTimeframeOhlc`, `chartMemoryDiagnostics`; CE #574, ve `features/drawings/extendedDrawingTools` ile `patternTools`; CE #785, ilk kullanımda `import()` ile yüklenir) ve `FORBIDDEN_TRADE_BAR_MODULES` modüllerinin (CE #533: `core/tradeBars/{tradeBarBuilder,tradeBarContract,tradeBarHistory,tradeBarSupport,barDuration}`, `features/chart/ChartTradeBarController`, `features/indicators/{tradeBarIndicatorGate,builtins/barDuration}`) bulunmadığını, `dist/core/**` altından `dist/features/**` içine sıfır statik runtime import olduğunu ve `features/indicators/registry.js` dosyasının `builtins/` modüllerini talep üzerine yüklediğini doğrular. Modül ve bayt sayılarını raporlar. |
| `npm run check:browser` | `tsc -p tsconfig.browser.json` |
| `npm run test:browser` | Playwright ([playwright.config.ts](../playwright.config.ts)); 5 proje tanımlar: `default` (`chart-multi-market-census.spec.ts`, `heatmap-pan-benchmark.spec.ts` ve `chart-hidden-tab-recovery.spec.ts` hariç tüm `tests/browser/*.spec.ts`), `lifecycle` (`chart-hidden-tab-recovery.spec.ts`), `heatmap-pan-benchmark` (`heatmap-pan-benchmark.spec.ts`), `census` (core census spec'leri, `/#308 (L[2-9]\|Tam)/` hariç) ve `census-load` (yüklü senaryolar: `/#308 (L[2-9]\|Tam)/`) |
| `npm run benchmark:engine-worker` | [scripts/engine-worker-benchmark.mjs](../scripts/engine-worker-benchmark.mjs): aynı grafikleri ana thread'de ve worker'da ölçer; ayrıntı aşağıda, "Worker karşılaştırması" bölümünde |
| `npm run harness` | Vite ile `harness/index.html`'i servis eder |

## Unit testler

`tests/*.test.mjs` Node `--test` ile çalışır; chart pipeline/history/repair invariants
(`chartHistoryContractGuards`, `chartRepairBoundaries`, `chartHistoryFlushInvariant`), interaction
policy (`chartInteractionPolicy`, `chartWheelPolicy`), render/scene (`chartScene`, `chartSessionSurfaces`)
ve analiz/indikatör hesaplarını kapsar. Ekrana uyarlama seçenekleri `chartDisplayOptions`, `hudLayout`,
`compactChartRender` ve `chartSessionPixelRatioCap` testlerindedir.

## Browser testler ve census/endurance

`tests/browser/` spec'leri harness sayfası üzerinden gerçek Chromium'da chart mount, pointer/keyboard
ownership, dokunma (kayıt tutan hostla sentetik pointer event'leri ve Chromium dokunma emülasyonuyla
gerçek `touch-action`/pinch/uzun basma), ekrana uyarlama seçenekleri (`chart-display-options.spec.ts`: compact
yerleşim, piksel oranı sınırı, WebGL öznitelikleri, WebGL2 alınamayan mount'un sayacı, telefonda bar özetinin sarılması), dispose timer,
hidden-tab recovery ve native capture davranışlarını sınar. Fiyat ekseninin yumuşak geçişi
`smooth-price-axis-851.spec.ts`'tedir; geçiş istemeyen bir spec harness'i `?smoothaxis=0` ile açar.
`engine-worker-842.spec.ts` aynı gerçek girdiyi ana thread'deki ve worker'daki grafiğe verir ve aynı sonucu bekler
(kaydırma, eksen, tekerlek, dokunma, çizim, klavye, üç GPU arka ucunun görüntüsü), ayrıca boyut, DPR, gizli sayfa,
bağlam kaybı, kapatma ve çökme yollarını dener.
`chart-multi-market-census.spec.ts` çoklu-market census ve endurance profillerini içerir; endurance
`CHART_ENDURANCE_MINUTES`/`CHART_ENDURANCE_PROFILE` ile koşar.

Endurance kanıt ayrımı (.github/workflows/chart-endurance.yml): **trade doğruluğu gate'tir**
(`stages.financial === "passed"`, terminal `PASS`, declared source SHA eşleşmesi zorunlu); heap ve
latency değerleri yalnız **raporlanır**, bunlar correctness gate'i değildir. Doğrulanmış bir
latency/heap iyileşme iddiası için yüklenen `endurance-evidence.json` artifact'ı gerekir; artifact yoksa
o ölçüm "çalıştı/GREEN" sayılmaz.

## Worker karşılaştırması

`npm run benchmark:engine-worker` 1, 4 ve 8 grafiği ana thread'de, worker başına en çok üç grafikle ve grafik başına bir
worker'da üçer kez ölçer (CE #842, #848). Ekran kartı ister: yazılımsal çizimde ölçmeden çıkar (kod 3), `--software` yalnız
komutu dener ve sonucu "hız kanıtı değil" diye işaretler. Playwright'ın Chromium'u kurulu değilse kurulu Chrome veya Edge'i
açar. Bütün ölçüm en çok 25 dakikadır (`--minutes`), sığmayan koşular yapılmaz ve raporda yazar.

- **Yükler:** `light` yalnız footprint'tir, ilk sürümün yüküyle aynıdır. `heavy` footprint, emir defteri heatmap'i ve beş
  indikatördür (`volume`, iki `volume-profile`, `live-trade-bubbles`, `cvd`). İkisinde de canlı işlem akar. Verisi
  [harness/liveChartData.mjs](../harness/liveChartData.mjs)'tedir, GPU deneyleri de onu kullanır.
- **Çizildi mi:** yoğun yükte her koşunun sonunda grafik bir kez bütün, bir kez de her parçası olmadan çizilir. Pikselleri
  değiştirmeyen parça çizilmemiş demektir ve koşu hata verir.
- **Girdi:** fare olayları sabit hızda gider (`--rate`), yanıt beklenmez. Modların çizdiği girdi sayısı %5'ten çok ayrılırsa
  rapor geçersiz sayılır.
- **Meşguliyet:** sayfanın ve worker'ların saniyede kaç ms iş yaptığı, tarayıcının kendi izinden (`RunTask`). Kısa işler de
  sayılır. Uzun kareler (`long-animation-frame`) ve 50 ms'yi aşan işler ayrıca yazılır. Uzun kare, sayfanın kodu bitince
  biter; canvas'ın tarayıcıya verilmesi içinde değildir, yalnız meşguliyette ve en uzun işte görünür. Yazılımsal çizimde
  sürenin çoğu oradadır, bu yüzden meşgul bir sayfada uzun kare sayısı 0 çıkabilir.
- **Girdiden ekrana:** fare olayından, çizimi taşıyan karenin ekrana konmasına kadar. İki modda da aynı yerde biter
  (`Display::DrawAndSwap`, tarayıcının izinden); ekranın kendi gecikmesi içinde değildir. "Input to drawn canvas" daha erken
  biter: canvas çizilmiştir ama tarayıcı onu henüz almamıştır. İki kare arasında çizilen worker canvas'ı bir sonraki kareyi
  bekler, bu yüzden hız kararı bu değerle verilmez. İzde çizimlerin %95'i bulunamazsa değer boş kalır ve rapor geçersiz sayılır.
- **Kareler:** aralığın p50'si, p95'i ve ekranın kare süresinin bir buçuk katını aşanların oranı; dağılım `results.json`
  içindedir. Grafik kareleri çizen thread'in kendi `requestAnimationFrame` döngüsünden ölçülür.
- **Bellek:** karşılaştırılan sayı JavaScript belleğidir. Tarayıcı canvas belleğini yalnız sayfada sayar, bu yüzden ayrı durur.
- **Tanı:** bir grafik büyük ve küçük, üç canvas'ı ve yalnız sahne canvas'ı gösterilerek ölçülür. Geciken kare küçük grafikte
  kayboluyorsa neden canvas'ın boyutu, tek canvas'ta kayboluyorsa sayısıdır. `--no-diagnosis` bu bölümü atlar.

`benchmark-results/engine-worker/results.json` ve `summary.md` her koşudan sonra yazılır. Bir koşu düşerse rapora geçer, yeni
tarayıcıyla sıradaki koşu başlar ve komut sonunda hata koduyla çıkar.
`tests/browser/engine-worker-benchmark-848.spec.ts` bilerek yavaşlatılan sayfanın görüldüğünü, yoğun yükün iki yerde de
çizildiğini, çizilmeyen heatmap'in koşuyu düşürdüğünü ve kare arasında çizilen canvas'ın ekranı beklediğini dener.

## CI ve artifact kapsamı

[.github/workflows/ci.yml](../.github/workflows/ci.yml): PR + main push, Node 22/24/26 matrisinde
`check` + `test` + `check:exports` + `check:default-import-graph` + `npm pack --dry-run` çalıştırır.
Yalnız PR'larda (`pull_request`) çalışan dört ayrı tarayıcı işi bulunur: 3 shard'lı `browser` job (`--project=default`, `--shard=1/3`, `2/3`, `3/3`, önce `check:browser`), ayrı `lifecycle` job (`--project=lifecycle --workers=1`, önce `check:browser`), iki parçalı `census` job (`--project=census --workers=1`; `burst` parçası yalnız `#308 burst` senaryosunu, `rest` parçası kalan bütün census testlerini koşar, CE #845) ve kaydırma performansını ölçen `pan` job; dördü de yalnız `changes` sonrası, birbirine paralel başlar — main push'ta hiçbiri koşmaz.
PR'da hangi spec/job'ların koşacağını, Node matrisini beklemeden başlayan kısa `changes` job'u [scripts/select-ci-tests.mjs](../scripts/select-ci-tests.mjs) ile değişen dosyalardan seçer (`browser`, `browser_specs`, `census`, `lifecycle`, `pan` çıktıları); önce güvenlik: `src/**`, `harness/**`, `package*.json`, Playwright/Vite/tsconfig ayarları, `ci.yml`, seçici ve paylaşılan browser test desteği (`tests/browser/support/**` veya bir spec'in import ettiği her test modülü) değişince bütün browser testleri, `lifecycle`, `census` ve `pan` koşar, çünkü spec'ler motora `page.goto("/harness/...")` ile çalışma anında da ulaşır ve statik import taraması bunu göremez. Yalnız bir spec değiştiyse yalnız ilgili spec/proje koşar; dokümantasyon, Node unit testleri ve diğer workflow'lar browser testi seçmez. Bilinmeyen yol, okunamayan diff veya şüpheli dosya adı her şeyi koşturur. Node matrisi her PR'da tam koşar.
`CI result` job'u tüm işleri (`test`, `changes`, `browser`, `lifecycle`, `census`, `pan`) toplar: koşup düşen veya iptal edilen job varsa kırmızı, atlanan job yeşil sayılır.
`#308 L2-L9` ve `#308 Tam` report-only profilleri `census-load` projesine aittir (Census Load: nightly).
Artifact'lar:
- `browser`: yalnız failure durumunda `test-results/` klasörünü `playwright-results-shard-<idx>` (`strategy.job-index`) olarak yükler.
- `lifecycle`: yalnız failure durumunda `test-results/` klasörünü `lifecycle-results` olarak yükler.
- `census`: failure durumunda `census-results-<parça>` (`test-results/`) ve her koşuda (`if: always()`, `if-no-files-found: error`) `census-evidence-<parça>` (`test-results/**/census-evidence.json`) artifact'ını yükler; parça `burst` veya `rest`.
- `pan`: her koşuda ölçüm raporlarını ve `comparison.json` dosyasını `pan-benchmark` olarak yükler.

### Kaydırma performans karşılaştırması (CE #679)

`pan` job'u [scripts/pan-regression-check.mjs](../scripts/pan-regression-check.mjs) ile
`heatmap-pan-benchmark` projesini PR'ın tabanında ve PR'da aynı makinede dönüşümlü ikişer kez koşar (`--runs 2`). Sonuç
"SLOWER" çıkarsa üçüncü tur kendiliğinden koşar ve karar üç turla verilir (CE #845). Grafik sayısı
ve aşama (durağan, kaydırma, yakınlaştırma, canlı güncelleme) başına ortanca kare süreleri karşılaştırılır.
Bir aşama ancak şu üçü birlikte olursa işi düşürür: ortanca oranı en az 1,3; fark en az 0,5 ms; PR'ın en hızlı
koşusu bile tabanın en yavaş koşusundan yavaş. Ölçümün kendisi (spec veya fixture) değiştiyse karşılaştırma
yapılmaz, yalnız PR sürümü bir kez koşar. Tablo iş özetine yazılır.

GitHub'ın barındırdığı makinelerde GPU yoktur, Chromium SwiftShader kullanır. Bu kapı ana iş parçacığındaki
gerilemeleri yakalar, shader maliyetini ölçmez. Gerçek GPU ölçümü için GPU'lu bir makinede
`npm run benchmark:heatmap-pan` koşulur.

Yerelde aynı karşılaştırma: `git worktree add ../base origin/main`, orada `npm ci`, sonra
`node scripts/pan-regression-check.mjs --base ../base`.

[.github/workflows/chart-endurance.yml](../.github/workflows/chart-endurance.yml): weekly 60 dk 4L2
koşusu; manuel koşu exact 40-hex `source_sha` ister, fork PR explicit SKIP sayılır (fork PR'de
workflow kaynak tarafında exit 1 ile reddeder; bu durumda GitHub job'ının başarılı/skipped görünmesi
gate kabulü değildir), yalnız
`endurance-evidence.json` (≤256 KiB) artifact olarak yüklenir.
