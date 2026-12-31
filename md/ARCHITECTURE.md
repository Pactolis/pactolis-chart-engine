# ARCHITECTURE.md — Chart Engine

`@pactolis/chart-engine`, UI framework/bundler/storage varsayımı olmayan canvas chart motorudur.
Network erişimi yoktur: veri, ayar, metin ve callback'ler host tarafından port'larla verilir
(bkz. [INTEGRATION.md](INTEGRATION.md)).

## Katmanlar

```text
src/
├── core/     framework-bağımsız model, analiz, timeframe, render primitives ve scene sahipliği
│   ├── engine/view.ts              View/scale/coordinate modeli
│   ├── render/scene/chartScene.ts  surface/stage/invalidation sahipliği
│   ├── timeframes.ts               timeframe ayrıştırma ve base-interval seçimi
│   └── model/, analysis/ (positionLadder, expectedMove vb.), gpu/, orderbookHeatmap/
└── features/ chart runtime, worker, input, history pipeline, drawings, indicators, orderbook, replay
    ├── chart/ChartRuntime.ts       per-panel lifecycle facade (ana thread'de ve engine worker'da aynı dosya)
    ├── chart/engineWorker/         ChartRuntime'ı worker'da çalıştıran iki uç: sayfa ve worker (CE #842)
    ├── chart/worker/               OffscreenCanvas + DedicatedWorker runtime ve köprüler
    └── indicators/builtins/        yerleşik indikatörler (ör. liveTradeBubbles)
```

`features/chart/ChartRuntime.ts` panel başına bağımsız render/data collaborator'larını kompose eder;
mutasyon içeren state makineleri capability controller'larda yaşar (`ChartSession`, `ChartDataPipeline`,
`ChartHistoryController`, `ChartInputController`, `ChartRenderCoordinator`, `ChartSyncController`).
Fonksiyonel iş birimleri `src/core/` altında tutulur.

### Tek motor, iki çalışma yeri (CE #842)

`ChartRuntime`, `ChartSession` ve `ChartInputController` hem ana thread'de hem worker'da aynı kaynaktan
çalışır ve hangisinde olduklarını bilmez. Sayfadan gereken her şeyi yüzey arayüzlerinden isterler:

| Arayüz | Ne sorar | Sayfadaki cevap | Worker'daki cevap |
|---|---|---|---|
| `SurfaceRealm` ([surfaceRealm.ts](../src/core/surface/surfaceRealm.ts)) | kare, piksel oranı, görünürlük, adres | `core/surface/domSurface.ts` | `engineWorker/workerPanelSurface.ts` |
| `ChartPanelSurface`, `ChartInputSurface` ([chartPanelSurface.ts](../src/features/chart/chartPanelSurface.ts)) | canvas'lar, panel boyutu, girdi, imleç, odak | `chart/chartDomSurface.ts` | aynı dosya |
| `IndicatorSurface` ([indicatorSurface.ts](../src/features/indicators/indicatorSurface.ts)) | ayar penceresi, bölme sürükleme | `indicators/indicatorDomSurface.ts` | aynı dosya |

- `document`, `window`, `createElement`, `ownerDocument` ve `defaultView` yalnız tablodaki üç sayfa dosyasında ve
  `engineWorkerHost.ts`'te geçer. Kuralı [tests/surfaceBoundary842.test.mjs](../tests/surfaceBoundary842.test.mjs) korur.
- Sayfa tarafı (`engineWorkerHost.ts`, `enginePanelInput.ts`) öğeleri tutar, tarayıcıya anında cevap verir
  (`preventDefault`, pointer capture, dokunmada odak) ve girdiyi düz veri olarak yollar. Jest kararı vermez.
- `engineInputQueue.ts` sırayı korur. Worker meşgulken yalnız art arda gelen `pointermove`'lar ve bir zoom adımını
  aşmayan `wheel`'ler birleşir; basma, bırakma, iptal ve tuşlar hiç birleşmez.
