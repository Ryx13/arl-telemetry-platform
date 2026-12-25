import type { RtaScanImage, Sample } from '@arl/shared';

/**
 * Scan geometry and image accumulation for the radio telescope.
 *
 * The spec fixes the mapping from a sample's pointing offset to a pixel: the
 * field of view is divided into `gridSize²` cells and every sample sits at the
 * centre of one cell. Keeping that formula here means the live image and a
 * replayed image are produced by exactly the same code.
 */

/** Grid size used when a scan's `started` event does not carry one (spec default). */
export const DEFAULT_GRID_SIZE = 128;

/** What a scan's `started` event tells us about the image being built. */
export interface ScanMeta {
  scanId: string;
  subarray: string;
  gridSize: number;
  fovRad: number;
  bandHz: number | null;
  target: string | null;
  startedTs: number;
  expectedDurationS: number | null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Column of a sample: `x = floor(N * (Δα/θ + 1/2))`, 0 at the left edge. */
export function pixelColumn(offsetRaRad: number, fovRad: number, gridSize: number): number {
  return Math.floor(gridSize * (offsetRaRad / fovRad + 0.5));
}

/** Row of a sample: `y = floor(N * (1/2 - Δδ/θ))`, 0 at the top (north). */
export function pixelRow(offsetDecRad: number, fovRad: number, gridSize: number): number {
  return Math.floor(gridSize * (0.5 - offsetDecRad / fovRad));
}

/** Percentile of an ascending array, interpolating between neighbouring ranks. */
function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.min(lower + 1, sorted.length - 1);
  const weight = position - lower;
  return (sorted[lower] ?? 0) * (1 - weight) + (sorted[upper] ?? 0) * weight;
}

/**
 * Running image of a single scan.
 *
 * Keeps a sum and a count per pixel rather than the samples themselves: a full
 * 128² scan at three samples per cell is ~49k samples, while this accumulator
 * stays at ~100 kB no matter how long the scan runs.
 */
export class ScanAccumulator {
  readonly meta: ScanMeta;
  private readonly sums: Float64Array;
  private readonly counts: Uint32Array;
  private accepted = 0;
  private updatedTs: number;

  constructor(meta: ScanMeta) {
    this.meta = meta;
    const cells = meta.gridSize * meta.gridSize;
    this.sums = new Float64Array(cells);
    this.counts = new Uint32Array(cells);
    this.updatedTs = meta.startedTs;
  }

  /** Number of samples that landed on a pixel. */
  get sampleCount(): number {
    return this.accepted;
  }

  get coveragePct(): number {
    const cells = this.meta.gridSize * this.meta.gridSize;
    let filled = 0;
    for (let index = 0; index < cells; index += 1) if (this.counts[index]! > 0) filled += 1;
    return Math.round((filled / cells) * 1000) / 10;
  }

  /** Adds one scan sample. Returns false when it carries no pixel. */
  add(sample: Sample): boolean {
    if (sample.data.scan_id !== this.meta.scanId) return false;
    const offsetRa = num(sample.data.pointing_offset_ra_rad);
    const offsetDec = num(sample.data.pointing_offset_dec_rad);
    const signal = num(sample.data.signal_strength);
    // A dish that is still slewing, or a paused scan, reports nulls: no pixel.
    if (offsetRa === null || offsetDec === null || signal === null) return false;

    const { gridSize, fovRad } = this.meta;
    const x = pixelColumn(offsetRa, fovRad, gridSize);
    const y = pixelRow(offsetDec, fovRad, gridSize);
    if (x < 0 || y < 0 || x >= gridSize || y >= gridSize) return false;

    const index = y * gridSize + x;
    this.sums[index] = this.sums[index]! + signal;
    this.counts[index] = this.counts[index]! + 1;
    this.accepted += 1;
    if (sample.ts > this.updatedTs) this.updatedTs = sample.ts;
    return true;
  }

  /** A pixel is the mean of the samples that landed on it; empty cells stay null. */
  image(): RtaScanImage | null {
    if (this.accepted === 0) return null;
    const { scanId, subarray, gridSize, fovRad, bandHz } = this.meta;
    const cells = gridSize * gridSize;
    const pixels: (number | null)[] = new Array(cells).fill(null);
    const filled: number[] = [];

    for (let index = 0; index < cells; index += 1) {
      const count = this.counts[index]!;
      if (count === 0) continue;
      const value = this.sums[index]! / count;
      pixels[index] = value;
      filled.push(value);
    }

    // Robust scale: a handful of very bright samples (or interference) would
    // otherwise compress the rest of the image into black.
    filled.sort((left, right) => left - right);
    return {
      scanId,
      subarray,
      gridSize,
      fovRad,
      bandHz,
      samples: this.accepted,
      coveragePct: Math.round((filled.length / cells) * 1000) / 10,
      pixels,
      scale: { min: percentile(filled, 0.02), max: percentile(filled, 0.98) },
      updatedTs: this.updatedTs,
    };
  }
}

/** Rebuilds an image from stored samples, used by replay. */
export function buildScanImage(meta: ScanMeta, samples: Sample[]): RtaScanImage | null {
  const accumulator = new ScanAccumulator(meta);
  for (const sample of samples) accumulator.add(sample);
  return accumulator.image();
}

/** Fills in the fields a module needs even when the event omitted them. */
export function scanMetaFromPayload(
  scanId: string,
  subarray: string,
  payload: Record<string, unknown>,
  ts: number,
): ScanMeta {
  return {
    scanId,
    subarray,
    gridSize: num(payload.grid_size) ?? DEFAULT_GRID_SIZE,
    fovRad: num(payload.fov_rad) ?? 0.02,
    bandHz: num(payload.band_hz),
    target: typeof payload.target === 'string' ? payload.target : null,
    startedTs: ts,
    expectedDurationS: num(payload.expected_duration_s),
  };
}
