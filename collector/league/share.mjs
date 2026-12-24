// The ways a finished card leaves the page. Nothing is sent by the page itself.
const png = (canvas) => new Promise((resolve, reject) => {
  canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('No picture'))), 'image/png');
});

// The web view of the Mac app has neither downloads nor an image clipboard, so the
// app does both. It says with `pictures` that it can copy and share; one from
// before that knows only "png:".
const app = () => globalThis.webkit?.messageHandlers?.atlas;
const toApp = (action, canvas) => app().postMessage(action + ':' + canvas.toDataURL('image/png').split(',')[1]);

export function savePicture(canvas, name) {
  if (app()) { toApp('png', canvas); return; }
  const link = document.createElement('a');
  link.href = canvas.toDataURL('image/png');
  link.download = name;
  link.click();
}

export const canCopy = (inApp) => (app() ? !!inApp : !!(navigator.clipboard?.write && globalThis.ClipboardItem));
export async function copyPicture(canvas) {
  if (app()) { toApp('copy', canvas); return; }
  // Safari accepts a picture only when write() runs inside the click itself, so
  // the clipboard gets a promise and waits for the picture.
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png(canvas) })]);
}

const probe = () => new File([], 'card.png', { type: 'image/png' });
export const canShare = (inApp) => (app() ? !!inApp : !!navigator.canShare?.({ files: [probe()] }));
/** Opens the share sheet of the system. Resolves to false when the user closes it. */
export async function sharePicture(canvas, name) {
  if (app()) { toApp('share', canvas); return true; }
  try {
    await navigator.share({ files: [new File([await png(canvas)], name, { type: 'image/png' })] });
    return true;
  } catch (error) {
    if (error.name === 'AbortError') return false;
    throw error;
  }
}
