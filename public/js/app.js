(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const csrf = (document.querySelector('meta[name=csrf]') || {}).content;

  // القوائم المنسدلة
  $$('[data-menu]').forEach((btn) => btn.addEventListener('click', (e) => {
    e.stopPropagation(); btn.closest('.menu').classList.toggle('open');
  }));
  document.addEventListener('click', () => $$('.menu.open').forEach((m) => m.classList.remove('open')));
  const burger = $('[data-burger]');
  if (burger) burger.addEventListener('click', () => $('.hdr').classList.toggle('mob-open'));

  // إخفاء الرسائل
  $$('.flash').forEach((f, i) => setTimeout(() => { f.style.transition = '.4s'; f.style.opacity = 0; setTimeout(() => f.remove(), 400); }, 4500 + i * 400));

  // تأكيد قبل الإرسال
  $$('form[data-confirm]').forEach((f) => f.addEventListener('submit', (e) => { if (!window.confirm(f.dataset.confirm)) e.preventDefault(); }));

  // إرسال تلقائي عند التغيير (الفلاتر)
  $$('[data-autosubmit]').forEach((el) => el.addEventListener('change', () => el.form.submit()));

  // الحركة عند الظهور
  const io = 'IntersectionObserver' in window ? new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { threshold: 0.12 }) : null;
  $$('.reveal').forEach((el, i) => { el.style.transitionDelay = (i % 4) * 70 + 'ms'; io ? io.observe(el) : el.classList.add('in'); });

  // الطباعة / PDF
  $$('[data-print]').forEach((b) => b.addEventListener('click', () => window.print()));

  // نسخ الرابط
  $$('[data-copy]').forEach((b) => b.addEventListener('click', () => {
    navigator.clipboard && navigator.clipboard.writeText(b.dataset.copy).then(() => { const t = b.textContent; b.textContent = 'تم النسخ ✓'; setTimeout(() => (b.textContent = t), 1500); });
  }));

  // مشغل الدروس: حفظ التقدم والاستكمال من آخر نقطة
  const video = $('video[data-lesson]');
  if (video && video.dataset.track === '1') {
    const lessonId = video.dataset.lesson;
    const start = parseFloat(video.dataset.position || '0');
    let completedSent = video.dataset.done === '1';
    let last = 0;
    video.addEventListener('loadedmetadata', () => { if (start > 5 && start < video.duration - 5) video.currentTime = start; });
    const save = (completed) => fetch('/api/progress', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ lesson_id: lessonId, position: video.currentTime, completed: completed ? 1 : 0 }), keepalive: true,
    }).then((r) => r.json()).then((d) => {
      if (d && d.progress) { const b = $('#prog-bar'); if (b) b.style.width = d.progress.percent + '%'; const t = $('#prog-txt'); if (t) t.textContent = d.progress.percent + '%'; }
      if (d && d.certificate) location.href = '/certificate/' + d.certificate;
    }).catch(() => {});
    video.addEventListener('timeupdate', () => {
      if (Math.abs(video.currentTime - last) >= 10) { last = video.currentTime; save(false); }
      if (!completedSent && video.duration && video.currentTime / video.duration > 0.9) {
        completedSent = true; save(true);
        const tk = $('.ls.on .tick'); if (tk) { tk.classList.add('done'); tk.textContent = '✓'; }
      }
    });
    video.addEventListener('pause', () => save(false));
    window.addEventListener('pagehide', () => save(false));
  }
})();
