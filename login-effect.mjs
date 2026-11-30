import { startAurora } from './login-aurora.mjs';

const canvas = document.querySelector('.login-aurora');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
let clean;
function update() {
  clean?.();
  clean = undefined;
  if (!motion.matches) {
    try { clean = startAurora(canvas); } catch { /* Keep the CSS aurora fallback. */ }
  }
}
canvas.addEventListener('webglcontextlost', () => { clean?.(); clean = undefined; });
motion.addEventListener('change', update);
window.addEventListener('pagehide', () => { clean?.(); clean = undefined; });
window.addEventListener('pageshow', event => { if (event.persisted) update(); });
update();
