(() => {
  'use strict';

  const STORAGE_KEY = 'sbhNavigationPreviousInternalPage';
  const STYLE_ID = 'sbh-back-navigation-style';
  const BAR_ID = 'sbh-back-navigation';

  const getSafeInternalUrl = (value) => {
    if (!value) return null;
    try {
      const url = new URL(value, window.location.href);
      if (url.origin !== window.location.origin) return null;
      const current = new URL(window.location.href);
      if (url.pathname === current.pathname && url.search === current.search && url.hash === current.hash) return null;
      return url.href;
    } catch (_) {
      return null;
    }
  };

  const getStoredPreviousPage = () => {
    try {
      return getSafeInternalUrl(window.sessionStorage.getItem(STORAGE_KEY));
    } catch (_) {
      return null;
    }
  };

  const getFallbackUrl = () => {
    const path = window.location.pathname.toLowerCase();
    const page = path.split('/').filter(Boolean).pop() || 'index.html';

    if (page === 'index.html' || path === '/') return null;

    if (/^(admin|mc)\.html$/.test(page)) return new URL('dashboard.html', window.location.href).href;
    if (/^(dashboard-boutique|ma-boutique|gestion-boutique|creer-boutique)\.html$/.test(page)) {
      return new URL(page === 'dashboard-boutique.html' ? 'dashboard.html' : 'dashboard-boutique.html', window.location.href).href;
    }
    if (/^(dashboard|dashboard_proprietaire)\.html$/.test(page)) return new URL('index.html', window.location.href).href;

    if (/^(command|commande|commandes|commande 2|commande-automatique|commande-avancee|commande-revendeur|commander|mes-commandes-auto|historique-avancee|historique-reclamations|wallet|profil|depot|paiement-carte|payment|payments|payment-success|success|paid|reclamation|parrainage|statistiques|assistant|assistance|abonnement)\.html$/.test(page)) {
      return new URL('dashboard.html', window.location.href).href;
    }

    return new URL('index.html', window.location.href).href;
  };

  const getExplicitReturnUrl = () => {
    const params = new URLSearchParams(window.location.search);
    for (const key of ['returnTo', 'return', 'backTo', 'previous']) {
      const candidate = getSafeInternalUrl(params.get(key));
      if (candidate) return candidate;
    }

    const from = (params.get('from') || '').toLowerCase();
    if (from === 'dashboard') return new URL('dashboard.html', window.location.href).href;
    if (from === 'home' || from === 'homepage') return new URL('index.html', window.location.href).href;
    return null;
  };

  const getSameOriginReferrer = () => getSafeInternalUrl(document.referrer);

  const rememberInternalNavigation = () => {
    document.addEventListener('click', (event) => {
      const target = event.target;
      const link = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
      if (!link || link.hasAttribute('download')) return;
      if (link.target && link.target.toLowerCase() !== '_self') return;

      let destination;
      try {
        destination = new URL(link.href, window.location.href);
      } catch (_) {
        return;
      }
      if (destination.origin !== window.location.origin) return;

      const current = new URL(window.location.href);
      if (destination.pathname === current.pathname && destination.search === current.search) return;

      try {
        window.sessionStorage.setItem(STORAGE_KEY, window.location.href);
      } catch (_) {
        // L'historique natif reste disponible si le stockage est bloqué.
      }
    }, true);
  };

  const addStyles = () => {
    if (document.getElementById(STYLE_ID)) return;

    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '#sbh-back-navigation {',
      '  position: sticky; top: 0; z-index: 10000; display: flex; align-items: center;',
      '  width: 100%; min-height: 48px; box-sizing: border-box;',
      '  padding: 6px clamp(12px, 2.4vw, 28px);',
      '  background: linear-gradient(90deg, rgba(7,14,27,.94), rgba(10,22,43,.88));',
      '  border-bottom: 1px solid rgba(212,175,55,.18);',
      '  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);',
      '}',
      '#sbh-back-navigation .sbh-back-button {',
      '  display: inline-flex; align-items: center; justify-content: center; gap: 9px;',
      '  min-height: 36px; padding: 0 15px; border: 1px solid rgba(212,175,55,.48);',
      '  border-radius: 999px; color: #fff; background: linear-gradient(135deg,#172b4d,#0b172c);',
      '  box-shadow: 0 5px 18px rgba(0,0,0,.22), inset 0 1px 0 rgba(255,255,255,.08);',
      '  font-family: inherit; font-size: 13px; font-weight: 700; line-height: 1.1; letter-spacing: .01em;',
      '  cursor: pointer; -webkit-tap-highlight-color: transparent;',
      '  transition: transform .18s ease, border-color .18s ease, box-shadow .18s ease, opacity .18s ease;',
      '}',
      '#sbh-back-navigation .sbh-back-button svg {',
      '  width: 17px; height: 17px; flex: 0 0 17px; fill: none; stroke: currentColor;',
      '  stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round;',
      '}',
      '#sbh-back-navigation .sbh-back-button:hover {',
      '  transform: translateX(-2px); border-color: rgba(244,201,93,.9);',
      '  box-shadow: 0 7px 22px rgba(0,0,0,.3), 0 0 0 3px rgba(212,175,55,.08);',
      '}',
      '#sbh-back-navigation .sbh-back-button:active { transform: scale(.97); }',
      '#sbh-back-navigation .sbh-back-button:focus-visible { outline: 3px solid rgba(77,166,255,.85); outline-offset: 3px; }',
      '#sbh-back-navigation .sbh-back-button:disabled { cursor: default; opacity: .48; box-shadow: none; transform: none; }',
      '@media (max-width:520px) {',
      '  #sbh-back-navigation { min-height: 46px; padding: 5px 12px; }',
      '  #sbh-back-navigation .sbh-back-button { min-height: 35px; padding: 0 13px; font-size: 12px; }',
      '}',
      '@media (prefers-reduced-motion:reduce) { #sbh-back-navigation .sbh-back-button { transition: none; } }'
    ].join('\n');
    document.head.appendChild(style);
  };

  const createBackBar = () => {
    if (!document.body || document.getElementById(BAR_ID)) return;

    addStyles();

    const bar = document.createElement('div');
    bar.id = BAR_ID;
    bar.setAttribute('role', 'navigation');
    bar.setAttribute('aria-label', 'Navigation de la page précédente');

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sbh-back-button';
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M19 12H5"></path><path d="m12 19-7-7 7-7"></path></svg><span>Retour</span>';
    button.setAttribute('aria-label', 'Retourner à la page précédente');

    const referrer = getSameOriginReferrer();
    const explicit = getExplicitReturnUrl();
    const stored = getStoredPreviousPage();
    const fallback = getFallbackUrl();
    const hasKnownDestination = Boolean(referrer || explicit || stored || fallback);

    if (!hasKnownDestination) {
      button.disabled = true;
      button.title = 'Vous êtes déjà sur la page d’accueil';
    } else {
      button.title = 'Retourner à la page précédente';
    }

    button.addEventListener('click', () => {
      const currentReferrer = getSameOriginReferrer();

      // L'historique natif restaure également le scroll et l'état exact de la page précédente.
      if (currentReferrer && window.history.length > 1) {
        window.history.back();
        return;
      }

      const destination = getExplicitReturnUrl() || currentReferrer || getStoredPreviousPage() || getFallbackUrl();
      if (destination) window.location.assign(destination);
    });

    bar.appendChild(button);
    document.body.insertBefore(bar, document.body.firstChild);
  };

  const init = () => {
    rememberInternalNavigation();
    createBackBar();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();