// أغلفة SVG مولّدة لكل دورة حسب قسمها (تُستبدل بصورة حقيقية عند رفعها من لوحة الإدارة)
const { esc } = require('./lib');

const ICONS = {
  ai: '<g fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round"><rect x="-55" y="-55" width="110" height="110" rx="22"/><circle cx="-18" cy="-10" r="8" fill="#fff"/><circle cx="18" cy="-10" r="8" fill="#fff"/><path d="M-20 22 Q0 36 20 22"/><path d="M-55 -20h-22M-55 20h-22M55 -20h22M55 20h22M-20 -55v-22M20 -55v-22M-20 55v22M20 55v22"/></g>',
  game: '<g fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><path d="M-70 -25 Q-70 -45 -50 -45 H50 Q70 -45 70 -25 L80 30 Q83 55 60 50 L35 20 H-35 L-60 50 Q-83 55 -80 30 Z"/><path d="M-45 -15v24M-57 -3h24"/><circle cx="35" cy="-12" r="6" fill="#fff"/><circle cx="50" cy="4" r="6" fill="#fff"/></g>',
  video: '<g fill="none" stroke="#fff" stroke-width="6" stroke-linejoin="round"><rect x="-70" y="-45" width="105" height="90" rx="16"/><path d="M35 -15 L75 -38 V38 L35 15 Z"/><path d="M-30 -18 L5 0 L-30 18 Z" fill="#fff"/></g>',
  bank: '<g fill="none" stroke="#fff" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"><path d="M-75 -25 L0 -65 L75 -25 Z"/><path d="M-55 -10v55M-20 -10v55M20 -10v55M55 -10v55M-80 55h160"/></g>',
  skills: '<g fill="none" stroke="#fff" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"><path d="M0 -65 L18 -20 L66 -18 L28 12 L42 58 L0 32 L-42 58 L-28 12 L-66 -18 L-18 -20 Z"/></g>',
};

function wrap(text, max) {
  const words = String(text).split(/\s+/); const lines = []; let cur = '';
  for (const w of words) { if ((cur + ' ' + w).trim().length > max) { if (cur) lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim(); }
  if (cur) lines.push(cur);
  return lines.slice(0, 3);
}

function coverSvg(course) {
  const c1 = course.cat_color || '#7c3aed';
  const icon = ICONS[{ ai: 'ai', games: 'game', content: 'video', business: 'bank', skills: 'skills' }[course.cat_slug] || 'skills'];
  const lines = wrap(course.title, 22);
  const seed = (course.id * 37) % 360;
  const texts = lines.map((l, i) => `<text x="600" y="${470 + i * 62}" text-anchor="middle" font-size="50" font-weight="800" fill="#fff" font-family="Tajawal, 'Segoe UI', Tahoma, sans-serif">${esc(l)}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 675" width="1200" height="675">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0b0b14"/><stop offset=".55" stop-color="${c1}"/><stop offset="1" stop-color="#2563eb"/></linearGradient>
<radialGradient id="r" cx=".8" cy=".1" r=".7"><stop offset="0" stop-color="#fff" stop-opacity=".25"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs>
<rect width="1200" height="675" fill="url(#g)"/><rect width="1200" height="675" fill="url(#r)"/>
<g opacity=".12" stroke="#fff" fill="none"><circle cx="${150 + seed}" cy="120" r="180"/><circle cx="${1000 - seed / 2}" cy="600" r="240"/><circle cx="600" cy="337" r="420"/></g>
<g transform="translate(600 250) scale(1.35)">${icon}</g>
${texts}
<text x="60" y="625" font-size="30" font-weight="700" fill="#fff" opacity=".85" font-family="Tajawal, sans-serif">MAHARA | مهارة</text>
</svg>`;
}

module.exports = { coverSvg };
