import { sculpture } from './medal-geometry.mjs';

const inks = {
  ice:    ['#67f3de','#6cd9ff','#c3deff','#989aff','#bb96ff'],
  mint:   ['#c7ffac','#66f4c2','#a8ffeb','#4fdbe5','#80abff'],
  orchid: ['#84dcff','#a0a4ff','#e4cdff','#d899ff','#ff9bba'],
  amber:  ['#ff985b','#ffc666','#ffefb8','#ffd485','#ff916e'],
};

function rim(ctx) {
  ctx.beginPath();
  ctx.arc(0,0,.905,0,Math.PI*2);
  ctx.lineWidth=.005;
  ctx.globalAlpha=.46;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0,0,.946,0,Math.PI*2);
  ctx.setLineDash([.001,2*Math.PI*.946/120-.001]);
  ctx.lineWidth=.012;
  ctx.globalAlpha=.73;
  ctx.stroke();
  ctx.setLineDash([]);
}

function spark(ctx,fade) {
  ctx.globalAlpha=.92*fade;
  ctx.lineWidth=.009;
  ctx.beginPath();
  for (let k=0; k<8; k++) {
    const a=k*Math.PI/4, r=k%2 ? .027 : .11;
    ctx.lineTo(r*Math.cos(a),r*Math.sin(a));
  }
  ctx.closePath();
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0,0,.155,0,Math.PI*2);
  ctx.globalAlpha=.44*fade;
  ctx.lineWidth=.006;
  ctx.stroke();
}

// Orthographic projection keeps fine intersections stable as the user
// rotates. Batch adjacent segments of comparable depth into one stroke.
function trace(ctx, path, scale, yaw, pitch, weight) {
  const cy=Math.cos(yaw), sy=Math.sin(yaw), cp=Math.cos(pitch), sp=Math.sin(pitch);
  let previous;
  for (let i=0; i<=path.length; i+=3) {
    const j=i%path.length;
    const x=path[j]*scale, y=path[j+1]*scale, z=path[j+2]*scale;
    const side=x*cy-z*sy, back=x*sy+z*cy;
    const up=y*cp-back*sp, depth=y*sp+back*cp;
    if (i) ctx.lineTo(side,up);
    if (!i || Math.abs(depth-previous)>.115) {
      if (i) ctx.stroke();
      previous=depth;
      ctx.globalAlpha=Math.min(1,weight*(.67+.74*depth));
      ctx.lineWidth=.0105+.005*depth;
      ctx.beginPath();
      ctx.moveTo(side,up);
    }
  }
  ctx.stroke();
}

export function renderer(canvas) {
  const ctx = canvas.getContext('2d');
  let drawing;
  function draw(yaw=0,pitch=0) {
    const {ink,curves,scale} = drawing;
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.save();
    ctx.translate(canvas.width/2,canvas.height/2);
    ctx.scale(canvas.width/2,canvas.height/2);
    const grad=ctx.createLinearGradient(-.81,-.65,.81,.65);
    inks[ink].forEach((color,i)=>grad.addColorStop(i/4,color));
    ctx.strokeStyle=grad;
    ctx.lineJoin='round';
    ctx.lineCap='round';
    rim(ctx);
    ctx.lineCap='butt';
    for (let j=0; j<curves.length; j++) {
      const weight=.73+.39*Math.cos(j*Math.PI*2/curves.length)**2;
      trace(ctx,curves[j],scale,yaw,pitch,weight);
    }
    if (drawing.star) {
      const facing=Math.abs(Math.cos(yaw)*Math.cos(pitch));
      if (facing>.93) spark(ctx,(facing-.93)/.07);
    }
    ctx.restore();
  }
  return {load(id) { drawing=sculpture(id); }, draw, dispose() { drawing=null; }};
}
