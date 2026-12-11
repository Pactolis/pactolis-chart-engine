import type { HeikinAshiCache, HeikinAshiSource } from "./heikinAshi.js";

/**
 * Where the candle renderer and the bar readout find Heikin Ashi (CE #534) once its module has
 * loaded (CE #574). `heikinAshi.js` is fetched on demand by the runtime's optional module table,
 * which installs it here; until then a Heikin Ashi panel draws its candles from the real OHLC
 * and the readout shows no HA part, and the runtime redraws when the module arrives.
 */

type HeikinAshiFor = (source: HeikinAshiSource) => HeikinAshiCache;

let heikinAshiForImpl: HeikinAshiFor | null = null;

/** Installs the loaded module's lookup; `null` empties the slot again (tests). */
export function installHeikinAshi(heikinAshiFor: HeikinAshiFor | null): void {
  heikinAshiForImpl = heikinAshiFor;
}

/** The synced Heikin Ashi cache for `source`, or null while the module has not loaded. */
export function loadedHeikinAshiFor(source: HeikinAshiSource): HeikinAshiCache | null {
  return heikinAshiForImpl ? heikinAshiForImpl(source) : null;
}
