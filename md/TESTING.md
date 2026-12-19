# TESTING.md — Test ve doğrulama kapıları

Komut kaynakları: [package.json](../package.json) scripts, [scripts/run-tests.mjs](../scripts/run-tests.mjs),
[scripts/check-exports.mjs](../scripts/check-exports.mjs), [scripts/check-default-import-graph.mjs](../scripts/check-default-import-graph.mjs), [playwright.config.ts](../playwright.config.ts).

## Kapılar

| Komut | Ne yapar |
|---|---|
| `npm run check` | `tsc --noEmit` tip kontrolü |
| `npm test` | Önce `npm run build` (`tsc -p tsconfig.build.json`), sonra `node --test` ile `tests/**/*.test.mjs` unit suite'i; Node 22/23+ isolation flag farkını `scripts/run-tests.mjs` çözümler |
| `npm run check:exports` | `exports` listesindeki her entry'nin var olduğunu ve yüklendiğini doğrular |
| `npm run check:default-import-graph` | [scripts/check-default-import-graph.mjs](../scripts/check-default-import-graph.mjs), `dist/features/chart/ChartRuntime.js` ve `dist/features/chart/worker/chartWorkerRuntime.js` statik import grafiklerinde opsiyonel GPU/heatmap modüllerinin (`heatmapGpuRenderer`/`heatmapGpuShaders`, `webgpuDevice`/`webgpuSurface`, `heatmapOverlay`) ve varsayılan kapalı özellik modüllerinin (`heikinAshi`, `bookProfileController`, `higherTimeframeOhlc`, `chartMemoryDiagnostics`; CE #574, ilk kullanımda `import()` ile yüklenir) bulunmadığını ve `dist/core/**` altından `dist/features/**` içine sıfır statik runtime import olduğunu doğrular. Modül ve bayt sayılarını raporlar. |
| `npm run check:browser` | `tsc -p tsconfig.browser.json` |
| `npm run test:browser` | Playwright ([playwright.config.ts](../playwright.config.ts)); 5 proje tanımlar: `default` (`chart-multi-market-census.spec.ts`, `heatmap-pan-benchmark.spec.ts` ve `chart-hidden-tab-recovery.spec.ts` hariç tüm `tests/browser/*.spec.ts`), `lifecycle` (`chart-hidden-tab-recovery.spec.ts`), `heatmap-pan-benchmark` (`heatmap-pan-benchmark.spec.ts`), `census` (core census spec'leri, `/#308 (L[2-9]\|Tam)/` hariç) ve `census-load` (yüklü senaryolar: `/#308 (L[2-9]\|Tam)/`) |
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
hidden-tab recovery ve native capture davranışlarını sınar.
`chart-multi-market-census.spec.ts` çoklu-market census ve endurance profillerini içerir; endurance
`CHART_ENDURANCE_MINUTES`/`CHART_ENDURANCE_PROFILE` ile koşar.

Endurance kanıt ayrımı (.github/workflows/chart-endurance.yml): **trade doğruluğu gate'tir**
(`stages.financial === "passed"`, terminal `PASS`, declared source SHA eşleşmesi zorunlu); heap ve
latency değerleri yalnız **raporlanır**, bunlar correctness gate'i değildir. Doğrulanmış bir
latency/heap iyileşme iddiası için yüklenen `endurance-evidence.json` artifact'ı gerekir; artifact yoksa
o ölçüm "çalıştı/GREEN" sayılmaz.

## CI ve artifact kapsamı

[.github/workflows/ci.yml](../.github/workflows/ci.yml): PR + main push, Node 22/24/26 matrisinde
`check` + `test` + `check:exports` + `check:default-import-graph` + `npm pack --dry-run` çalıştırır.
Yalnız PR'larda (`pull_request`) çalışan üç ayrı tarayıcı işi bulunur: 3 shard'lı `browser` job (`--project=default`, `--shard=1/3`, `2/3`, `3/3`, önce `check:browser`), ayrı `lifecycle` job (`--project=lifecycle --workers=1`, önce `check:browser`) ve tek `census` job (`--project=census --workers=1`); üçü de yalnız `changes` sonrası, birbirine paralel başlar — main push'ta browser/lifecycle/census koşmaz.
PR'da hangi spec/job'ların koşacağını, Node matrisini beklemeden başlayan kısa `changes` job'u [scripts/select-ci-tests.mjs](../scripts/select-ci-tests.mjs) ile değişen dosyalardan seçer (`browser`, `browser_specs`, `census`, `lifecycle` çıktıları); önce güvenlik: `src/**`, `harness/**`, `package*.json`, Playwright/Vite/tsconfig ayarları, `ci.yml`, seçici ve paylaşılan browser test desteği (`tests/browser/support/**` veya bir spec'in import ettiği her test modülü) değişince bütün browser testleri, `lifecycle` ve `census` koşar, çünkü spec'ler motora `page.goto("/harness/...")` ile çalışma anında da ulaşır ve statik import taraması bunu göremez. Yalnız bir spec değiştiyse yalnız ilgili spec/proje koşar; dokümantasyon, Node unit testleri ve diğer workflow'lar browser testi seçmez. Bilinmeyen yol, okunamayan diff veya şüpheli dosya adı her şeyi koşturur. Node matrisi her PR'da tam koşar.
`CI result` job'u tüm işleri (`test`, `changes`, `browser`, `lifecycle`, `census`) toplar: koşup düşen veya iptal edilen job varsa kırmızı, atlanan job yeşil sayılır.
`#308 L2-L9` ve `#308 Tam` report-only profilleri `census-load` projesine aittir (Census Load: nightly).
Artifact'lar:
- `browser`: yalnız failure durumunda `test-results/` klasörünü `playwright-results-shard-<idx>` (`strategy.job-index`) olarak yükler.
- `lifecycle`: yalnız failure durumunda `test-results/` klasörünü `lifecycle-results` olarak yükler.
- `census`: failure durumunda `census-results` (`test-results/`) ve her koşuda (`if: always()`, `if-no-files-found: error`) `census-evidence` (`test-results/**/census-evidence.json`) artifact'ını yükler.

[.github/workflows/chart-endurance.yml](../.github/workflows/chart-endurance.yml): weekly 60 dk 4L2
koşusu; manuel koşu exact 40-hex `source_sha` ister, fork PR explicit SKIP sayılır (fork PR'de
workflow kaynak tarafında exit 1 ile reddeder; bu durumda GitHub job'ının başarılı/skipped görünmesi
gate kabulü değildir), yalnız
`endurance-evidence.json` (≤256 KiB) artifact olarak yüklenir.
