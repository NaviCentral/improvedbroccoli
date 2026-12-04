/**
 * The indicators against reference values (decision 55, 172a): StockCharts ChartSchool's worked spreadsheets, their stored cell values
 * (the articles show them rounded), and a MACD worked by hand in fractions (ChartSchool's MACD article has no spreadsheet). Each value is
 * checked to 9 decimal places; the spreadsheets keep 13 to 15 significant digits.
 */
import { describe, expect, it } from 'vitest';
import { ema, rma, sma } from './average';
import type { Bar } from './bar';
import { dmi } from './directional';
import { macd, rsi } from './momentum';
import { atr, bollinger, stdev, trueRange } from './volatility';

/** Each expected value at its 1-based row, against the series' value there. */
function expectRows(series: readonly (number | null)[], rows: Record<number, number>, digits = 9): void {
  for (const [row, v] of Object.entries(rows)) expect(series[Number(row) - 1], `row ${row}`).toBeCloseTo(v, digits);
}

describe('EMA and SMA: ChartSchool, "Moving Averages - Simple and Exponential" (cs-movavg.xls, 10 days)', () => {
  // https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-overlays/moving-averages-simple-and-exponential
  const closes = [
    22.2734, 22.194, 22.0847, 22.1741, 22.184, 22.1344, 22.2337, 22.4323, 22.2436, 22.2933, 22.1542, 22.3926, 22.3816, 22.6109, 23.3558, 24.0519, 23.753, 23.8324,
    23.9516, 23.6338, 23.8225, 23.8722, 23.6537, 23.187, 23.0976, 23.326, 22.6805, 23.0976, 22.4025, 22.1725,
  ];

  it('the 10-day EMA starts at row 10 from the simple average, then weighs each close 2/11', () => {
    const e = ema(closes, 10);
    expect(e.slice(0, 9)).toEqual(new Array(9).fill(null));
    expectRows(e, {
      10: 22.22475, 11: 22.2119227272727, 12: 22.2447731404959, 13: 22.2696507513148, 14: 22.3316960692576, 15: 22.517896783938, 16: 22.7968064595856,
      17: 22.9706598305701, 18: 23.1273398613755, 19: 23.2772053411254, 20: 23.3420407336481, 21: 23.4293969638939, 22: 23.5099066068223, 23: 23.5360508601273,
      24: 23.4725870673769, 25: 23.4044076005811, 26: 23.3901516732027, 27: 23.2611240962568, 28: 23.2313924423919, 29: 23.0806847255934, 30: 22.9155602300309,
    });
  });

  it('the 10-day SMA (the sheet rounds it to 5 places)', () => {
    expectRows(sma(closes, 10), { 10: 22.22475, 11: 22.21283, 15: 22.42324, 20: 23.21178, 25: 23.68557, 30: 23.13121 }, 5);
  });
});

describe('Bollinger bands: ChartSchool, "Bollinger Bands" (cs-bbands.xls, 20 and 2)', () => {
  // https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-overlays/bollinger-bands
  const closes = [
    86.1557, 89.0867, 88.7829, 90.3228, 89.0671, 91.1453, 89.4397, 89.175, 86.9302, 87.6752, 86.9596, 89.4299, 89.3221, 88.7241, 87.4497, 87.2634, 89.4985,
    87.9006, 89.126, 90.7043, 92.9001, 92.9784, 91.8021, 92.6647, 92.6843, 92.3021, 92.7725, 92.5373, 92.949, 93.2039, 91.0669, 89.8318, 89.7435, 90.3994,
    90.7387, 88.0177, 88.0867, 88.8439, 90.7781, 90.5416, 91.3894, 90.65,
  ];

  it('the middle band, the population deviation and the bands two deviations off it, from row 20', () => {
    const b = bollinger(closes, 20, 2);
    expect(b.basis[18]).toBeNull();
    expectRows(b.basis, { 20: 88.70794, 21: 89.04516, 22: 89.239745, 30: 90.65863, 35: 91.153375, 42: 91.05018 });
    expectRows(stdev(closes, 20), { 20: 1.2919612139689, 21: 1.45205381181277, 22: 1.68642506992602, 30: 2.19218548852509, 35: 1.76012709367108, 42: 1.54916173416464 });
    expectRows(b.upper, { 20: 91.2918624279378, 21: 91.9492676236255, 22: 92.6125951398521, 30: 95.0430009770502, 35: 94.6736291873422, 42: 94.1485034683293 });
    expectRows(b.lower, { 20: 86.1240175720622, 21: 86.1410523763745, 22: 85.866894860148, 30: 86.2742590229498, 35: 87.6331208126578, 42: 87.9518565316707 });
  });

  it('a flat run has no deviation, exactly', () => {
    expect(stdev([62_500, 62_500, 62_500], 2)).toEqual([null, 0, 0]);
  });
});

