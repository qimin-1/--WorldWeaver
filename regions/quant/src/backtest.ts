/**
 * Quantitative research region (§49.19).
 *
 * The gate: **backtest by default, never live trading**, and identical data + code + parameters must
 * reproduce identical results. So:
 *
 *  - the price series is derived deterministically from the dataset version (a hash-seeded
 *    generator), and the result hash covers dataset, strategy, parameters and trades;
 *  - `live: true` is refused by name, not ignored;
 *  - the adapter implements the sandbox port, so the region goes through the same contract and
 *    fault tests as every other region.
 *
 * The strategy is a moving-average crossover — deliberately simple, because the point of this
 * region is the reproducibility contract, not alpha.
 */

import { createHash } from 'node:crypto';

import type { SandboxAdapter, SandboxOutcome } from '@world-harness/capabilities';

export interface BacktestParameters {
  readonly fast: number;
  readonly slow: number;
  readonly initialCapital: number;
}

export interface BacktestInput {
  readonly datasetVersion: string;
  readonly strategyVersion: string;
  readonly params: BacktestParameters;
  /** Number of bars; fixed per call so a replay reproduces the same series. */
  readonly bars?: number;
  readonly live?: boolean;
}

export interface BacktestResult {
  readonly resultHash: string;
  readonly bars: number;
  readonly trades: number;
  readonly finalEquity: number;
  readonly maxDrawdown: number;
}

export class BacktestRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BacktestRefused';
  }
}

/** Deterministic PRNG seeded from the dataset version. Same seed → same series, everywhere. */
function seededSeries(datasetVersion: string, bars: number): number[] {
  const digest = createHash('sha256').update(datasetVersion).digest();
  let state = digest.readUInt32BE(0) || 1;
  const prices: number[] = [100];
  for (let index = 1; index < bars; index += 1) {
    // xorshift32, mapped to a ±1.5% step. No clock, no Math.random.
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    const step = ((state % 3000) / 1000 - 1.5) / 100;
    prices.push(Math.round(prices[index - 1]! * (1 + step) * 100) / 100);
  }
  return prices;
}

function sma(prices: readonly number[], end: number, window: number): number {
  let sum = 0;
  for (let index = end - window + 1; index <= end; index += 1) sum += prices[index]!;
  return sum / window;
}

export function runBacktest(input: BacktestInput): BacktestResult {
  if (input.live === true) {
    throw new BacktestRefused(
      'LIVE_TRADING_REFUSED',
      'this region backtests; live trading is a separate product',
    );
  }
  const { fast, slow, initialCapital } = input.params;
  if (!Number.isInteger(fast) || !Number.isInteger(slow) || fast <= 0 || slow <= 0) {
    throw new BacktestRefused('INVALID_PARAMS', 'window sizes must be positive integers');
  }
  if (fast >= slow) {
    throw new BacktestRefused(
      'INVALID_PARAMS',
      'the fast window must be shorter than the slow one',
    );
  }
  if (!Number.isFinite(initialCapital) || initialCapital <= 0) {
    throw new BacktestRefused('INVALID_PARAMS', 'initial capital must be positive');
  }

  const bars = input.bars ?? 240;
  if (!Number.isInteger(bars) || bars < slow + 2) {
    throw new BacktestRefused('INVALID_PARAMS', 'not enough bars for the slow window');
  }

  const prices = seededSeries(input.datasetVersion, bars);
  let equity = initialCapital;
  let position = 0;
  let trades = 0;
  let peak = equity;
  let maxDrawdown = 0;

  for (let index = slow; index < bars; index += 1) {
    const fastNow = sma(prices, index, fast);
    const slowNow = sma(prices, index, slow);
    const price = prices[index]!;

    if (fastNow > slowNow && position === 0) {
      position = Math.floor(equity / price);
      equity -= position * price;
      trades += 1;
    } else if (fastNow < slowNow && position > 0) {
      equity += position * price;
      position = 0;
      trades += 1;
    }

    const markToMarket = equity + position * price;
    peak = Math.max(peak, markToMarket);
    maxDrawdown = Math.max(maxDrawdown, (peak - markToMarket) / peak);
  }

  const finalEquity = Math.round((equity + position * prices[bars - 1]!) * 100) / 100;
  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        dataset: input.datasetVersion,
        strategy: input.strategyVersion,
        params: input.params,
        bars,
        trades,
        finalEquity,
      }),
    )
    .digest('hex');

  return {
    resultHash: `sha256:${hash}`,
    bars,
    trades,
    finalEquity,
    maxDrawdown: Math.round(maxDrawdown * 10000) / 10000,
  };
}

/**
 * The region adapter.
 *
 * Capabilities: `quant.dataset.read.v1` (R0) and `quant.backtest.run.v1` (R1). The backtest is
 * CPU-bound and synchronous; a long run is the kind of task the region queue exists for, and the
 * sandbox calls it with a small bar count.
 */
export class QuantBacktestAdapter implements SandboxAdapter {
  readonly name = 'quant';
  private readonly createdResources: string[] = [];

  async invoke(input: {
    readonly capability: string;
    readonly parameters: Record<string, unknown>;
  }): Promise<SandboxOutcome> {
    const fault = input.parameters['__fault'];
    if (fault === 'throw') return { kind: 'failed', detail: 'simulated data-source error' };
    if (fault === 'timeout') return { kind: 'unknown', detail: 'simulated long-running backtest' };

    if (input.capability === 'quant.dataset.read.v1') {
      return { kind: 'ok', detail: 'dataset catalogue served' };
    }
    if (input.capability !== 'quant.backtest.run.v1') {
      return { kind: 'failed', detail: `UNKNOWN_CAPABILITY:${input.capability}` };
    }

    try {
      const result = runBacktest({
        datasetVersion: String(input.parameters['dataset_version'] ?? 'demo-dataset@1'),
        strategyVersion: String(input.parameters['strategy_version'] ?? 'sma-cross@1'),
        params: {
          fast: Number(input.parameters['fast'] ?? 5),
          slow: Number(input.parameters['slow'] ?? 20),
          initialCapital: Number(input.parameters['initial_capital'] ?? 10_000),
        },
        bars: Number(input.parameters['bars'] ?? 60),
        live: input.parameters['live'] === true,
      });
      this.createdResources.push(`backtest:${result.resultHash.slice(0, 16)}`);
      return { kind: 'ok', detail: result.resultHash };
    } catch (err) {
      if (err instanceof BacktestRefused) {
        return { kind: 'failed', detail: `${err.code}: ${err.message}` };
      }
      throw err;
    }
  }

  created(): readonly string[] {
    return [...this.createdResources];
  }

  async releaseAll(): Promise<number> {
    const count = this.createdResources.length;
    this.createdResources.length = 0;
    return count;
  }
}
