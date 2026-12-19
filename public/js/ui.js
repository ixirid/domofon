/* Общие элементы интерфейса: окна, всплывающие меню, подтверждения.
   Окна и меню управляются атрибутом hidden, остальной код может просто его менять. */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  // ───── окна ─────
  const openers = new Map(); // окно -> элемент, с которого открыли (вернём фокус)

  function visibleModals() { return $$('.modal').filter((m) => !m.hidden); }
  function syncLock() { document.body.classList.toggle('modal-open', visibleModals().length > 0); }

  function openModal(id) {
    const m = typeof id === 'string' ? document.getElementById(id) : id;
    if (!m) return;
    closeMenus();
    openers.set(m, document.activeElement);
    m.hidden = false;
    syncLock();
    const f = $('[autofocus], input:not([type=hidden]):not([disabled]), select, button.primary', m);
    setTimeout(() => { if (!m.hidden && f) f.focus({ preventScroll: true }); }, 30);
  }
  function closeModal(id) {
    const m = typeof id === 'string' ? document.getElementById(id) : id;
    if (!m || m.hidden) return;
    m.hidden = true;
    syncLock();
    const prev = openers.get(m);
    openers.delete(m);
    if (prev && document.contains(prev) && prev.focus) { try { prev.focus({ preventScroll: true }); } catch { /* нет */ } }
    m.dispatchEvent(new CustomEvent('modal:closed'));
  }

  document.addEventListener('click', (e) => {
    const op = e.target.closest('[data-open]');
    if (op) { e.preventDefault(); openModal(op.dataset.open); return; }
    const cl = e.target.closest('[data-close]');
    if (cl) { const m = cl.closest('.modal'); if (m) closeModal(m); return; }
    if (e.target.classList && e.target.classList.contains('modal') && !e.target.hasAttribute('data-sticky')) closeModal(e.target);
  });

  // следим и за прямым изменением hidden (старый код панели делает именно так)
  new MutationObserver(syncLock).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });

  // ───── всплывающие меню ─────
  function closeMenus(except) {
    $$('.menu').forEach((m) => {
      if (m !== except && !m.hidden) {
        m.hidden = true;
        const t = $(`[data-menu="${m.id}"]`);
        if (t) t.setAttribute('aria-expanded', 'false');
      }
    });
  }
  function toggleMenu(btn) {
    const menu = document.getElementById(btn.dataset.menu);
    if (!menu) return;
    const willOpen = menu.hidden;
    closeMenus(menu);
    menu.hidden = !willOpen;
    btn.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) {
      const first = $('[role=menuitem]:not([disabled])', menu);
      // позиция: под кнопкой, выравнивание по правому краю, не выходя за экран
      menu.style.left = menu.style.right = '';
      const r = btn.getBoundingClientRect();
      const mw = menu.offsetWidth;
      const left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw));
      menu.style.left = `${left}px`;
      menu.style.top = `${r.bottom + 8}px`;
      if (first && menu.dataset.focus !== 'no') first.focus({ preventScroll: true });
    }
  }
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-menu]');
    if (t) { e.stopPropagation(); toggleMenu(t); return; }
    const item = e.target.closest('.menu [role=menuitem]');
    if (item) { closeMenus(); return; }
    if (!e.target.closest('.menu')) closeMenus();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const mods = visibleModals();
      const top = mods[mods.length - 1];
      if (document.querySelector('.menu:not([hidden])')) { closeMenus(); return; }
      if (top && !top.hasAttribute('data-sticky')) { closeModal(top); e.preventDefault(); }
      return;
    }
    // стрелки в меню
    const menu = e.target.closest && e.target.closest('.menu');
    if (menu && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const items = $$('[role=menuitem]:not([disabled])', menu);
      const i = items.indexOf(document.activeElement);
      items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
      e.preventDefault();
    }
    // Tab не уходит из верхнего окна
    if (e.key === 'Tab') {
      const mods = visibleModals();
      const top = mods[mods.length - 1];
      if (!top) return;
      const f = $$('a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])', top).filter((x) => x.offsetParent !== null);
      if (!f.length) return;
      if (!top.contains(document.activeElement)) { f[0].focus(); e.preventDefault(); return; }
      if (e.shiftKey && document.activeElement === f[0]) { f[f.length - 1].focus(); e.preventDefault(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { f[0].focus(); e.preventDefault(); }
    }
  });
  window.addEventListener('resize', () => closeMenus());
  window.addEventListener('blur', () => closeMenus());

  // ───── подтверждение ─────
  let confirmResolve = null;
  function confirmBox(text, opts = {}) {
    const m = $('#confirmModal');
    if (!m) return Promise.resolve(window.confirm(text));
    if (confirmResolve) confirmResolve(false);
    $('#confirmTitle').textContent = opts.title || 'Подтвердите действие';
    $('#confirmText').textContent = text;
    const ok = $('#confirmOk');
    ok.textContent = opts.ok || 'Подтвердить';
    ok.className = 'btn ' + (opts.danger === false ? 'primary' : 'danger');
    return new Promise((resolve) => {
      confirmResolve = resolve;
      openModal(m);
      setTimeout(() => $('#confirmCancel').focus(), 40);
    });
  }
  const finish = (v) => { const r = confirmResolve; confirmResolve = null; closeModal('confirmModal'); if (r) r(v); };
  document.addEventListener('DOMContentLoaded', () => {
    const ok = $('#confirmOk');
    if (!ok) return;
    ok.addEventListener('click', () => finish(true));
    $('#confirmCancel').addEventListener('click', () => finish(false));
    $('#confirmModal').addEventListener('modal:closed', () => { if (confirmResolve) { const r = confirmResolve; confirmResolve = null; r(false); } });
  });

  window.UI = { openModal, closeModal, closeMenus, confirm: confirmBox, $, $$ };
})();