describe('RSI: ChartSchool, "Relative Strength Index (RSI)" (cs-rsi.xls, QQQQ, 14 days)', () => {
  // https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-indicators/relative-strength-index-rsi
  const closes = [
    44.3389, 44.0902, 44.1497, 43.6124, 44.3278, 44.8264, 45.0955, 45.4245, 45.8433, 46.0826, 45.8931, 46.0328, 45.614, 46.282, 46.282, 46.0028, 46.0328,
    46.4116, 46.2222, 45.6439, 46.2122, 46.2521, 45.7137, 46.4515, 45.7835, 45.3548, 44.0288, 44.1783, 44.2181, 44.5672, 43.4205, 42.6628, 43.1314,
  ];

  it('starts at row 15 (the 14th change) and follows the sheet to row 33', () => {
    const r = rsi(closes, 14);
    expect(r.slice(0, 14)).toEqual(new Array(14).fill(null));
    expectRows(r, {
      15: 70.532789483695, 16: 66.3185618051723, 17: 66.5498299355276, 18: 69.4063053388443, 19: 66.3551690562718, 20: 57.9748557143082, 21: 62.929606754597,
      22: 63.2571475625453, 23: 56.0592987152632, 24: 62.3770714431804, 25: 54.7075730812613, 26: 50.4227744114564, 27: 39.9898231453766, 28: 41.4604819757056,
      29: 41.8689160925433, 30: 45.4632124452868, 31: 37.3040420898597, 32: 33.0795229943885, 33: 37.7729521144349,
    });
  });

  it("Wilder's averages of the gains and the losses are the sheet's", () => {
    const change = closes.map((c, i) => (i === 0 ? null : c - closes[i - 1]!));
    expectRows(rma(change.map((d) => (d === null ? null : Math.max(d, 0))), 14), { 15: 0.238385714285714, 20: 0.189617901421814, 33: 0.180270200200862 });
    expectRows(rma(change.map((d) => (d === null ? null : Math.max(-d, 0))), 14), { 15: 0.0995928571428577, 20: 0.137451306574535, 33: 0.296976586480585 });
  });

  it('is 100 with no losses and 0 with no gains', () => {
    expect(rsi([1, 2, 3, 4], 2).slice(2)).toEqual([100, 100]);
    expect(rsi([4, 3, 2, 1], 2).slice(2)).toEqual([0, 0]);
  });
});

describe('ATR: ChartSchool, "Average True Range (ATR)" (cs-atr.xls, 14 days)', () => {
  // https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-indicators/average-true-range-atr-and-average-true-range-percent-atrp
  const hlc: [number, number, number][] = [
    [48.7, 47.79, 48.16], [48.72, 48.14, 48.61], [48.9, 48.39, 48.75], [48.87, 48.37, 48.63], [48.82, 48.24, 48.74], [49.05, 48.635, 49.03], [49.2, 48.94, 49.07],
    [49.35, 48.86, 49.32], [49.92, 49.5, 49.91], [50.19, 49.87, 50.13], [50.12, 49.2, 49.53], [49.66, 48.9, 49.5], [49.88, 49.43, 49.75], [50.19, 49.725, 50.03],
    [50.36, 49.26, 50.31], [50.57, 50.09, 50.52], [50.65, 50.3, 50.41], [50.43, 49.21, 49.34], [49.63, 48.98, 49.37], [50.33, 49.61, 50.23], [50.29, 49.2, 49.2375],
    [50.17, 49.43, 49.93], [49.32, 48.08, 48.43], [48.5, 47.64, 48.18], [48.3201, 41.55, 46.57], [46.8, 44.2833, 45.41], [47.8, 47.31, 47.77], [48.39, 47.2, 47.72],
    [48.66, 47.9, 48.62], [48.79, 47.7301, 47.85],
  ];
  const bars: Bar[] = hlc.map(([high, low, close], i) => ({ time: (i + 1) * 86_400, open: close, high, low, close, volume: 0 }));

  it('the true range: the first bar its range, then the largest of the range and the gaps from the close before', () => {
    expectRows(trueRange(bars), { 1: 0.91, 2: 0.58, 9: 0.6, 11: 0.93, 22: 0.9325, 23: 1.85, 25: 6.7701, 27: 2.39 });
  });

  it("Wilder's average of it starts at row 14 from the simple average and follows the sheet to row 30", () => {
    const a = atr(bars, 14);
    expect(a.slice(0, 13)).toEqual(new Array(13).fill(null));
    expectRows(a, {
      14: 0.555, 15: 0.593928571428572, 16: 0.585790816326531, 17: 0.56894861516035, 18: 0.615452285506039, 19: 0.617919979398465, 20: 0.642354266584289,
      21: 0.674328961828268, 22: 0.692769750269107, 23: 0.775429053821313, 24: 0.78146983569122, 25: 1.20922913314185, 26: 1.302619909346, 27: 1.38028991582129,
      28: 1.36669777897691, 29: 1.33621936619284, 30: 1.31648226860764,
    });
  });
});

