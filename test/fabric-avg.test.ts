import { describe, expect, it } from 'vitest';
import * as fa from '../src/domain/fabric-avg.js';

describe('fabric averages', () => {
  it('a test cut gives the average per piece, with waste from the efficiency', () => {
    const r = fa.testAverage({ usedQty: 10, usedUnit: 'M', unit: 'M', widthCm: 150, gsm: 220, sizes: { S: 10, M: 20, L: 10, XL: 0 }, efficiencyPct: 80 });
    expect(r).toEqual({ pieces: 40, used: 10, gross: 0.25, net: 0.2, wastePct: 25 });
  });
  it('fabric used in kilos is turned into metres from width and GSM', () => {
    expect(fa.convert(3.3, 'KG', 'M', 150, 220)).toBeCloseTo(10, 4);          // 1 m of 150 cm × 220 GSM weighs 0.33 kg
    expect(() => fa.testAverage({ usedQty: 1, usedUnit: 'M', unit: 'M', widthCm: 150, gsm: 220, sizes: {}, efficiencyPct: 80 })).toThrow('pieces');
  });
});
