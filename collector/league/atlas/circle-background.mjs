import { backgroundCircles } from './circles.mjs';

// No listeners for external messages. Only the owning native view calls
// these functions, with two aggregate numbers and a UTC date.
const controller=backgroundCircles();
window.hasLiveCircles=controller.enabled;
window.updateLiveCircles=controller.update;
window.stopLiveCircles=controller.stop;
window.addEventListener('pagehide',controller.stop,{once:true});