describe('ADX: ChartSchool, "Average Directional Index (ADX)" (cs-adx.xls, QQQQ, 14 and 14)', () => {
  // https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-indicators/average-directional-index-adx
  // Its first 50 bars (the sheet's rows 3 to 52); a row below is the bar's, 1-based (the sheet's row less 2).
  const high = [
    30.1983, 30.2776, 30.4458, 29.3478, 29.3477, 29.2886, 28.8334, 28.7346, 28.6654, 28.8532, 28.6356, 27.6761, 27.2112, 26.8651, 27.409, 26.9441, 26.5189, 26.5189,
    27.0927, 27.686, 28.4477, 28.5267, 28.6654, 29.0116, 29.872, 29.8028, 29.7529, 30.6546, 30.5951, 30.7635, 31.1698, 30.8923, 30.0402, 30.6645, 30.5951,
    31.9724, 32.1011, 32.0317, 31.6255, 31.8534, 32.7055, 32.7648, 32.5766, 32.1308, 33.1215, 33.1909, 32.5172, 32.4379, 33.2207, 32.8343,
  ];
  const low = [
    29.4072, 29.3182, 29.9611, 28.7443, 28.5566, 28.4081, 28.0818, 27.4289, 27.6565, 27.8345, 27.3992, 27.0927, 26.1826, 26.1332, 26.6277, 26.1332, 25.4307, 25.3518,
    25.876, 26.964, 27.1421, 28.0123, 27.884, 27.9928, 28.7643, 29.1402, 28.7127, 28.929, 30.0304, 29.3863, 30.1365, 30.4267, 29.3467, 29.9906, 29.5152, 30.9418,
    31.5364, 31.358, 30.922, 31.1994, 32.1308, 32.2298, 31.9724, 31.5562, 32.2101, 32.6262, 31.7642, 31.784, 32.0912, 32.1903,
  ];
  const close = [
    29.872, 30.2381, 30.0996, 28.9028, 28.9225, 28.4775, 28.5566, 27.5576, 28.4675, 28.2796, 27.4882, 27.231, 26.3507, 26.3309, 27.0333, 26.2221, 26.0144, 25.4605,
    27.0333, 27.4487, 28.3586, 28.4278, 27.953, 29.0116, 29.3776, 29.3576, 28.9107, 30.6149, 30.0502, 30.189, 31.1202, 30.5356, 29.7827, 30.0402, 30.4861, 31.467,
    32.0515, 31.9724, 31.1302, 31.6551, 32.636, 32.5866, 32.1903, 32.1011, 32.9335, 33.0027, 31.9425, 32.3883, 32.4875, 32.8046,
  ];
  const bars: Bar[] = close.map((c, i) => ({ time: (i + 1) * 86_400, open: c, high: high[i]!, low: low[i]!, close: c, volume: 0 }));
  const d = dmi(bars, 14, 14);

  it('+DI and -DI start at bar 15 (14 moves after the first bar) and follow the sheet', () => {
    expect(d.plus.slice(0, 14)).toEqual(new Array(14).fill(null));
    expectRows(d.plus, { 15: 6.749418735468349, 16: 6.291978073515645, 28: 23.815323762202635, 38: 26.26802547477191, 50: 28.33335142386583 });
    expectRows(d.minus, { 15: 32.41956048901219, 16: 33.94576680306178, 28: 18.125827563264554, 38: 20.91983328682523, 50: 19.9817494707206 });
  });

  it('ADX starts at bar 28 from the simple average of 14 DX, then is their Wilder average', () => {
    expect(d.adx.slice(0, 27)).toEqual(new Array(27).fill(null));
    expectRows(d.adx, { 28: 33.583346060760995, 29: 32.153494687854284, 30: 29.92922375031689, 38: 20.799471599569987, 48: 16.537736154872242, 50: 16.64077157948609 });
  });
});

describe('MACD, worked by hand (fast 2, slow 3, signal 2, over the closes 1, 2, 4, 3, 5, 6)', () => {
  // Fast EMA (2/3 a step): 3/2, 19/6, 55/18, 235/54, 883/162 from the 2nd close; slow (1/2 a step): 7/3, 8/3, 23/6, 59/12 from the 3rd.
  // MACD: 5/6, 7/18, 14/27, 173/324; signal (2/3 a step, from the mean of the first two): 11/18, 89/162, 131/243; histogram the difference.
  it('is the fast EMA less the slow, its own EMA, and their difference', () => {
    const m = macd([1, 2, 4, 3, 5, 6], 2, 3, 2);
    expect(m.macd.slice(0, 2)).toEqual([null, null]);
    expectRows(m.macd, { 3: 5 / 6, 4: 7 / 18, 5: 14 / 27, 6: 173 / 324 }, 12);
    expect(m.signal.slice(0, 3)).toEqual([null, null, null]);
    expectRows(m.signal, { 4: 11 / 18, 5: 89 / 162, 6: 131 / 243 }, 12);
    expectRows(m.histogram, { 4: -2 / 9, 5: -5 / 162, 6: -5 / 972 }, 12);
    expect(m.histogram[2]).toBeNull();
  });
});
