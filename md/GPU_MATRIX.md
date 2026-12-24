# GPU ölçüm matrisi

[Çalıştırıcı](../scripts/gpu-matrix.mjs), [senaryolar](../harness/gpuMatrix/plan.mjs) ve [ölçüm döngüsü](../harness/gpuMatrix/measure.mjs) paket dışında kalır. Çalıştırıcı her satıra ayrı Chromium sayfası açar. Bir koşunun çıktıları `benchmark-results/matrix-<zaman>/` altında `results.json`, `summary.md` ve #532 için PNG dosyalarıdır.

## Çalıştırma

Yetkili ölçüm ortamında bağımlılıklar ve Playwright Chromium kurulu olmalıdır. Mevcut Chromium için `CHROMIUM_PATH` kullanılabilir.

```sh
npm run benchmark:gpu-matrix
npm run benchmark:gpu-matrix -- --quick --issue 532
npm run benchmark:gpu-matrix -- --full --issue 566 --dpr 1 --list
npm run benchmark:gpu-matrix -- --full --hardware --headed --issue 566 --dpr 1
npm run benchmark:gpu-matrix -- --preset heatmap-1 --headed
npm run benchmark:gpu-matrix -- --preset heatmap-2 --headed
npm run benchmark:gpu-matrix -- --preset heatmap-panels --headed
npm run benchmark:gpu-matrix -- --preset redraw --headed
npm run benchmark:gpu-matrix -- --preset lines --headed
```

Varsayılan kısa koşu SwiftShader ile tüm başlıkların işlevini sınar. `--quick` seçilen başlığın tüm satırlarını kısa süreyle çalıştırır. Bu iki moddan performans kararı çıkarılmaz. `--full` 60 ısınma karesi ardından her ölçüm satırını üç kez en az 30 saniye çalıştırır. #532 görsel kontrolü bir kez yapılır. Tam matris saatler sürebilir. `--issue`, `--study` ve `--dpr` ile bölünebilir. `--seconds` ve `--repeats` ölçüm süresini ve tekrar sayısını değiştirir. `--preset` tek oturumda yaklaşık 15–20 dakika süren hazır bir satır kümesini donanım modunda çalıştırır: `heatmap-1` #649'un çok grafik, depolama düzeni ve yükleme satırlarını, `heatmap-2` WebGPU hesaplama satırlarıyla #602 ve #635'in DPR 1 satırlarını içerir. `heatmap-panels` yalnız çok grafik satırlarını daha uzun ölçer ve yaklaşık 10 dakika sürer. `redraw` #643'ün satırlarını ölçer ve yaklaşık 15 dakika sürer. `lines` #757'nin çizgi adaylarını yaklaşık 10 dakikada ölçer. `--output` ile her koşu için ayrı dizin verilebilir.

`--hardware` yerel ANGLE yolunu ister. Tanınmayan veya yazılım tabanlı aygıt bu modda hata üretir. Adaptör adı sınıflandırması fiziksel cihaz envanterinin yerini tutmaz. Entegre ve harici GPU sonuçlarını ayrı saklayın. DPR 2 mobil cihaz kanıtı sağlamaz.

## Sonuçların yorumu

