# GPU ölçüm matrisi

[Çalıştırıcı](../scripts/gpu-matrix.mjs), [senaryolar](../harness/gpuMatrix/plan.mjs) ve [ölçüm döngüsü](../harness/gpuMatrix/measure.mjs) paket dışında kalır. Çalıştırıcı her satıra ayrı Chromium sayfası açar. Bir koşunun çıktıları `benchmark-results/matrix-<zaman>/` altında `results.json`, `summary.md` ve #532 için PNG dosyalarıdır.

## Çalıştırma

Yetkili ölçüm ortamında bağımlılıklar ve Playwright Chromium kurulu olmalıdır. Mevcut Chromium için `CHROMIUM_PATH` kullanılabilir.

```sh
npm run benchmark:gpu-matrix
npm run benchmark:gpu-matrix -- --quick --issue 532
npm run benchmark:gpu-matrix -- --full --issue 566 --dpr 1 --list
npm run benchmark:gpu-matrix -- --full --hardware --headed --issue 566 --dpr 1
```

Varsayılan kısa koşu SwiftShader ile tüm başlıkların işlevini sınar. `--quick` seçilen başlığın tüm satırlarını kısa süreyle çalıştırır. Bu iki moddan performans kararı çıkarılmaz. `--full` 60 ısınma karesi ardından her ölçüm satırını üç kez en az 30 saniye çalıştırır. #532 görsel kontrolü bir kez yapılır. Tam matris saatler sürebilir. `--issue` ve `--dpr` ile bölünebilir. `--output` ile her koşu için ayrı dizin verilebilir.

`--hardware` yerel ANGLE yolunu ister. Tanınmayan veya yazılım tabanlı aygıt bu modda hata üretir. Adaptör adı sınıflandırması fiziksel cihaz envanterinin yerini tutmaz. Entegre ve harici GPU sonuçlarını ayrı saklayın. DPR 2 mobil cihaz kanıtı sağlamaz.

## Sonuçların yorumu

- [#509 ve #532](../harness/gpuMatrix/charts.mjs) gerçek ChartRuntime kullanır. #509 aynı piyasada 1, 4, 8 ve 16 grafikte üç seçeneğin birlikte kapalı ve açık olduğu programlı pan yükünü karşılaştırır. `invalidateMs` yeniden çizim talebinin maliyetidir. Kullanıcı giriş gecikmesini, canlı kuyruk çiziminin hızını ya da kaliteye geri dönüşü ölçmez. #532 yakalamaları zamanlamanın dışındadır. Canvas2D, WebGL2 runs, texture ve log runs için sıkışmış duvarın RGBA değeri ve çizim yolu denetlenir.
- [#566 ve #604](../harness/gpuMatrix/webgl.mjs) sentetik 15 dakikalık BTC hücrelerini overlay ve WebGL2 renderer üzerinden geçirir. Son 1 veya 9 mumdaki düzeltmeler 15 dakikalık veri parçalarıyla uygulanır. `paths` fiilen çizilen yolu gösterir. `cell-cap` durumunda GPU çizimi yapılmadığından süre raporlanmaz. #604 aynı piksel alanına düşen sütunları maksimumla birleştirmeyi dener. Dört sabit kareden birinin bile özeti değişirse deney `rejected-pixel-difference` olarak raporlanır. Bu sonuç adayın elenmesidir. Araştırma adayının elenmesi mevcut motorun test hatası sayılmaz.
- [#602 ve #635](../harness/gpuMatrix/webgpu.mjs) gerçek WebGPU geçişini çalıştırır. [Yalnız ölçüm sunucusundaki varyantlar](../scripts/gpu-matrix-variants.mjs) 256 mum sınırını 128, 384 veya 512 ile karşılaştırır. Diğer deney tek aralık, seyrek yazım ve en fazla dört boş kayıt üzerinden birleştirmeyi karşılaştırır. İki aday da en fazla 32 yazım yapar. Aktarım sayacı yalnız hücre tamponlarını kapsar. Uniformlar ve palet dahil değildir. Referanstan farklı piksel özeti hata üretir.
- Dağılımlar p50, p95, p99 ve örnek sayısını içerir. `frameMs` ardışık rAF aralığıdır. `submitMs` CPU gönderim süresidir. WebGL2 zamanlayıcısı çizim komutlarını, WebGPU zamanlayıcısı yalnız render geçişini kapsar. İki API'nin GPU süreleri doğrudan karşılaştırılamaz. Desteklenmeyen veya boş ölçüm `null` olur. GPU zamanlayıcısı olmadan GPU kazancı iddia edilmemelidir.

Üretim kararı için gerçek cihazda tekrarlanabilir kazanç, görsel eşitlik ve canlı iş yükü kanıtı ayrıca gerekir. Sentetik WebGPU senaryoları uygulamanın hangi sıklıkla o yolu kullandığını ölçmez.
