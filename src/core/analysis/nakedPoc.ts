import type { AnalysisPeriod } from "./periods.js";

export type NakedPocPeriod = AnalysisPeriod;

export interface NakedPocLevel {
  id: string;
  market: string;
  period: NakedPocPeriod;
  periodStart: number;
  periodEnd: number;
  price: number;
  age: number;
  complete: true;
}
