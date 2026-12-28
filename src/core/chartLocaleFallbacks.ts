import { chartLocale } from "./chartLocale.js";

const CHART_LOCALE_FALLBACKS: Readonly<Record<string, { tr: string; en: string }>> = {
  "draw.polyline": {
    tr: "Çoklu Çizgi",
    en: "Polyline",
  },
  "draw.fibonacciTimeZones": {
    tr: "Fibonacci Zaman Bölgeleri",
    en: "Fibonacci Time Zones",
  },
  "draw.fibonacciChannel": {
    tr: "Fibonacci Kanalı",
    en: "Fibonacci Channel",
  },
  "draw.barsPattern": {
    tr: "Bar Deseni",
    en: "Bars Pattern",
  },
  "draw.group.patterns": {
    tr: "Formasyonlar",
    en: "Patterns",
  },
  "draw.harmonicXabcd": {
    tr: "Harmonik XABCD",
    en: "Harmonic XABCD",
  },
  "draw.harmonicAbcd": {
    tr: "Harmonik ABCD",
    en: "Harmonic ABCD",
  },
  "draw.elliottImpulse": {
    tr: "Elliott İtki Dalgası",
    en: "Elliott Impulse Wave",
  },
  "draw.elliottCorrection": {
    tr: "Elliott Düzeltme Dalgası",
    en: "Elliott Correction Wave",
  },
  "draw.elliottTriangle": {
    tr: "Elliott Üçgen Dalgası",
    en: "Elliott Triangle Wave",
  },
  "draw.elliottDouble": {
    tr: "Elliott İkili Kombinasyon",
    en: "Elliott Double Combination",
  },
  "draw.elliottTriple": {
    tr: "Elliott Üçlü Kombinasyon",
    en: "Elliott Triple Combination",
  },
  "draw.wyckoffAccumulation": {
    tr: "Wyckoff Birikim",
    en: "Wyckoff Accumulation",
  },
  "draw.wyckoffDistribution": {
    tr: "Wyckoff Dağıtım",
    en: "Wyckoff Distribution",
  },
  "draw.harmonicPattern.gartley": {
    tr: "Gartley",
    en: "Gartley",
  },
  "draw.harmonicPattern.bat": {
    tr: "Yarasa",
    en: "Bat",
  },
  "draw.harmonicPattern.alt-bat": {
    tr: "Alternatif Yarasa",
    en: "Alternate Bat",
  },
  "draw.harmonicPattern.butterfly": {
    tr: "Kelebek",
    en: "Butterfly",
  },
  "draw.harmonicPattern.crab": {
    tr: "Yengeç",
    en: "Crab",
  },
  "draw.harmonicPattern.deep-crab": {
    tr: "Derin Yengeç",
    en: "Deep Crab",
  },
  "draw.harmonicPattern.shark": {
    tr: "Köpekbalığı",
    en: "Shark",
  },
  "draw.harmonicPattern.cypher": {
    tr: "Cypher",
    en: "Cypher",
  },
  "draw.harmonicPattern.nen-star": {
    tr: "Nen Star",
    en: "Nen Star",
  },
  "draw.harmonicPattern.5-0": {
    tr: "5-0",
    en: "5-0",
  },
  "draw.threeDrives": {
    tr: "Üç İtki",
    en: "Three Drives",
  },
  "draw.powerOfThree": {
    tr: "Üçlü Güç (PO3)",
    en: "Power of Three (PO3)",
  },
  "draw.swingFailurePattern": {
    tr: "Swing Failure (SFP)",
    en: "Swing Failure Pattern (SFP)",
  },
  "draw.trendFibTime": {
    tr: "Trend Bazlı Fib Zamanı",
    en: "Trend-Based Fib Time",
  },
  "draw.cycleLines": {
    tr: "Döngü Çizgileri",
    en: "Cycle Lines",
  },
  "analysis.tpo.partial": {
    tr: "Kısmi",
    en: "Partial",
  },
  "analysis.tpo.effectiveBracket": {
    tr: "{requested} -> fiilen {effective}",
    en: "{requested} -> {effective}",
  },
  "analysis.tpo.profile.estimated": {
    tr: "Tahmini",
    en: "Estimated",
  },
  "analysis.tpo.profile.unavailable": {
    tr: "Footprint yok",
    en: "No footprint",
  },
  "analysis.tpo.profile.missingFootprint": {
    tr: "Eksik footprint",
    en: "Missing footprint",
  },
  "analysis.tpo.profile.level.poc": {
    tr: "VPOC",
    en: "VPOC",
  },
  "analysis.tpo.profile.level.vah": {
    tr: "VAH (V)",
    en: "VAH (V)",
  },
  "analysis.tpo.profile.level.val": {
    tr: "VAL (V)",
    en: "VAL (V)",
  },
  "analysis.tpo.profile.level.missing": {
    tr: "eksik",
    en: "missing",
  },
  "analysis.tpo.profile.level.estimated": {
    tr: "tahmini",
    en: "estimated",
  },
  "analysis.tpo.profile.metric.volume": {
    tr: "Hacim",
    en: "Volume",
  },
  "analysis.tpo.profile.metric.delta": {
    tr: "Delta",
    en: "Delta",
  },
  "analysis.tpo.profile.metric.tradeCount": {
    tr: "İşlem Sayısı",
    en: "Trade Count",
  },
  "analysis.tpo.profile.metric.averageTradeSize": {
    tr: "Ort. İşlem",
    en: "Avg Size",
  },
  "indicator.volumeProfile.estimated": {
    tr: "Tahmini (OHLCV)",
    en: "Estimated (OHLCV)",
  },
  "indicator.volumeProfile.estimatedShort": {
    tr: "Tahmini",
    en: "Estimated",
  },
  "indicator.volumeProfile.mixed": {
    tr: "Tahmini (Karma)",
    en: "Estimated (Mixed)",
  },
  "indicator.volumeProfile.estimatedMetricUnsupported": {
    tr: "Kullanılamıyor: gerçek footprint verisi gerekir",
    en: "Unavailable: exact footprint data required",
  },
  "indicator.common.warmingUp": {
    tr: "ısınıyor",
    en: "warming up",
  },
  "indicator.whaleVsCrowd.warmingBadge": {
    tr: "{venue}: ısınıyor ({days}/{target} gün)",
    en: "{venue}: warming ({days}/{target}d)",
  },
  "indicator.whaleVsCrowd.hlCrowdUnavailable": {
    tr: "Hyperliquid kalabalık verisi yok",
    en: "Hyperliquid crowd data unavailable",
  },
  "indicator.whaleVsCrowd.venueUnsupported": {
    tr: "{venue}: desteklenmiyor",
    en: "{venue}: unsupported",
  },
  "indicator.whaleVsCrowd.venueUnavailable": {
    tr: "{venue}: veri yok",
    en: "{venue}: unavailable",
  },
  "indicator.whaleVsCrowd.venueDisabled": {
    tr: "{venue}: devre dışı",
    en: "{venue}: disabled",
  },
  "indicator.whaleVsCrowd.noData": {
    tr: "Balina/Kalabalık verisi yok",
    en: "No Whale vs Crowd data",
  },
  "indicator.whaleVsCrowd.sourceUnsupported": {
    tr: "Balina/Kalabalık veri kaynağı desteklenmiyor",
    en: "Whale vs Crowd data source unsupported",
  },
  "indicator.whaleVsCrowd.selected": {
    tr: "seçili",
    en: "selected",
  },
  "indicator.whaleVsCrowd.active": {
    tr: "aktif",
    en: "active",
  },
  "indicator.whaleVsCrowd.staleBadge": {
    tr: "{venue}: son veri eski",
    en: "{venue}: stale",
  },
  "indicator.whaleVsCrowd.staleShort": {
    tr: "eski",
    en: "stale",
  },
  "indicator.whaleVsCrowd.mode.percentile": {
    tr: "Yüzdelik",
    en: "Percentile",
  },
  "orderbook.heatmap.browserLiveSource": {
    tr: "uygulama açıldığından beri",
    en: "since app opened",
  },
  "indicator.liveTradeBubbles.trade": {
    tr: "İşlem",
    en: "Trade",
  },
  "indicator.liveTradeBubbles.liquidation": {
    tr: "Likidasyon",
    en: "Liquidation",
  },
  "indicator.liveTradeBubbles.sampled": {
    tr: "örneklenmiş",
    en: "sampled",
  },
  "indicator.liveTradeBubbles.kindsDescription": {
    tr: "Binance likidasyonları 1/sn örneklenir; Hyperliquid herkese açık likidasyon akışı sunmaz.",
    en: "Binance liquidations are 1/s sampled; Hyperliquid lacks a public liquidation stream.",
  },
  "indicator.liveTradeBubbles.unsupported": {
    tr: "Canlı işlem/likidasyon akışı yapılandırılmadı",
    en: "Live trade/liquidation stream is not configured",
  },
  "indicator.liveTradeBubbles.thresholdMode": {
    tr: "Eşik Kipi",
    en: "Threshold Mode",
  },
  "indicator.liveTradeBubbles.thresholdMode.fixed": {
    tr: "Sabit",
    en: "Fixed",
  },
  "indicator.liveTradeBubbles.thresholdMode.auto": {
    tr: "Otomatik",
    en: "Auto",
  },
  "indicator.liveTradeBubbles.threshold": {
    tr: "Eşik",
    en: "Threshold",
  },
  "indicator.volumeProfile.placement": {
    tr: "Yerleşim",
    en: "Placement",
  },
  "indicator.volumeProfile.placement.left": {
    tr: "Sol",
    en: "Left",
  },
  "indicator.volumeProfile.placement.right": {
    tr: "Sağ",
    en: "Right",
  },
  "draw.fixedRangeVolumeProfile.placement": {
    tr: "Profil Yerleşimi",
    en: "Profile Placement",
  },
  "draw.fixedRangeVolumeProfile.placement.left": {
    tr: "Aralık Başlangıcı (Sol)",
    en: "Range Start (Left)",
  },
  "draw.fixedRangeVolumeProfile.placement.right": {
    tr: "Aralık Sonu (Sağ)",
    en: "Range End (Right)",
  },
  "draw.position.ladderInvalid": {
    tr: "Merdiven geçersiz",
    en: "Invalid ladder",
  },
  "indicator.liquidationProfile.badge": {
    tr: "Hyperliquid · snapshot {minutes} dk önce · tahmini",
    en: "Hyperliquid · snapshot {minutes} min ago · estimated",
  },
  "indicator.liquidationProfile.badgeNow": {
    tr: "Hyperliquid · şimdi · tahmini",
    en: "Hyperliquid · just now · estimated",
  },
  "indicator.liquidationProfile.unsupported": {
    tr: "Hyperliquid'de bu market yok",
    en: "Market unavailable on Hyperliquid",
  },
  "indicator.liquidationProfile.unavailable": {
    tr: "Likidasyon verisi yok",
    en: "No liquidation data",
  },
  "indicator.liquidationProfile.hlPriceStale": {
    tr: "HL fiyatı eski",
    en: "HL price stale",
  },
  "indicator.liquidationProfile.priceDivergence": {
    tr: "HL/Binance fiyat farkı >%1",
    en: "HL/Binance price divergence >1%",
  },
  "indicator.liquidationProfile.densityNote": {
    tr: "bekleyen tahmini likidasyon yoğunluğu",
    en: "estimated pending liquidation density",
  },
  "indicator.liquidationProfile.rangePct": {
    tr: "Fiyat Aralığı",
    en: "Price Range",
  },
  "indicator.liquidationProfile.rangeAll": {
    tr: "Tümü",
    en: "All",
  },
  "indicator.liquidationProfile.minNotionalUsd": {
    tr: "Min. Hacim (USD)",
    en: "Min Notional (USD)",
  },
  "indicator.liquidationProfile.profileWidth": {
    tr: "Genişlik",
    en: "Width",
  },
  "indicator.liquidationProfile.opacity": {
    tr: "Opaklık",
    en: "Opacity",
  },
  "indicator.liquidationProfile.showCumulative": {
    tr: "Kümülatif Eğri",
    en: "Cumulative Curve",
  },
  "indicator.liquidationProfile.longColor": {
    tr: "Long Likidasyon Rengi",
    en: "Long Liquidation Color",
  },
  "indicator.liquidationProfile.shortColor": {
    tr: "Short Likidasyon Rengi",
    en: "Short Liquidation Color",
  },
  "indicator.liquidationProfile.source": {
    tr: "Kaynak",
    en: "Source",
  },
  "indicator.liquidationProfile.source.auto": {
    tr: "Otomatik",
    en: "Auto",
  },
  "indicator.liquidationProfile.source.hyperliquid": {
    tr: "Hyperliquid",
    en: "Hyperliquid",
  },
  "indicator.liquidationProfile.source.model": {
    tr: "Model (Binance)",
    en: "Model (Binance)",
  },
  "indicator.liquidationProfile.showUnverifiedModel": {
    tr: "Doğrulanmamış modeli yine de göster",
    en: "Show unverified model anyway",
  },
  "indicator.liquidationProfile.badgeHyperliquidSource": {
    tr: "Hyperliquid · gerçek pozisyon",
    en: "Hyperliquid · real positions",
  },
  "indicator.liquidationProfile.badgeModelSource": {
    tr: "Model · tahmini · Binance",
    en: "Model · estimated · Binance",
  },
  "indicator.liquidationProfile.warming": {
    tr: "Model ısınıyor",
    en: "Model warming up",
  },
  "indicator.liquidationProfile.modelStale": {
    tr: "Model verisi eski (>30 gün)",
    en: "Model state stale (>30d)",
  },
  "indicator.liquidationProfile.seamMismatch": {
    tr: "Model seam uyuşmazlığı",
    en: "Model seam mismatch",
  },
  "indicator.liquidationProfile.modelUnverified": {
    tr: "Model bu paritede doğrulanmadı",
    en: "Model not verified on this pair",
  },
  "indicator.liquidationProfile.modelUnsupported": {
    tr: "Bu market desteklenmiyor",
    en: "Market not supported by model",
  },
  "indicator.liquidationProfile.reason.insufficient_history": {
    tr: "Model kullanılamıyor: yetersiz geçmiş verisi",
    en: "Model unavailable: insufficient historical data",
  },
  "indicator.liquidationProfile.reason.missing_oi": {
    tr: "Model kullanılamıyor: açık pozisyon (OI) verisi eksik",
    en: "Model unavailable: missing open interest data",
  },
  "indicator.liquidationProfile.reason.missing_pair_params": {
    tr: "Model kullanılamıyor: kontrat marjin parametreleri eksik",
    en: "Model unavailable: missing contract margin parameters",
  },
  "indicator.liquidationProfile.reason.missing_inputs": {
    tr: "Model kullanılamıyor: gerekli veriler eksik",
    en: "Model unavailable: required inputs missing",
  },
  "indicator.common.unit": {
    tr: "Birim",
    en: "Unit",
  },
  "indicator.common.scaleLinear": {
    tr: "Doğrusal",
    en: "Linear",
  },
  "indicator.common.scaleLog": {
    tr: "Logaritmik",
    en: "Log",
  },
  "indicator.common.scaleAutoCap": {
    tr: "Otomatik Kırp",
    en: "Auto-Cap",
  },
  "indicator.liquidations.scaleMode": {
    tr: "Ölçek Modu",
    en: "Scale Mode",
  },
  "indicator.axisControl.fullScale": {
    tr: "Tam Ölçeği Aç/Kapat (F)",
    en: "Toggle Full Scale (F)",
  },
  "indicator.crossExchangeOpenInterest.unit.usd": {
    tr: "USD",
    en: "USD",
  },
  "indicator.crossExchangeOpenInterest.unit.base": {
    tr: "Base (Coin)",
    en: "Base (Coin)",
  },
  "indicator.crossExchangeOpenInterest.unrecorded": {
    tr: "OI kaydı yok (bu market kaydedilmiyor)",
    en: "No OI record (this market is not recorded)",
  },
  "indicator.crossExchangeOpenInterest.noDataInRange": {
    tr: "Bu aralıkta OI verisi yok",
    en: "No OI data in this range",
  },
  "indicator.crossExchangeOpenInterest.noDataInRangeSince": {
    tr: "Bu aralıkta OI verisi yok · {started}",
    en: "No OI data in this range · {started}",
  },
  "indicator.crossExchangeOpenInterest.instantOnly": {
    tr: "yalnız anlık",
    en: "instant-only",
  },
  "indicator.crossExchangeOpenInterest.instantOnlyNoHistory": {
    tr: "Yalnız anlık OI var; seçili kaynaklarda geçmiş yok",
    en: "Instant OI only; the selected sources have no history",
  },
  "indicator.crossExchangeOpenInterest.recordingStarted": {
    tr: "Kayıt başlangıcı: {time}",
    en: "Recording started: {time}",
  },
  "indicator.crossExchangeOpenInterest.historyStarted": {
    tr: "Geçmiş başlangıcı: {time}",
    en: "History started: {time}",
  },
  "indicator.crossExchangeOpenInterest.noExchangeSelected": {
    tr: "OI için en az bir borsa seçilmelidir",
    en: "Select at least one exchange for OI",
  },
  "indicator.volumeProfile.metric.oiDelta": {
    tr: "OI Delta",
    en: "OI Delta",
  },
  "indicator.volumeProfile.oiDeltaDisplay": {
    tr: "OI Delta Görünümü",
    en: "OI Delta Display",
  },
  "indicator.volumeProfile.oiDeltaDisplay.net": {
    tr: "Net",
    en: "Net",
  },
  "indicator.volumeProfile.oiDeltaDisplay.split": {
    tr: "Açılış / Kapanış",
    en: "Opened / Closed",
  },
  "indicator.volumeProfile.oiVenues": {
    tr: "OI Borsaları",
    en: "OI Venues",
  },
  "indicator.volumeProfile.oiNoData": {
    tr: "OI verisi yok",
    en: "No OI data",
  },
  "indicator.volumeProfile.oiLoading": {
    tr: "OI yükleniyor...",
    en: "Loading OI...",
  },
  "indicator.volumeProfile.oiEstimated": {
    tr: "tahmini",
    en: "estimated",
  },
  "indicator.volumeProfile.oiCoverage": {
    tr: "kapsama %{percent}",
    en: "coverage {percent}%",
  },
  "indicator.volumeProfile.oiRecordingSince": {
    tr: "OI kaydı {time}'dan beri · kapsama %{percent}",
    en: "OI recorded since {time} · coverage {percent}%",
  },
  "indicator.fundingRegime.venues": {
    tr: "borsa",
    en: "exchanges",
  },
  "indicator.fundingRegime.excluded": {
    tr: "hariç",
    en: "excl",
  },
  "indicator.fundingRegime.insufficientData": {
    tr: "yetersiz veri",
    en: "insufficient data",
  },
  "indicator.fundingRegime.status": {
    tr: "durum",
    en: "status",
  },
  "indicator.fundingRegime.mean": {
    tr: "ort",
    en: "avg",
  },
  "indicator.fundingRegime.truncated": {
    tr: "kırpıldı",
    en: "truncated",
  },
  "indicator.fundingRegime.mode.percentile": {
    tr: "Yüzdelik",
    en: "Percentile",
  },
  "indicator.fundingRegime.samplesLabel": {
    tr: "örnek",
    en: "samples",
  },
  "indicator.fundingRegime.zSamples": {
    tr: "n = {count} etkin settlement · {days} gün",
    en: "n = {count} eff. settlements · {days}d",
  },
  "indicator.fundingRegime.warmingUp": {
    tr: "ısınıyor",
    en: "warming up",
  },
  "indicator.fundingRegime.venueFallback": {
    tr: "borsa bazlı yedek",
    en: "venue fallback",
  },
  "indicator.newMoney.perpOnly": {
    tr: "New Money yalnız perp marketlerde kullanılabilir",
    en: "New Money is only available on perp markets",
  },
  "indicator.newMoney.minTimeframe": {
    tr: "New Money için zaman dilimi en az 5m olmalıdır",
    en: "New Money requires a 5m or higher timeframe",
  },
  "indicator.newMoney.unsupportedExchange": {
    tr: "Bu borsa için OI verisi desteklenmiyor (Binance, Bybit, OKX, Hyperliquid)",
    en: "OI data is unsupported for this exchange (Binance, Bybit, OKX, Hyperliquid)",
  },
  "indicator.newMoney.noDataInRange": {
    tr: "Bu aralıkta New Money verisi yok",
    en: "No New Money data in this range",
  },
  "indicator.optionsExpectedMove.liveOnly": {
    tr: "Yalnız canlı grafikte",
    en: "Live chart only",
  },
  "indicator.optionsExpectedMove.timeframeTooLarge": {
    tr: "Grafik zaman dilimi seçili ufuklardan büyük",
    en: "Chart timeframe is larger than selected horizons",
  },
  "indicator.optionsExpectedMove.noBarInPeriod": {
    tr: "Aktif periyotta bar yok",
    en: "No bars in current period",
  },
  "indicator.optionsExpectedMove.estimated": {
    tr: "Tahmini",
    en: "Estimated",
  },
  "indicator.optionsExpectedMove.stale": {
    tr: "eski veri",
    en: "stale data",
  },
  "indicator.optionsGexWall.noData": {
    tr: "veri yok",
    en: "no data",
  },
};

function formatParams(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
}

/**
 * Translates via the host `ChartLocale`, falling back to built-in TR/EN labels when the
 * host catalog has not yet registered a newer optional engine key (or echoes the raw key).
 */
export function tOr(key: string, params?: Record<string, string | number>): string {
  const active = chartLocale();
  const translated = active.translate(key, params);
  if (translated && translated !== key && !translated.startsWith(`${key} `)) {
    return translated;
  }
  const fallback = CHART_LOCALE_FALLBACKS[key];
  if (!fallback) return translated;
  const lang = (active.locale() || "").toLowerCase();
  const text = lang === "tr" || lang.startsWith("tr-") || lang.startsWith("tr_") ? fallback.tr : fallback.en;
  return formatParams(text, params);
}

/**
 * Translates via `tOr`, falling back to `fallback` (with `{param}` interpolation)
 * when `chartLocale()` is not configured (e.g. headless unit tests).
 */
export function trText(key: string, fallback: string, params?: Record<string, string | number>): string {
  try {
    return tOr(key, params);
  } catch {
    return formatParams(fallback, params);
  }
}
