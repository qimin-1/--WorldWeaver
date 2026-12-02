/**
 * Quantitative region tests (§49.19).
 *
 * The gates: the same data, code and parameters reproduce the same result hash; different
 * parameters do not; live trading is refused; and the adapter behaves as the sandbox port demands.
 */

import { describe, expect, it } from 'vitest';

import { BacktestRefused, QuantBacktestAdapter, runBacktest } from './backtest.js';

const base = {
  datasetVersion: 'candles-2026-12-01@1',
  strategyVersion: 'sma-cross@1',
  params: { fast: 5, slow: 20, initialCapital: 10_000 },
  bars: 120,
};

describe('backtest reproducibility', () => {
  it('returns the same hash for identical inputs', () => {
    const a = runBacktest(base);
    const b = runBacktest(base);
    expect(a.resultHash).toBe(b.resultHash);
    expect(a.finalEquity).toBe(b.finalEquity);
    expect(a.trades).toBe(b.trades);
  });

  it('changes the hash when any parameter changes', () => {
    const a = runBacktest(base);
    const b = runBacktest({ ...base, params: { ...base.params, fast: 8 } });
    const c = runBacktest({ ...base, datasetVersion: 'candles-2026-12-02@1' });
    const d = runBacktest({ ...base, strategyVersion: 'sma-cross@2' });
    expect(new Set([a.resultHash, b.resultHash, c.resultHash, d.resultHash]).size).toBe(4);
  });

  it('refuses live trading by name', () => {
    expect(() => runBacktest({ ...base, live: true })).toThrow(BacktestRefused);
    try {
      runBacktest({ ...base, live: true });
    } catch (err) {
      expect((err as BacktestRefused).code).toBe('LIVE_TRADING_REFUSED');
    }
  });

  it('refuses parameters that cannot produce a signal', () => {
    expect(() => runBacktest({ ...base, params: { ...base.params, fast: 20, slow: 5 } })).toThrow(
      /fast window must be shorter/,
    );
    expect(() => runBacktest({ ...base, bars: 10 })).toThrow(/not enough bars/);
    expect(() => runBacktest({ ...base, params: { ...base.params, initialCapital: 0 } })).toThrow(
      /initial capital/,
    );
  });

  it('produces a bounded drawdown', () => {
    const result = runBacktest(base);
    expect(result.maxDrawdown).toBeGreaterThanOrEqual(0);
    expect(result.maxDrawdown).toBeLessThan(1);
  });
});

describe('quant adapter (sandbox port)', () => {
  it('serves the dataset catalogue and a backtest, with a hash as detail', async () => {
    const adapter = new QuantBacktestAdapter();
    await expect(
      adapter.invoke({ capability: 'quant.dataset.read.v1', parameters: {} }),
    ).resolves.toMatchObject({ kind: 'ok' });

    const outcome = await adapter.invoke({
      capability: 'quant.backtest.run.v1',
      parameters: { fast: 5, slow: 20, bars: 60 },
    });
    expect(outcome.kind).toBe('ok');
    expect(outcome.detail).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Two identical calls produce the same hash; the sandbox sees one created resource per call.
    const again = await adapter.invoke({
      capability: 'quant.backtest.run.v1',
      parameters: { fast: 5, slow: 20, bars: 60 },
    });
    expect(again.detail).toBe(outcome.detail);
    expect(adapter.created()).toHaveLength(2);
    expect(await adapter.releaseAll()).toBe(2);
  });

  it('maps faults instead of throwing, and refuses live trading through the adapter', async () => {
    const adapter = new QuantBacktestAdapter();
    await expect(
      adapter.invoke({ capability: 'quant.backtest.run.v1', parameters: { __fault: 'throw' } }),
    ).resolves.toMatchObject({ kind: 'failed' });
    await expect(
      adapter.invoke({ capability: 'quant.backtest.run.v1', parameters: { __fault: 'timeout' } }),
    ).resolves.toMatchObject({ kind: 'unknown' });

    const live = await adapter.invoke({
      capability: 'quant.backtest.run.v1',
      parameters: { live: true },
    });
    expect(live).toMatchObject({ kind: 'failed' });
    expect(live.detail).toContain('LIVE_TRADING_REFUSED');
  });
});
