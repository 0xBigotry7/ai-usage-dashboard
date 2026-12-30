// Draw only on input. Leave the static sheet in place if loading fails.
export async function inspectMedal(stage, id, hint) {
  const dialog = stage.closest('dialog');
  const canvas = document.createElement('canvas');
  const poster = stage.querySelector('.seal');
  canvas.width = canvas.height = Math.min(680, Math.ceil(304 * Math.max(1.75,devicePixelRatio)));
  canvas.className = poster.className;
  const stop = new AbortController();
  const { signal } = stop;
  let view, frame = 0, yaw = 0, pitch = 0, pointer;
  function release() {
    stop.abort();
    cancelAnimationFrame(frame);
    view?.dispose();
    canvas.remove();
    poster.hidden = false;
    hint.hidden = true;
  }
  dialog.addEventListener('close', release, { once: true, signal });
  try {
    const { renderer } = await import('./medal-renderer.mjs');
    if (signal.aborted || !stage.isConnected || !dialog.open) return;
    view = renderer(canvas);
    view.load(id);
    view.draw();
  } catch {
    release();
    return;
  }
  poster.hidden = true;
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label',hint.textContent);
  canvas.setAttribute('aria-keyshortcuts','ArrowLeft ArrowRight ArrowUp ArrowDown Home');
  canvas.setAttribute('role','img');
  hint.hidden = false;
  stage.prepend(canvas);
  const on = (name, handler) => canvas.addEventListener(name,handler,{signal});
  const render = () => {
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      view.draw(yaw,pitch);
    });
  };
  on('pointerdown',event=>{
    if (!event.isPrimary || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    pointer = { id:event.pointerId, x:event.clientX, y:event.clientY, yaw, pitch };
  });
  on('pointermove',event=>{
    if (pointer?.id !== event.pointerId) return;
    const factor = Math.PI / canvas.clientWidth;
    yaw = pointer.yaw - (event.clientX - pointer.x)*factor;
    pitch = pointer.pitch - (event.clientY - pointer.y)*factor;
    render();
  });
  on('lostpointercapture',()=>{ pointer=undefined; });
  on('keydown',event=>{
    switch(event.key){
      case 'ArrowLeft': yaw+=.22; break;
      case 'ArrowRight': yaw-=.22; break;
      case 'ArrowUp': pitch+=.22; break;
      case 'ArrowDown': pitch-=.22; break;
      case 'Home': yaw=pitch=0; break;
      default: return;
    }
    event.preventDefault();
    render();
  });
}
