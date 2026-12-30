// A drawing is a family of closed space curves. u chooses a curve, t traces
// one turn along it. Keep the actual 3D paths for the interactive view.
const { sin, cos, PI, hypot } = Math;
const tau = 2 * PI;
const polar = (a,r,z) => [r*cos(a),r*sin(a),z];
const turn = ([x,y,z],a) => [x*cos(a)-y*sin(a), x*sin(a)+y*cos(a), z];
const tilt = ([x,y,z],a) => [x,y*cos(a)-z*sin(a),y*sin(a)+z*cos(a)];

function family(count, point, steps=240, periodic=false) {
  return Array.from({length:count},(_,j)=>{
    const u = j/(periodic ? count : count-1);
    const path = new Float32Array(steps*3);
    for (let i=0; i<steps; i++) path.set(point(tau*i/steps,u),i*3);
    return path;
  });
}

// The original guilloché seal, with its layers separated along the z axis.
function rose(n, sweep, depth=.22, wave=2) {
  return family(26,(t,u)=>{
    const a = t - PI/2 + sweep*(u-.5);
    const r = .72 + depth*cos(n*t) + .135*sin(tau*u + wave*t);
    return polar(a,r,.5*(u-.5)+.16*sin(wave*t+u*PI));
  }, 320);
}

// Cross sections of a corrugated torus. The inclination of the hoops
// determines how much light the eye sees between neighbouring lines.
function helix(n, skew, width, count=64) {
  return family(count,(t,u)=>{
    const a=tau*u, phase=n*a;
    const tube=width*(1+.24*cos(phase));
    return turn([.65 + tube*cos(t)+.075*cos(phase), tube*skew*sin(t),
      tube*sin(t)+.115*sin(phase)],a-PI/2);
  },96,true);
}

// p turns about the centre and q turns around the tube before closing.
function knot(p,q,spread,twist=0) {
  return family(15,(t,u)=>{
    const d = (u-.5)*spread, phase=q*t + twist*d;
    return polar(p*t-PI/2,.65+(.32+d)*cos(phase),(.32+d)*sin(phase));
  },448);
}

// Rotated ellipses, with the long axis tipped in and out of the page.
function orbits(n, narrow, count=32) {
  return family(count,(t,u)=>{
    const a=PI*u;
    return turn(tilt([cos(t),narrow*sin(t),.64*sin(t)],.38*cos(n*2*a)),a);
  },144,true);
}

function bloom(n, sweep, spread) {
  return family(18,(t,u)=>{
    const a=t-PI/2+sweep*(u-.5);
    const wave=cos(n*t);
    const r=.6+(.25+.065*u)*wave+spread*(u-.5);
    return polar(a,r,.105*sin(n*t)+.52*(u-.5));
  },336);
}

function saddle(n,angle,twist) {
  return family(34,(t,u)=>{
    const a=t+twist*(u-.5);
    const r=.79+.15*cos(tau*u);
    return tilt(polar(a,r,.36*sin(n*t)+.83*(u-.5)),angle);
  });
}

function gyre(n, spread) {
  return family(36,(t,u)=>{
    const a=t+u*spread;
    const r=.26+.58*u+.15*cos(n*t);
    return polar(a,r,.36*cos(PI*u)+.055*cos(2*a));
  },280);
}

// Each motif has a stable identity even when the gallery is filtered.
const patterns = {
  ignition:       ['ice',    () => rose(5,.49)],
  surge:          ['ice',    () => helix(3,1.05,.31)],
  giga_day:       ['mint',   () => knot(2,3,.34,1.35)],
  ten_b_day:      ['orchid', () => bloom(8,.32,.22)],
  overdrive:      ['amber',  () => gyre(7,1.6)],
  weekend_burner: ['mint',   () => saddle(2,.79,1.3)],
  week_100m:      ['ice',    () => rose(7,.5,.18,3)],
  week_1b:        ['mint',   () => helix(7,.88,.27)],
  week_10b:       ['orchid', () => orbits(5,.62,30)],
  week_100b:      ['amber',  () => knot(3,7,.33,.95)],
  perfect_week:   ['mint',   () => bloom(7,.24,.45)],
  double_up_week: ['mint',   () => knot(3,2,.48,1.25)],
  streak_100m_7d: ['orchid', () => gyre(7,.88)],
  streak_1b_3d:   ['mint',   () => bloom(3,.98,.44)],
  streak_1b_5d:   ['orchid', () => saddle(5,.62,.82)],
  streak_10b_3d:  ['amber',  () => rose(3,1.3,.28,4)],
  momentum:       ['ice',    () => gyre(3,2.2)],
  fortnight:      ['mint',   () => orbits(7,.68,28)],
  iron_month:     ['orchid', () => rose(10,.3,.17,3)],
  century_flame:  ['amber',  () => bloom(12,.24,.26)],
  comeback:       ['mint',   () => saddle(1,.86,2.55)],
  titan:          ['mint',   () => helix(0,.4,.29,76)],
  pulsar:         ['orchid', () => orbits(3,.5,30)],
  supernova:      ['orchid', () => bloom(9,.39,.37)],
  quasar:         ['amber',  () => saddle(3,.75,1.04)],
  singularity:    ['amber',  () => helix(1,1.4,.42,80)],
  polyglot:       ['ice',    () => knot(2,5,.41,.8)],
  collector:      ['mint',   () => rose(6,.66,.2,2)],
  orbit:          ['ice',    () => orbits(1,.61)],
  fleet_admiral:  ['orchid', () => rose(4,.59,.24,3)],
  cache_wizard:   ['mint',   () => gyre(5,1.42)],
  cache_god:      ['amber',  () => knot(4,5,.33,1.6)],
  value_1k:       ['mint',   () => helix(4,.68,.35,72)],
  value_10k:      ['amber',  () => rose(8,.34,.25,4)],
  deep_thinker:   ['mint',   () => saddle(4,.87,.75)],
  output_forge:   ['orchid', () => knot(3,4,.36,1.42)],
  dual_wield:     ['mint',   () => helix(2,1.28,.38)],
  tier_1:         ['ice',    () => helix(0,.92,.26,56)],
  tier_2:         ['ice',    () => bloom(4,.5,.39)],
  tier_3:         ['mint',   () => knot(2,3,.5,.25)],
  tier_4:         ['mint',   () => rose(5,.68,.19,4)],
  tier_5:         ['orchid', () => orbits(4,.57,32)],
  tier_6:         ['orchid', () => helix(6,1.22,.34,84)],
  tier_7:         ['amber',  () => bloom(10,.22,.42)],
  tier_8:         ['amber',  () => rose(12,.26,.2,5)],
};

export function sculpture(id) {
  const [ink, make] = patterns[id];
  const curves = make();
  let radius = 0, opening = Infinity;
  for (const path of curves) {
    for (let i=0; i<path.length; i+=3) {
      radius=Math.max(radius,hypot(path[i],path[i+1],path[i+2]));
      opening=Math.min(opening,hypot(path[i],path[i+1]));
    }
  }
  return {ink, curves, scale:.865/radius, star:opening/radius>.225};
}
