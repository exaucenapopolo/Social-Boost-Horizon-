(() => {
  'use strict';
  const orderPages = new Set(['commander.html','commande-revendeur.html','commande-avancee.html','commande-automatique.html']);

  function currentOrderPage() {
    const name = location.pathname.split('/').filter(Boolean).pop() || '';
    return orderPages.has(name) ? name : 'commander.html';
  }

  function buildOrderUrl() {
    const state = window.SBH_ORDER_SHARE_ADAPTER?.getState?.() || {};
    const params = new URLSearchParams();
    params.set('sbh_share', '1');
    const values = {
      platform: state.platform || '',
      category: state.category || '',
      search: (document.getElementById('searchServices') || document.getElementById('searchInput') || {}).value || '',
      serviceId: state.serviceId || '',
      serviceName: state.serviceName || '',
      link: (document.getElementById('linkInput') || document.getElementById('orderLink') || {}).value || '',
      quantity: (document.getElementById('quantityInput') || document.getElementById('orderQuantity') || {}).value || '',
      comments: (document.getElementById('customComments') || {}).value || ''
    };
    const extraFields = {
      usernames: 'usernamesInput', hashtags: 'hashtagsInput', hashtag: 'hashtagInput',
      username: 'usernameInput', media: 'mediaInput', answer_number: 'answerNumberInput',
      groups: 'groupsInput', runs: 'runsInput', interval: 'intervalInput',
      country: 'trafficCountryInput', device: 'trafficDeviceInput',
      type_of_traffic: 'trafficTypeInput', google_keyword: 'googleKeywordInput',
      referring_url: 'referringUrlInput'
    };
    Object.entries(extraFields).forEach(([key, id]) => {
      const field = document.getElementById(id);
      if (field && field.value) values[key] = field.value;
    });
    Object.entries(values).forEach(([key, value]) => {
      if (value !== undefined && value !== null && String(value).trim()) {
        params.set(key, String(value).trim());
      }
    });
    return currentOrderPage() + '?' + params.toString();
  }

  function depositUrl() {
    return 'wallet.html?openDeposit=1&returnTo=' + encodeURIComponent(buildOrderUrl());
  }

  function isAuthenticated() {
    try { return !!window.firebase?.auth?.().currentUser; } catch (_) { return false; }
  }

  function showAccountGate() {
    let modal = document.getElementById('sbhOrderAccountGate');
    if (modal) { modal.style.display = 'flex'; return; }
    const next = depositUrl();
    const registerUrl = 'register.html?returnTo=' + encodeURIComponent(next);
    const loginUrl = 'login.html?returnTo=' + encodeURIComponent(next);
    modal = document.createElement('div');
    modal.id = 'sbhOrderAccountGate';
    modal.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(2,6,23,.84);backdrop-filter:blur(9px)';
    const card = document.createElement('div');
    card.style.cssText = 'width:min(100%,430px);padding:26px;border:1px solid rgba(212,175,55,.4);border-radius:20px;background:#101827;color:#f8fafc;box-shadow:0 22px 65px rgba(0,0,0,.5);font-family:inherit;text-align:center';
    const heading = document.createElement('h2');
    heading.textContent = 'Un compte est nécessaire';
    heading.style.cssText = 'font-size:1.25rem;margin:0 0 10px;color:#fff';
    const description = document.createElement('p');
    description.textContent = 'Créez votre compte gratuitement ou connectez-vous. Nous vous guiderons ensuite vers le dépôt de votre solde.';
    description.style.cssText = 'font-size:.92rem;line-height:1.6;color:#cbd5e1;margin:0 0 20px';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:10px';
    const register = document.createElement('a');
    register.href = registerUrl;
    register.textContent = 'Créer un compte';
    register.style.cssText = 'padding:12px 10px;border-radius:12px;background:#d4af37;color:#111827;font-weight:800;text-decoration:none';
    const login = document.createElement('a');
    login.href = loginUrl;
    login.textContent = 'Se connecter';
    login.style.cssText = 'padding:12px 10px;border-radius:12px;border:1px solid rgba(255,255,255,.18);color:#fff;font-weight:800;text-decoration:none';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Continuer à consulter les services';
    close.style.cssText = 'margin-top:14px;border:0;background:transparent;color:#94a3b8;font:600 .82rem system-ui;cursor:pointer';
    close.addEventListener('click', () => modal.remove());
    actions.append(register, login);
    card.append(heading, description, actions, close);
    modal.append(card);
    document.body.append(modal);
  }

  window.SBHOrderAccess = {
    requireAccount() {
      if (isAuthenticated()) return true;
      showAccountGate();
      return false;
    },
    openDeposit() {
      if (!isAuthenticated()) { showAccountGate(); return; }
      location.href = depositUrl();
    },
    buildOrderReturnUrl: buildOrderUrl
  };
})();