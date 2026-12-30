// One contact sheet for the report, Atlas and the synchronous PNG exporter.
// Importing this module in the collector or a test never starts a request.
export const foundational = ['ignition', 'polyglot', 'orbit', 'surge', 'momentum', 'titan'];
let sheet, request;
const pending = new WeakMap();

async function loadSheet() {
  const image = new globalThis.Image();
  image.src = new URL('./medals.webp', import.meta.url).href;
  const [response] = await Promise.all([
    globalThis.fetch(new URL('./medals.json', import.meta.url), { credentials: 'omit', redirect: 'error' }),
    image.decode(),
  ]);
  if (!response.ok) return;
  const ids = await response.json();
  const tile = image.naturalWidth / 8;
  if (!Number.isInteger(tile) || !tile || tile * 6 !== image.naturalHeight ||
      !Array.isArray(ids) || ids.length > 48 || new Set(ids).size !== ids.length) return;
  sheet = { image, tile, ids };
}

// Several formats can be requested before the first decode. Only the latest
// draw on a given canvas may run afterwards. A missing sheet keeps the fallback.
export function whenMedalsReady(canvas, repaint) {
  if (sheet || !globalThis.Image) return;
  request ??= loadSheet().catch(() => {});
  pending.set(canvas, repaint);
  request.then(() => {
    if (pending.get(canvas) !== repaint) return;
    pending.delete(canvas);
    if (sheet && canvas.isConnected !== false) repaint();
  });
}

function fallback(ctx, size, earned) {
  ctx.strokeStyle = earned ? '#84abe8' : '#858c99';
  ctx.lineWidth = size * .045;
  for (let i = 0; i < 3; i++) {
    ctx.beginPath();
    ctx.ellipse(0, 0, size * .4, size * .19, i * Math.PI / 3, 0, 2 * Math.PI);
    ctx.stroke();
  }
}

// Achievements use stable IDs, even when the order or active filter changes.
// A small monochrome copy keeps locked PNGs consistent in Safari, which
// doesn't always support CanvasRenderingContext2D.filter.
export function drawMedal(ctx, id, x, y, size, earned) {
  const index = sheet?.ids.indexOf(id) ?? -1;
  ctx.save();
  ctx.translate(x,y);
  if (index < 0) {
    fallback(ctx,size,earned);
  } else {
    const { image, tile } = sheet;
    // Preserve gaps between fine lines in small badges and exported cards.
    ctx.imageSmoothingQuality = 'high';
    const rect = [index % 8 * tile, Math.floor(index / 8) * tile, tile, tile];
    if (earned) {
      ctx.drawImage(image, ...rect, -size/2, -size/2, size, size);
    } else {
      const stamp = globalThis.document.createElement('canvas');
      stamp.width = stamp.height = Math.ceil(size);
      const g = stamp.getContext('2d', { willReadFrequently: true });
      g.drawImage(image, ...rect, 0, 0, stamp.width, stamp.height);
      const pixels = g.getImageData(0,0,stamp.width,stamp.height);
      const bytes = pixels.data;
      for (let i=0; i<bytes.length; i+=4) {
        const luma = bytes[i]*.21 + bytes[i+1]*.72 + bytes[i+2]*.07;
        bytes[i]=luma*.72;
        bytes[i+1]=luma*.77;
        bytes[i+2]=luma*.85;
      }
      g.putImageData(pixels,0,0);
      ctx.globalAlpha *= .72;
      ctx.drawImage(stamp, -size/2, -size/2, size, size);
    }
  }
  ctx.restore();
}

export function medalIcon(id, earned, size=256) {
  const canvas = globalThis.document.createElement('canvas');
  canvas.width = canvas.height = size;
  canvas.className = 'seal' + (earned ? '' : ' silver');
  canvas.dataset.id = id;
  canvas.setAttribute('aria-hidden','true');
  const ctx = canvas.getContext?.('2d');
  if (ctx) {
    const paint = () => {
      ctx.clearRect(0,0,size,size);
      // On-screen silver uses a CSS filter, to avoid a readback per icon.
      drawMedal(ctx,id,size/2,size/2,size,true);
    };
    paint();
    whenMedalsReady(canvas,paint);
  }
  return canvas;
}
