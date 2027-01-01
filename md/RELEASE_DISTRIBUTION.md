# RELEASE_DISTRIBUTION.md — Sürüm, paket ve consumer uyumu

Kaynaklar: [package.json](../package.json) (`version`, `exports`, `files`, `repository`, `publishConfig`),
[.github/workflows/release.yml](../.github/workflows/release.yml), [.github/workflows/ci.yml](../.github/workflows/ci.yml).

## Workflow davranışı (çalıştırma varsayımı olmadan)

- `release.yml` main'e push veya manuel tetiklemeyle çalışır: `package.json` sürümünden `v<version>`
  etiketi türetir ve GitHub release varlığını `gh release view "$tag"` ile kontrol eder (salt Git tag
  varlığı koşul değildir). Release **yoksa** `check` + `test` + `check:exports` + `npm pack`
  çalıştırılır ve tarball `--generate-notes` ile `v<version>` release'ine eklenir; release zaten
  varsa adım atlanır. Paket npm registry'sine yayınlanmaz; tek dağıtım yolu release tarball'ıdır (#855).
- CI her PR/main push'ta `npm pack --dry-run` çalıştırır; bu, paketin paketlenebilirliğini ve
  `files` sözleşmesinden doğan içerik listesini gösterir, beklenen `files` sözleşmesine bağımsız
  bir assertion değildir.

## Tarball içeriği

`files` alanı yalnız `dist/**` (js + map + d.ts), `src/`, `LICENSE`, `NOTICE` ve `README.md` içerir.
`CONTRIBUTING.md` ve `md/` tarball içinde **değildir**; bu yüzden published README tarballda bulunmayan
local md dosyalarına link vermez (repo GitHub URL'si `repository` alanından doğrulanmıştır).

## Consumer uyumu

- Paket adı `@pactolis/chart-engine`, `engines.node >=22`, `type: module`, ESM-only.
- Public yüzey `exports` entry'leridir; entry eklemek/çıkarmak public API değişikliğidir
  (bkz. [CONTRACTS.md](CONTRACTS.md)). `files`/`exports` dışı modüller internal sayılır ve herhangi bir
  release'te değişebilir.
- Örnek tüketici bağımlılığı: Host uygulamanın `package.json` dosyasında GitHub release tarball URL'siyle
  (`.../releases/download/v0.23.0/pactolis-chart-engine-0.23.0.tgz`) pinlenebilir. Bu, sibling checkout
  gerektirmez; tarball `dist/` + `src/` taşıdığı için standalone tüketim mümkündür.
- Bu belge semver politikası veya yayın garantisi bildirmez; sürüm semantiği için source/manifest dışı
  karar gerekir.
- Uygulamanın fark edeceği değişiklikler kökteki [CHANGELOG.md](../CHANGELOG.md) dosyasına, sürümü artıran PR'da
  yazılır.

### 0.10.0 için gösterge geçiş notu

- `listIndicatorDefinitions()` 31 yerleşik göstergenin kataloğunu aynı sırayla senkron döndürür.
- `getIndicatorDefinition(type)` yüklenmemiş tiplerde `undefined` döndürür.
  `createIndicatorInstance(type, order)` aynı durumda hata fırlatır.
  Senkron tanım veya örnek gereken yerde önce `preloadIndicatorDefinition(type)` ya da
  `preloadIndicatorDefinitions(types)` beklenir. Doğrudan örnek oluşturmak için
  `createIndicatorInstanceAsync(type, order)` kullanılabilir.
- Grafik, kayıtlı gösterge tiplerini panel durumunda tutar ve eksik tanımlar yüklendiğinde yeniden çizer.

### 0.16.0 için kapatılan girişler

Aşağıdaki girişler artık `exports` listesinde değildir (#671). Bilinen tüketici bunları import etmiyordu;
modüller pakette iç kod olarak duruyor.

- `core/analysis/swings`, `core/analysis/tpoOrderFlowProfile`, `core/analysis/tpoProfile`
- `core/analysisSnapshotPolicy`, `core/footprintCellDemand`, `core/model/aggregateFootprintBars`
- `core/gpu/canvasTarget`, `core/gpu/gpuBackend`, `core/gpu/selectBackend`, `core/gpu/canvas2d/canvas2dSurface`,
  `core/gpu/webgl2/webgl2Surface`, `core/gpu/webgpu/webgpuDevice`, `core/gpu/webgpu/webgpuQuadPipeline`,
  `core/gpu/webgpu/webgpuSurface`: arka uç tercihi `configureGpuSettingsSource` ile verilir
- `core/tradeBars/barDuration`, `core/tradeBars/tradeBarBuilder`
- `testing/core/dataUpdateEvent`

0.16.0 ile aynı penceredeki grafikler varsayılan olarak ortak, kare bütçeli zamanlayıcıdan çizilir (#509).
Eski davranış için: [INTEGRATION.md](INTEGRATION.md#çok-panelli-düzende-kare-bütçesi-ce-509).

Worker host'ları için aynı sürümde (#731, #733): `ingress:ticks` şema 2 (`INGRESS_TICKS_STRIDE_V2`), `trade-bar-gap`
tanısı, `history:trade-bars` için `repair` yerleşimi ve `core/tradeBars/tradeBarHistory` içinde `TradeBarGapRepair`.
Ayrıntı: [INTEGRATION.md](INTEGRATION.md).

### 0.28.0 için kapatılan giriş

`core/model/cellArena` artık `exports` listesinde değildir (#863). Motorun kendisi de kullanmıyordu; kod #830 için
pakette iç modül olarak duruyor.

### 0.17.0 için kaldırılan seçenek

Kısmi çizim kaldırıldı (#735): fiyat değişince son fiyat çizgisini eski yerinde bırakıyordu ve ölçümde kazanç
göstermedi. Varsayılan çizim değişmez.

- `partialTailRedrawEnabled` mount seçeneği, worker init alanı ve worker durum alanı
- `setPartialTailRedrawEnabled()` ve `isPartialTailRedrawEnabled()`
- `chart.annotation.partial.hit` ve `chart.annotation.partial.fallback` sayaçları
