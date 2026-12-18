/* CampusBite shared client: API calls, session, cart (stored in the browser). */
(function () {
  'use strict';
  var TOKEN = 'cb-token', USER = 'cb-user', CART = 'cb-cart';

  var style = document.createElement('style');
  style.textContent =
    '[hidden]{display:none!important}' +
    '.back-link{display:inline-flex;align-items:center;gap:6px;align-self:flex-start;color:var(--muted,#94a3b8);font-weight:600;font-size:14px;text-decoration:none}' +
    '.back-link:hover{color:var(--text,#f1f5f9)}' +
    '.cb-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#1e293b;color:#f1f5f9;padding:12px 18px;border-radius:12px;font:600 14px/1.4 Inter,system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.4);z-index:1000;opacity:0;transition:opacity .2s;pointer-events:none;max-width:90%;text-align:center}' +
    '.cb-toast.show{opacity:1}';
  document.head.appendChild(style);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function toast(msg) {
    var t = document.querySelector('.cb-toast');
    if (!t) { t = document.createElement('div'); t.className = 'cb-toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._h);
    t._h = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }

  async function api(method, path, body) {
    var headers = { 'Content-Type': 'application/json' };
    var token = localStorage.getItem(TOKEN);
    if (token) headers.Authorization = 'Bearer ' + token;
    var res;
    try {
      res = await fetch(path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw Object.assign(new Error('Cannot reach the CampusBite server. Please check that it is running.'), { status: 0 });
    }
    var data = {};
    try { data = await res.json(); } catch (e) { /* empty body */ }
    if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { status: res.status });
    return data;
  }

  function saveSession(token, user) {
    localStorage.setItem(TOKEN, token);
    localStorage.setItem(USER, JSON.stringify(user));
  }
  function clearSession() { localStorage.removeItem(TOKEN); localStorage.removeItem(USER); }
  function hasSession() { return !!localStorage.getItem(TOKEN); }
  function user() { try { return JSON.parse(localStorage.getItem(USER)); } catch (e) { return null; } }

  function requireSession(redirect) {
    if (!hasSession()) { location.replace(redirect || 'auth.html'); return false; }
    return true;
  }
  function handleAuthError(err, redirect) {
    if (err && err.status === 401) { clearSession(); location.replace(redirect || 'auth.html'); return true; }
    return false;
  }

  function cart() { try { return JSON.parse(localStorage.getItem(CART)) || []; } catch (e) { return []; } }
  function setCart(c) { localStorage.setItem(CART, JSON.stringify(c)); updateCartBadges(); }
  function addToCart(id, qty) {
    var c = cart();
    var f = c.filter(function (i) { return i.id === id; })[0];
    if (f) f.qty += qty; else c.push({ id: id, qty: qty });
    setCart(c);
  }
  function changeQty(id, delta) {
    var c = cart();
    c.forEach(function (i) { if (i.id === id) i.qty = Math.max(1, i.qty + delta); });
    setCart(c);
  }
  function removeFromCart(id) { setCart(cart().filter(function (i) { return i.id !== id; })); }
  function cartCount() { return cart().reduce(function (n, i) { return n + i.qty; }, 0); }

  function updateCartBadges() {
    var n = cartCount();
    document.querySelectorAll('[data-cart-badge]').forEach(function (el) {
      el.textContent = n; el.style.display = n ? '' : 'none';
    });
    document.querySelectorAll('[data-cart-pill]').forEach(function (el) {
      el.innerHTML = '<span class="material-symbols-outlined">shopping_cart</span>Proceed to Cart (' + n + ')';
    });
  }

  function fillUser() {
    var u = user();
    if (!u) return;
    var initials = (u.name || 'U').split(/[\s._-]+/).filter(Boolean).slice(0, 2)
      .map(function (w) { return w.charAt(0).toUpperCase(); }).join('') || 'U';
    document.querySelectorAll('[data-user-name]').forEach(function (el) { el.textContent = u.name || ''; });
    document.querySelectorAll('[data-user-reg]').forEach(function (el) { el.textContent = u.reg || ''; });
    document.querySelectorAll('[data-user-initials]').forEach(function (el) { el.textContent = initials; });
  }

  function logout() {
    api('POST', '/api/auth/logout').catch(function () {});
    clearSession();
    location.href = 'index.html';
  }

  document.addEventListener('click', function (e) {
    var l = e.target.closest('[data-logout]');
    if (l) { e.preventDefault(); logout(); }
  });

  window.CB = {
    api: api, toast: toast, esc: esc, saveSession: saveSession, clearSession: clearSession,
    hasSession: hasSession, requireSession: requireSession, handleAuthError: handleAuthError,
    user: user, cart: cart, setCart: setCart, addToCart: addToCart, changeQty: changeQty,
    removeFromCart: removeFromCart, cartCount: cartCount, updateCartBadges: updateCartBadges,
    fillUser: fillUser, logout: logout
  };

  updateCartBadges();
  fillUser();
  window.addEventListener('storage', updateCartBadges);
})();