- `engineWorkerFrames.ts` worker'ın kare saatidir: girdi işlenince bekleyen kareyi hemen çalıştırır, kare başına bir kez
  (CE #848). Girdi yokken tarayıcının `requestAnimationFrame`'iyle aynıdır. Ana thread'de kullanılmaz.
- Mesajlar [engineWorkerProtocol.ts](../src/features/chart/engineWorker/engineWorkerProtocol.ts)'tedir: girdi, yüzey,
  çıktı olayları ve yaşam döngüsü. Durum okuma, komut ve veri mesajları burada yoktur (CE #843).
- `chart/worker/` altındaki eski worker motoru ayrıdır ve bu yoldan etkilenmez.

### Worker-First Mimari ve Yeni Public Modüller

- **DedicatedWorker / `OffscreenCanvas` yolu (`src/features/chart/worker/`):**
  - `offscreenSurfaceAdapter.ts` (`OffscreenCanvasOwnershipManager`): 3 fiziksel yüzeyin (`gpu-scene`, `annotation`, `interaction`) tek-transfer (`transferControlToOffscreen`) sahipliğini ve context loss / re-home durumunda `<canvas>` yenileyip yeniden transfer edilmesini yönetir.
  - `workerRuntimeAdapter.ts` (`WorkerChartHostBridge`): ana iş parçacığından girdi, boyutlandırma, durum güncellemesi ve korelasyonlu asenkron sorguları (`requestHitTest`, `requestTooltip`, `requestCapture`) iletir.
  - `chartWorkerRuntime.ts` (`ChartWorkerPanelRuntime`, `ChartWorkerHostPool`) ve `workerProtocol.ts`: `mainPort`, `historyPort` ve `ingressPort` `MessageChannel` port'ları üzerinden zero-relay worker ↔ worker history/canlı akış ve panel başı render/tanılama (`getDiagnostics()`) çalıştırır.
- **Public analiz, timeframe ve indikatör modülleri:**
  - [src/core/timeframes.ts](../src/core/timeframes.ts): listelenmiş ve özel timeframe ayrıştırma (`parseTimeframeInputResult`), UTC 24 saat bölen doğrulaması ve backend base timeframe eşlemesi (`selectBaseTimeframe`, `MAX_CUSTOM_TIMEFRAME_DAYS`).
  - [src/core/analysis/positionLadder.ts](../src/core/analysis/positionLadder.ts): `long-position` / `short-position` çizimleri için ücret duyarlı çok kademeli giriş merdiveni (`calculatePositionEntryLadder`, `formatLadderOrders`).
  - [src/core/analysis/expectedMove.ts](../src/core/analysis/expectedMove.ts): opsiyon volatilite vade yapısından toplam-varyans enterpolasyonuyla beklenen hareket yüzdesi ve sigma bandı hesabı (`computeExpectedMovePct`, `computeExpectedMoveBand`).
  - [src/features/indicators/builtins/liveTradeBubbles.ts](../src/features/indicators/builtins/liveTradeBubbles.ts): canlı işlem ve likidasyon baloncukları, `fixed`/`auto` eşik modu (`evaluateLiveTradeThresholds`), sınırlı halka tampon ve kümeleme/hit-test.

## Render: GpuSurface (WebGPU / WebGL2 / Canvas2D) + Canvas2D, üç surface

`src/core/render/scene/chartScene.ts` üç fiziksel surface tanımlar:

- `gpu-scene` — `GpuSurface` arayüzü arkasında soyutlanmış birincil sahne (`WebGpuSurface`, `WebGl2Surface`, `Canvas2dSurface`; varsayılan ayar `DEFAULT_GPU_SETTINGS.backend = "webgl2"` olup `?gpu=auto|webgpu|webgl2|canvas2d` veya `configureGpuSettingsSource` ile yapılandırılır; `nativeCapture.ts` ise `requestCapture()` veya `getChartWebGl2Context` ile çalışır),
- `annotation` — Canvas2D annotations/drawings and latest-bar HUD (tail-dependent).
- `interaction` — Canvas2D crosshair and pointer controls; fixed-viewport tail updates keep it clean unless the active crosshair selects the changing tail bar.

Render stage → surface eşlemesi `surfaceForStage`, veri güncellemesi → `ChartChange` eşlemesi
`chartChangeForDataUpdate`, değişim kümesi → dirty surface eşlemesi
`surfaceDirtyForChanges` ile yapılır. Rendering demand-driven'dır: idle'da sürekli RAF dönmez;
`ChartSession` invalidation bayraklarına göre ilgili surface'leri yeniden çizilir
([tests/chartScene.test.mjs](../tests/chartScene.test.mjs),
[tests/chartSessionSurfaces.test.mjs](../tests/chartSessionSurfaces.test.mjs); browser tarafı için
[tests/browser/chart-invalidation-scope.spec.ts](../tests/browser/chart-invalidation-scope.spec.ts)).

WebGPU arka ucunda `device.lost` veya `uncapturederror` gerçekleştiğinde sistem otomatik olarak `webgl2`
arka ucuna düşer. WebGL context loss durumunda CPU state korunur, GPU state invalidate edilir ve restore
sonrası yeniden kurulur; bağlam geri yükleme zaman aşımına uğrarsa (5 saniye) `replaceSurface` ile
`Canvas2dSurface` yüzeyine düşüş sağlanır ([tests/chartNativeCapture.test.mjs](../tests/chartNativeCapture.test.mjs),
[tests/browser/chart-native-capture.spec.ts](../tests/browser/chart-native-capture.spec.ts)).

## Mount/dispose ownership

- `ChartRuntime` yalnız `mountChartRuntime(...)` üzerinden kurulur; `dispose()` tüm timer, listener,
  RAF ve host kaydını geri alır (`chartHost().unregisterRuntime`).
- Host, grafikler arasında tek bir `DrawingManager` paylaşır ve manager en son çizen grafiğin view ile
  zaman eşlemesini tutar; bu eşleme grafiğin serisine ulaşır. `dispose()` bu grafiğin bağlamını
  `releaseHitTestContext(view)` ile bırakır, başka bir grafiğin bağlamına dokunmaz. Aksi halde en son
  kapanan grafik, başka biri çizene kadar bellekte kalır
  ([tests/drawingHitTestContextRelease.test.mjs](../tests/drawingHitTestContextRelease.test.mjs),
  [tests/browser/chart-dispose-drawing-context.spec.ts](../tests/browser/chart-dispose-drawing-context.spec.ts)).
- Port'lar mount'tan önce configure edilmelidir; configure edilmemiş port kullanımı açıkça hata verir
  (örn. `src/features/chart/chartDataSource.ts`).
- Host, runtime lifecycle kaydını `src/features/chart/chartHost.ts` port'u üzerinden alır.

## GPU Arka Uç Mimarisi ve Fallback Zinciri (Issue #20)

Motorun fiziksel GPU sahnesi tek bir arayüzün (`GpuSurface`) arkasında soyutlanmıştır:
- `webgpu` — `WebGpuSurface`: WGSL shader'ları, paylaşımlı tekil cihaz (`WebGpuDeviceHandle`), GPU-native boru hatları (`WebGpuNativeScenePipeline`, `WebGpuNativeHeatmapPipeline`, `WebGpuNativeGlyphPipeline`) ve immediate-mode yedek quad boru hattı (`WebGpuQuadPipeline`).
- `webgl2` — `WebGl2Surface`: GLSL ES 3.0 tabanlı instanced `QuadBatch`.
- `canvas2d` — `Canvas2dSurface`: Başsız veya WebGL/WebGPU desteklemeyen ortamlarda tam işlevsel CPU yedek arka ucu.

### Seçim ve Otomatik Düşüş (Fallback) Zinciri:
Arka uç tercihi yapılandırma veya `?gpu=auto|webgpu|webgl2|canvas2d` URL parametresi ile belirlenir:
1. `webgpu` seçildiğinde sistem `requestWebGpuDevice()` ile cihaz edinmeyi dener; cihaz edinilemezse veya cihaz kaybı (`device.lost`, `uncapturederror`) gerçekleşirse otomatik olarak `webgl2` arka ucuna düşer.
2. `webgl2` kullanılamazsa veya bağlam geri yükleme zaman aşımına uğrarsa (5 saniye) `Canvas2dSurface` yüzeyine düşüş sağlanır (`replaceSurface`).
3. Tüm geçişler, tanılamalar (`GpuDiagnostics`: sayaçlar, p50/p95 kare süreleri, düşüş nedenleri) üzerinden izlenir ve `copyGpuDiagnosticsJson()` ile dışa aktarılabilir.

### WebGPU Native ve Immediate Boru Hatları:
- **GPU-native sahne (`WebGpuNativeScenePipeline`, [src/core/gpu/webgpu/webgpuNativeScenePipeline.ts](../src/core/gpu/webgpu/webgpuNativeScenePipeline.ts)):** `BarRecord` (32 B) ve `CellRecord` (16 B) verilerini kalıcı `GPUBufferUsage.STORAGE` tamponlarında tutar; `COMPUTE_STATS_WGSL`, `COMPUTE_PIXEL_BUCKET_WGSL` ve `COMPUTE_MERGED_CELLS_WGSL` compute shader'larıyla GPU tarafında indirgeme/LOD üretir; canlı tail ve bar devri (append) güncellemelerinde `device.queue.writeBuffer` ile kısmi (partial/incremental) tampon yüklemesi yapar, pan/zoom karelerinde 0 bayt veri yükler (ayrıntı: [WEBGPU_GPU_NATIVE_ARCHITECTURE.md](WEBGPU_GPU_NATIVE_ARCHITECTURE.md)).
- **GPU-native resident heatmap (`WebGpuNativeHeatmapPipeline`, [src/core/gpu/webgpu/webgpuNativeHeatmapPipeline.ts](../src/core/gpu/webgpu/webgpuNativeHeatmapPipeline.ts)):** Kalıcı storage-buffer tabanlı `NATIVE_RESIDENT_HEATMAP_WGSL` yoluyla vertex shader içinde ekran projeksiyonu ve palet renklendirmesi yapar; gerektiğinde CPU-konumlu `NATIVE_HEATMAP_WGSL` veya CPU fallback'ine döner.
- **SDF glyph metin boru hattı (`WebGpuNativeGlyphPipeline`, [src/core/gpu/webgpu/webgpuNativeGlyphPipeline.ts](../src/core/gpu/webgpu/webgpuNativeGlyphPipeline.ts)):** EDT tabanlı SDF glyph atlası (`1024×64`, 24 B instanced kayıt) ile footprint hücre metinlerini doğrudan WebGPU render pass'i içinde çizer.
- **Immediate-mode yedek (`WebGpuQuadPipeline`, [src/core/gpu/webgpu/webgpuQuadPipeline.ts](../src/core/gpu/webgpu/webgpuQuadPipeline.ts)):** GPU-native yolun devre dışı veya uygunsuz olduğu sahnelerde (ör. log ölçek, `tpo`, `footprintProfile`, tampon sınırı aşımı) `GPUBufferUsage.VERTEX | COPY_DST` instanced vertex tamponu ve tam buffer yüklemesiyle çalışır.

### Performans Telemetrisi ve Zamanlama Sınırları:
- `src/core/performanceTelemetry.ts` ve `src/features/chart/ChartSession.ts` üzerinden 3 yüzey (`gpu-scene`, `annotation`, `interaction`) ve frame render süreleri (`chart.surface.gpu.draw.ms`, `chart.surface.annotation.draw.ms`, `chart.surface.interaction.draw.ms`, `chart.frame.render.ms`) CPU tarafında `performance.now()` ile ölçülür.
- **WebGPU `timestamp-query`:** [src/core/gpu/webgpu/webgpuDevice.ts](../src/core/gpu/webgpu/webgpuDevice.ts) adaptör destekliyorsa `requiredFeatures: ["timestamp-query"]` ile cihaz ister (`supportsTimestampQuery`). `WebGpuNativeScenePipeline` non-blocking 2-slot sorgu halkasıyla compute ve render pass donanım sürelerini `chart.gpu.timestamp.compute.ms` ve toplam `chart.gpu.timestamp.ms` olarak kaydeder.
- **Kalan sınırlar:** WebGL2 tarafında `EXT_disjoint_timer_query_webgl2` ve tüm arka uçlarda ortak alt-stage (`gpu-background`, `gpu-series`, `gpu-signal`) donanım zaman kırılımı bulunmamaktadır.
