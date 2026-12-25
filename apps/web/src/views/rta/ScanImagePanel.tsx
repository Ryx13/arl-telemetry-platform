import { useEffect, useRef } from 'react';
import type { RtaScanImage } from '@arl/shared';

/**
 * The reconstructed sky image.
 *
 * Rendered straight into a canvas at the scan's own resolution and scaled up by
 * the browser with `image-rendering: pixelated`: at 128×128 a DOM node per
 * pixel would be both slow and blurry, and the operator wants to see the cells,
 * not a smoothed interpolation of them.
 */
export function ScanImagePanel({ image }: { image: RtaScanImage | null }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image) return;
    const context = canvas.getContext('2d');
    if (!context) return;

    const { gridSize, pixels, scale } = image;
    canvas.width = gridSize;
    canvas.height = gridSize;
    const frame = context.createImageData(gridSize, gridSize);
    const span = scale.max - scale.min || 1;

    for (let index = 0; index < pixels.length; index += 1) {
      const value = pixels[index];
      const offset = index * 4;
      if (value === null || value === undefined) {
        // A hole: no sample landed here. Kept visibly dark but distinct.
        frame.data[offset] = 6;
        frame.data[offset + 1] = 8;
        frame.data[offset + 2] = 10;
        frame.data[offset + 3] = 255;
        continue;
      }
      const t = Math.min(1, Math.max(0, (value - scale.min) / span));
      // Cold cyan to white: dim sky is dark teal, a strong source is white.
      frame.data[offset] = Math.round(200 * t ** 2.2);
      frame.data[offset + 1] = Math.round(245 * t ** 1.1);
      frame.data[offset + 2] = Math.round(255 * t ** 0.75);
      frame.data[offset + 3] = 255;
    }
    context.putImageData(frame, 0, 0);
  }, [image]);

  return (
    <div className="relative aspect-square w-full overflow-hidden rounded-sm border border-border/80 bg-black">
      <canvas ref={canvasRef} className="pixelated h-full w-full" />
      {image ? null : (
        <div className="absolute inset-0 grid place-items-center px-6 text-center">
          <div className="space-y-1">
            <p className="label-tech text-primary/70">no scan image</p>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              An image appears when a sub-array scans a target. Set a target, then start a scan.
            </p>
          </div>
        </div>
      )}
      {/* Corner brackets: reads as an instrument viewport rather than a photo. */}
      <span className="pointer-events-none absolute left-1 top-1 h-3 w-3 border-l border-t border-primary/40" />
      <span className="pointer-events-none absolute right-1 top-1 h-3 w-3 border-r border-t border-primary/40" />
      <span className="pointer-events-none absolute bottom-1 left-1 h-3 w-3 border-b border-l border-primary/40" />
      <span className="pointer-events-none absolute bottom-1 right-1 h-3 w-3 border-b border-r border-primary/40" />
    </div>
  );
}