- [#509 ve #532](../harness/gpuMatrix/charts.mjs) gerçek ChartRuntime kullanır. #509 aynı piyasada 1, 4, 8 ve 16 grafikte üç seçeneğin birlikte kapalı ve açık olduğu programlı pan yükünü karşılaştırır. `invalidateMs` yeniden çizim talebinin maliyetidir. Kullanıcı giriş gecikmesini, canlı kuyruk çiziminin hızını ya da kaliteye geri dönüşü ölçmez. #532 yakalamaları zamanlamanın dışındadır. Canvas2D, WebGL2 runs, texture ve log runs için sıkışmış duvarın RGBA değeri ve çizim yolu denetlenir.
- [#566 ve #604](../harness/gpuMatrix/webgl.mjs) sentetik 15 dakikalık BTC hücrelerini overlay ve WebGL2 renderer üzerinden geçirir. Son 1 veya 9 mumdaki düzeltmeler 15 dakikalık veri parçalarıyla uygulanır. `paths` fiilen çizilen yolu gösterir. `cell-cap` durumunda GPU çizimi yapılmadığından süre raporlanmaz. #604 aynı piksel alanına düşen sütunları maksimumla birleştirmeyi dener. Dört sabit kareden birinin bile özeti değişirse deney `rejected-pixel-difference` olarak raporlanır. Bu sonuç adayın elenmesidir. Araştırma adayının elenmesi mevcut motorun test hatası sayılmaz.
- [#602 ve #635](../harness/gpuMatrix/webgpu.mjs) gerçek WebGPU geçişini çalıştırır. [Yalnız ölçüm sunucusundaki varyantlar](../scripts/gpu-matrix-variants.mjs) 256 mum sınırını 128, 384 veya 512 ile karşılaştırır. Diğer deney tek aralık, seyrek yazım ve en fazla dört boş kayıt üzerinden birleştirmeyi karşılaştırır. İki aday da en fazla 32 yazım yapar. Aktarım sayacı yalnız hücre tamponlarını kapsar. Uniformlar ve palet dahil değildir. Referanstan farklı piksel özeti hata üretir.
- #649 heatmap depolama adaylarını karşılaştırır. Satırlar `--study` ile seçilir.
  - `panels` gerçek ChartRuntime ile 1, 4 ve 8 grafikte heatmap'i kapalı, run yolunda ve veri dokusu yolunda kaydırır. `view=all` satırlarında 4 grafiğin her biri bütün geçmişi gösterir. Üç satır da aynı fiyat aralığını çizer. Çift numaralı tekrarlar satırları ters sırada koşar. `chartMs` tek grafiğin tek çiziminin CPU süresi, `gpuMs` aynı çizimin GPU süresidir. `chartsDrawn` bir karede çizilen grafik sayısıdır, çünkü ortak zamanlayıcı bütçeyi aşan grafikleri sonraki kareye bırakır. Heatmap'in kare maliyeti kapalı satıra göre farkın çizilen grafik sayısıyla çarpımıdır. `frameMs` ekran yenileme hızına kilitli olduğu için yalnız kare atlanıp atlanmadığını gösterir.
  - [`layouts`](../harness/gpuMatrix/layouts.mjs) aynı 4.000 barlık [sentetik defteri](../harness/gpuMatrix/cells.mjs) motorun kendi sahnesiyle (`engine`), aynı düzenin deney kopyasıyla (`chunk`) ve adaylarla çizer: 16 bit değer (`half`), yatay özet (`xlod`), kare parçalar (`tile…`) ve yalnız dolu hücreler (`sparse`). `chunk` motora, adaylar `chunk` satırına göre okunur. `half` dışında piksel farkı hata sayılır. `textureBytes` GPU belleğidir.
  - `upload` her karede tek bir 512 barlık parça (`spread`) veya bütün parçaları birden (`burst`) yükler.
  - [`compute`](../harness/gpuMatrix/compute.mjs) üretimdeki WebGPU geçişini, piksel başına en büyük değeri compute shader ile bulan adayla karşılaştırır. `wrongPixelPct` WebGL2 veri dokusu sahnesinden farklı piksellerin oranıdır.
- [#643](../harness/gpuMatrix/redraw.mjs) bir karenin ekran kartı işi bitene kadar geçen süresini (`doneMs`) gerçek ChartRuntime ile ölçer. 1600×900 tek grafikte son mum (`tail`) veya kaydırma (`pan`) karesi çizilir. WebGL2 satırları her karenin sonunda bir piksel geri okuyarak, WebGPU satırları `onSubmittedWorkDone` ile bekler. Bu bekleme her satırda aynı olduğu için tek bir satır değil, satırlar arasındaki fark okunur. `chartMs` aynı karenin CPU süresidir. `gpuMs` yalnız WebGL2 veya WebGPU sahnesinin GPU süresidir, eklenti yüzeyini kapsamaz.
  - `copies-8` kareye sekiz tam yüzey bitmap kopyası ekler. `today` satırıyla farkının sekizde biri bir kopyanın maliyetidir. `fullCopies` karedeki kopya sayısıdır.
  - `glyphs-once` WebGPU metin verisini yalnız ilk karede, `glyphs-x16` her karede 16 kez yükler. Birincisi her karede yüklemeyi bırakmanın üst sınırıdır, ikincisi yüklemenin maliyetini büyüterek ölçülebilir kılar.
  - `indicators-copied` göstergeleri çizmek yerine bir bitmap kopyalar. Göstergelerin kapanmış kısmını saklamanın üst sınırıdır, çünkü gerçek çözüm son mumu yine çizer.
  - Yazılımsal WebGPU'da tuval yerine ekran dışı bir doku kullanılır. Bu koşular yalnız işlev kontrolüdür.
- [#757](../harness/gpuMatrix/lines.mjs) aynı kareyi, göstergelerin uzun çizgilerini başka yollarla çizerek ölçer. Adaylar 20'den fazla noktası olan `stroke()` çağrılarının yerine geçer, kırpma alanını ve kesikli çizgiyi yok sayar.
  - `lines-off` çizgileri hiç çizmez, kazancın üst sınırıdır. `lines-1px` 1 piksel, `lines-1px-twice` yarım piksel arayla iki kez 1 piksel çizer. `lines-rects` her parçayı döndürülmüş dikdörtgenle, `lines-path2d` kapanmış kısmı saklanan bir `Path2D` ile çizer.
  - `lines-cached` kapanmış kısmı bir bitmap'ten kopyalar. `lines-webgl` bütün çizgileri ayrı bir WebGL tuvaline çizip bir kez, `lines-webgl-8` yedi parçada kopyalar. İkincisi her panelin katman sırasını koruyan çözümü temsil eder.
  - `wait=false` satırları ekran kartını beklemez. `frameMs` yalnız bu satırlarda uygulamadaki kare atlamasını gösterir.
- Dağılımlar p50, p95, p99 ve örnek sayısını içerir. `frameMs` ardışık rAF aralığıdır. `submitMs` CPU gönderim süresidir. WebGL2 zamanlayıcısı çizim komutlarını, WebGPU zamanlayıcısı yalnız render geçişini kapsar. İki API'nin GPU süreleri doğrudan karşılaştırılamaz. Desteklenmeyen veya boş ölçüm `null` olur. GPU zamanlayıcısı olmadan GPU kazancı iddia edilmemelidir.

Üretim kararı için gerçek cihazda tekrarlanabilir kazanç, görsel eşitlik ve canlı iş yükü kanıtı ayrıca gerekir. Sentetik WebGPU senaryoları uygulamanın hangi sıklıkla o yolu kullandığını ölçmez.
