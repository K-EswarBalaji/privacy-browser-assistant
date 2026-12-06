// Image side of masking: cover sensitive regions on the screenshot, label them with
// their placeholder, downscale, and encode as JPEG.

export async function loadBitmap(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

/**
 * @param bitmap   full-resolution capture of the visible tab
 * @param viewport { w, h } in CSS pixels (rects use the same units)
 * @param regions  [{ label, rects: [{x,y,w,h}] }] in CSS pixels
 */
export async function renderScreenshot(bitmap, viewport, regions, { mask = true, maxWidth = 1024, quality = 0.8 } = {}) {
  const cssToShot = bitmap.width / viewport.w;
  const shrink = Math.min(1, maxWidth / bitmap.width);
  const W = Math.round(bitmap.width * shrink);
  const H = Math.round(bitmap.height * shrink);
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, W, H);

  let covered = 0;
  if (mask) {
    const k = cssToShot * shrink;
    const pad = 3;
    for (const region of regions) {
      for (const r of region.rects) {
        const x = (r.x - pad) * k;
        const y = (r.y - pad) * k;
        const w = (r.w + 2 * pad) * k;
        const h = (r.h + 2 * pad) * k;
        ctx.fillStyle = '#1f2937';
        ctx.fillRect(x, y, w, h);
        covered++;
        if (!region.label) continue;
        const size = Math.max(9, Math.min(h * 0.6, 16));
        ctx.font = `600 ${size}px Segoe UI, sans-serif`;
        if (ctx.measureText(region.label).width <= w - 6) {
          ctx.fillStyle = '#ffffff';
          ctx.textBaseline = 'middle';
          ctx.fillText(region.label, x + 3, y + h / 2);
        }
      }
    }
  }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  return { blob, width: W, height: H, covered };
}

export async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
