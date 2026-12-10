(() => {
  'use strict';

  const PAGE_AVAILABILITY = Object.freeze({
    'paiement-carte': 'payment_card',
    'fonds': 'payment_cameroon',
    'paid': 'payment_africa',
    'ashtechpay': 'payment_ashtech',
    'commander': 'order_standard',
    'commande-automatique': 'order_automatic',
    'commande-revendeur': 'order_reseller',
    'commande-avancee': 'order_advanced'
  });

  const COUNTRY_PAGE_KEYS = Object.freeze({
    'paiement-carte':'payment_card',
    'fonds':'payment_cameroon',
    'paid':'payment_africa',
    'ashtechpay':'payment_ashtech'
  });

  let activeCountryRule = null;
  let countryObserver = null;
  let lastItems = null;
  let refreshInFlight = false;
  const previousInlineStyles = new WeakMap();

  function addStyles() {
    if (document.getElementById('sbhAvailabilityStyles')) return;
    const style = document.createElement('style');
    style.id = 'sbhAvailabilityStyles';
    style.textContent = [
      '.sbh-maintenance-choice{opacity:1!important;filter:none!important;cursor:not-allowed!important;pointer-events:none!important;position:relative;border:1px solid rgba(248,113,113,.95)!important;background:linear-gradient(135deg,rgba(153,27,27,.98),rgba(127,29,29,.96))!important;box-shadow:inset 0 0 0 1px rgba(255,255,255,.05),0 8px 22px rgba(127,29,29,.22)!important;color:#fff!important}',
      '.sbh-maintenance-choice .pm-body,.sbh-maintenance-choice .card-content,.sbh-maintenance-choice .modal-option-content,.sbh-maintenance-choice > div:not(.pm-icon){filter:none!important;opacity:1!important;color:#fff!important}',
      '.sbh-maintenance-choice .pm-desc,.sbh-maintenance-choice p{color:rgba(255,255,255,.88)!important}',
      '.sbh-maintenance-choice .pm-icon,.sbh-maintenance-choice .pm-arrow{color:#fff!important}',
      '.sbh-country-unavailable{opacity:.38!important;filter:grayscale(1)!important;cursor:not-allowed!important;pointer-events:none!important;position:relative}',
      '.sbh-country-unverified{opacity:.45!important;filter:grayscale(1)!important;pointer-events:none!important}',
      '.sbh-country-status{display:inline-flex;align-items:center;margin-left:auto;padding:3px 7px;border-radius:20px;background:rgba(153,27,27,.9);color:#fff;font-size:.62rem;font-weight:800}',
      '.sbh-maintenance-choice .sbh-maintenance-badge{position:absolute;left:50%;top:50%;right:auto;bottom:auto;transform:translate(-50%,-50%);z-index:3;display:inline-flex;align-items:center;justify-content:center;gap:7px;margin:0;padding:9px 16px;border-radius:30px;background:rgba(127,29,29,.98);border:1px solid rgba(254,202,202,.9);color:#fff;font-size:.78rem;font-weight:900;letter-spacing:.03em;box-shadow:0 4px 14px rgba(0,0,0,.3);white-space:nowrap}',
      '.sbh-availability-warning{position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:2147483000;max-width:calc(100vw - 24px);padding:10px 15px;border:1px solid rgba(248,191,36,.55);border-radius:12px;background:#292014;color:#fff;font:600 12px/1.45 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35);text-align:center}',
      '.sbh-maintenance-overlay{position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:22px;background:rgba(5,8,13,.48);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}',
      '.sbh-maintenance-card{width:min(100%,480px);padding:clamp(24px,5vw,38px);border:1px solid rgba(248,113,113,.6);border-radius:22px;background:linear-gradient(145deg,#2b171d,#12171e);box-shadow:0 24px 90px rgba(0,0,0,.65);text-align:center;color:#f4f6f8;font-family:Inter,system-ui,sans-serif}',
      '.sbh-maintenance-icon{width:66px;height:66px;margin:0 auto 18px;border-radius:20px;display:grid;place-items:center;background:rgba(185,28,28,.24);color:#fb7185;font-size:1.6rem}',
      '.sbh-maintenance-card h2{font-size:clamp(1.25rem,4vw,1.6rem);margin:0 0 10px;color:#fff}',
      '.sbh-maintenance-card p{margin:0;color:#c3cad4;font-size:.92rem;line-height:1.7}',
      '.sbh-maintenance-card .sbh-maintenance-note{display:block;margin-top:10px;color:#929cab;font-size:.78rem}',
      '.sbh-maintenance-home{display:inline-flex;align-items:center;justify-content:center;gap:9px;margin-top:22px;padding:12px 18px;border-radius:11px;background:#b91c1c;border:1px solid rgba(248,113,113,.6);color:#fff;text-decoration:none;font-weight:800}'
    ].join('');
    document.head.appendChild(style);
  }

  function disableChoice(element, item, badgeText) {
    if (!element) return;
    element.classList.add('sbh-maintenance-choice');
    element.dataset.maintenanceEnabled = 'false';
    element.setAttribute('aria-disabled', 'true');
    element.setAttribute('title', item.message || 'Temporairement indisponible');
    let badge = element.querySelector('.sbh-maintenance-badge');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'sbh-maintenance-badge';
      element.appendChild(badge);
    }
    badge.innerHTML = '<i class="fas fa-tools" aria-hidden="true"></i> ' + (badgeText || 'Indisponible · Maintenance');
  }

  function enableChoice(element) {
    if (!element) return;
    element.classList.remove('sbh-maintenance-choice');
    element.dataset.maintenanceEnabled = 'true';
    element.removeAttribute('aria-disabled');
    element.removeAttribute('title');
    element.querySelectorAll('.sbh-maintenance-badge').forEach(node => node.remove());
  }

  function prioritizePaymentChoices() {
    const groups = new Map();
    document.querySelectorAll('[data-maintenance-key^="payment_"]').forEach(element => {
      const parent = element.parentElement;
      if (!parent) return;
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push(element);
    });
    groups.forEach((choices, parent) => {
      if (choices.length < 2) return;
      const marker = document.createComment('payment-method-order');
      parent.insertBefore(marker, choices[0]);
      choices.sort((a, b) => {
        const aDisabled = a.dataset.maintenanceEnabled === 'false' ? 1 : 0;
        const bDisabled = b.dataset.maintenanceEnabled === 'false' ? 1 : 0;
        if (aDisabled !== bDisabled) return aDisabled - bDisabled;
        const aPriority = a.dataset.maintenanceKey === 'payment_ashtech' ? 0 : 1;
        const bPriority = b.dataset.maintenanceKey === 'payment_ashtech' ? 0 : 1;
        return aPriority - bPriority;
      });
      const fragment = document.createDocumentFragment();
      choices.forEach(element => fragment.appendChild(element));
      marker.replaceWith(fragment);
    });
  }

  function applyDashboard(items) {
    document.querySelectorAll('[data-maintenance-key]').forEach(element => {
      const item = items[element.dataset.maintenanceKey];
      if (!item || item.enabled === false) disableChoice(element, item || { message: 'Disponibilité non confirmée.' });
      else enableChoice(element);
    });
    prioritizePaymentChoices();

    if (window.__sbhAvailabilityChoiceHandlersBound) return;
    window.__sbhAvailabilityChoiceHandlersBound = true;

    document.addEventListener('click', event => {
      const choice = event.target.closest('[data-maintenance-key]');
      if (!choice || choice.dataset.maintenanceEnabled !== 'false') return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }, true);

    document.addEventListener('keydown', event => {
      const choice = event.target.closest('[data-maintenance-key]');
      if (!choice || choice.dataset.maintenanceEnabled !== 'false') return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
  }

  function restoreCountrySelects() {
    document.querySelectorAll('#country,#countrySelect').forEach(select => {
      if (select.dataset.sbhOriginalDisabled !== undefined) {
        select.disabled = select.dataset.sbhOriginalDisabled === 'true';
        delete select.dataset.sbhOriginalDisabled;
      }
      Array.from(select.options || []).forEach(option => {
        if (option.dataset.sbhOriginalDisabled !== undefined) {
          option.disabled = option.dataset.sbhOriginalDisabled === 'true';
          delete option.dataset.sbhOriginalDisabled;
        }
      });
    });
    document.querySelectorAll('.country-item[data-code]').forEach(element => element.classList.remove('sbh-country-unverified'));
  }

  function applyCountryRestrictions(item) {
    if (!item) return;
    const blocked = new Set((item.blockedCountries || []).map(code => String(code || '').trim().toUpperCase()));

    document.querySelectorAll('#country,#countrySelect').forEach(select => {
      if (select.dataset.sbhOriginalDisabled === undefined) select.dataset.sbhOriginalDisabled = String(!!select.disabled);
      select.disabled = select.dataset.sbhOriginalDisabled === 'true';
      Array.from(select.options || []).forEach(option => {
        const code = String(option.value || '').trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(code)) return;
        if (option.dataset.sbhOriginalDisabled === undefined) option.dataset.sbhOriginalDisabled = String(!!option.disabled);
        if (option.dataset.sbhOriginalLabel === undefined) option.dataset.sbhOriginalLabel = option.textContent.replace(/\s+· Indisponible$/, '');
        const unavailable = blocked.has(code);
        option.disabled = option.dataset.sbhOriginalDisabled === 'true' || unavailable;
        const nextLabel = unavailable ? option.dataset.sbhOriginalLabel + ' · Indisponible' : option.dataset.sbhOriginalLabel;
        if (option.textContent !== nextLabel) option.textContent = nextLabel;
      });

      if (select.value && blocked.has(String(select.value).trim().toUpperCase())) {
        const fallback = Array.from(select.options || []).find(option => option.value && !option.disabled);
        if (fallback && select.value !== fallback.value) {
          select.value = fallback.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
    });

    document.querySelectorAll('.country-item[data-code]').forEach(element => {
      const unavailable = blocked.has(String(element.dataset.code || '').trim().toUpperCase());
      element.classList.toggle('sbh-country-unavailable', unavailable);
      element.dataset.maintenanceEnabled = unavailable ? 'false' : 'true';
      element.setAttribute('aria-disabled', unavailable ? 'true' : 'false');
      element.title = unavailable ? 'Ce pays est temporairement indisponible pour ce moyen de paiement.' : '';
      let badge = element.querySelector('.sbh-country-status');
      if (unavailable && !badge) {
        badge = document.createElement('span');
        badge.className = 'sbh-country-status';
        badge.textContent = 'Indisponible';
        element.appendChild(badge);
      } else if (!unavailable && badge) {
        badge.remove();
      }
    });
  }

  function setCountryControlsUnverified() {
    document.querySelectorAll('#country,#countrySelect').forEach(select => {
      if (select.dataset.sbhOriginalDisabled === undefined) select.dataset.sbhOriginalDisabled = String(!!select.disabled);
      select.disabled = true;
      Array.from(select.options || []).forEach(option => {
        const code = String(option.value || '').trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(code)) return;
        if (option.dataset.sbhOriginalDisabled === undefined) option.dataset.sbhOriginalDisabled = String(!!option.disabled);
        option.disabled = true;
      });
    });
    document.querySelectorAll('.country-item[data-code]').forEach(element => element.classList.add('sbh-country-unverified'));
  }

  function bindCountryControls() {
    if (window.__sbhAvailabilityCountryClickBound) return;
    window.__sbhAvailabilityCountryClickBound = true;
    document.addEventListener('click', event => {
      const blocked = event.target.closest('.country-item[data-maintenance-enabled="false"]');
      if (!blocked) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }, true);
  }

  function observeCountryControls(item) {
    activeCountryRule = item || null;
    applyCountryRestrictions(activeCountryRule);
    bindCountryControls();
    if (countryObserver) countryObserver.disconnect();
    if (document.body) {
      countryObserver = new MutationObserver(() => {
        if (activeCountryRule) applyCountryRestrictions(activeCountryRule);
      });
      countryObserver.observe(document.body, { childList: true, subtree: true });
    }
  }

  function showAvailabilityWarning() {
    addStyles();
    if (document.getElementById('sbhAvailabilityWarning')) return;
    const warning = document.createElement('div');
    warning.id = 'sbhAvailabilityWarning';
    warning.className = 'sbh-availability-warning';
    warning.textContent = 'Vérification des disponibilités impossible. Les paiements sont temporairement bloqués par sécurité. Réessayez dans quelques instants.';
    document.body.appendChild(warning);
  }

  function clearAvailabilityWarning() {
    document.getElementById('sbhAvailabilityWarning')?.remove();
  }

  function showPageMaintenance(item) {
    addStyles();
    if (document.getElementById('sbhMaintenanceOverlay')) return;
    document.body.style.overflow = 'hidden';
    document.querySelectorAll('body > *:not(#sbhMaintenanceOverlay):not(#sbhAvailabilityWarning)').forEach(node => {
      previousInlineStyles.set(node, {
        filter: node.style.filter,
        pointerEvents: node.style.pointerEvents,
        userSelect: node.style.userSelect,
        ariaHidden: node.getAttribute('aria-hidden')
      });
      node.style.filter = 'blur(6px)';
      node.style.pointerEvents = 'none';
      node.style.userSelect = 'none';
      node.setAttribute('aria-hidden', 'true');
    });

    const overlay = document.createElement('div');
    overlay.id = 'sbhMaintenanceOverlay';
    overlay.className = 'sbh-maintenance-overlay';
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'sbhMaintenanceTitle');
    overlay.innerHTML = [
      '<div class="sbh-maintenance-card">',
      '<div class="sbh-maintenance-icon"><i class="fas fa-tools"></i></div>',
      '<h2 id="sbhMaintenanceTitle">Service indisponible · Maintenance</h2>',
      '<p></p>',
      '<span class="sbh-maintenance-note">Nos équipes travaillent à rétablir le service. Merci de revenir un peu plus tard.</span>',
      '<a class="sbh-maintenance-home" href="dashboard.html"><i class="fas fa-arrow-left"></i> Retour au tableau de bord</a>',
      '</div>'
    ].join('');
    overlay.querySelector('p').textContent = item.message || 'Ce service est temporairement en maintenance.';
    document.body.appendChild(overlay);
  }

  function hidePageMaintenance() {
    document.getElementById('sbhMaintenanceOverlay')?.remove();
    document.body.style.overflow = '';
    document.querySelectorAll('body > *').forEach(node => {
      const previous = previousInlineStyles.get(node);
      if (!previous) return;
      node.style.filter = previous.filter;
      node.style.pointerEvents = previous.pointerEvents;
      node.style.userSelect = previous.userSelect;
      if (previous.ariaHidden === null) node.removeAttribute('aria-hidden');
      else node.setAttribute('aria-hidden', previous.ariaHidden);
      previousInlineStyles.delete(node);
    });
  }

  function applyItems(items, currentPage, pageKey) {
    lastItems = items;
    clearAvailabilityWarning();
    restoreCountrySelects();
    applyDashboard(items);

    const pageRule = pageKey ? items[pageKey] : null;
    if (pageRule && pageRule.enabled === false) showPageMaintenance(pageRule);
    else hidePageMaintenance();

    const paymentKey = COUNTRY_PAGE_KEYS[currentPage];
    if (paymentKey && items[paymentKey]) observeCountryControls(items[paymentKey]);
    else if (countryObserver) {
      countryObserver.disconnect();
      countryObserver = null;
      activeCountryRule = null;
    }
  }

  async function refreshAvailability(currentPage, pageKey) {
    if (refreshInFlight) return false;
    refreshInFlight = true;
    try {
      const response = await fetch('/api/availability?_sbh=' + Date.now(), {
        method: 'GET',
        cache: 'no-store',
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          Pragma: 'no-cache'
        }
      });
      if (!response.ok) throw new Error('Réponse disponibilité HTTP ' + response.status);
      const data = await response.json();
      if (!data || data.success !== true || !data.items) throw new Error('Paramètres de disponibilité invalides.');
      applyItems(data.items, currentPage, pageKey);
      return true;
    } catch (error) {
      console.warn('[SBH Availability] Statut non vérifié :', error.message);
      // Ne jamais afficher « disponible » sans confirmation fraîche du serveur.
      addStyles();
      showAvailabilityWarning();
      document.querySelectorAll('[data-maintenance-key]').forEach(element => {
        disableChoice(element, { message: 'Disponibilité impossible à vérifier. Réessayez dans quelques instants.' }, 'Vérification impossible');
      });
      if (COUNTRY_PAGE_KEYS[currentPage]) setCountryControlsUnverified();
      return false;
    } finally {
      refreshInFlight = false;
    }
  }

  async function init() {
    const pathParts = window.location.pathname.split('/').filter(Boolean);
    let currentPage = String(pathParts[pathParts.length - 1] || '').toLowerCase();
    if (currentPage.endsWith('.html')) currentPage = currentPage.slice(0, -5);
    const pageKey = PAGE_AVAILABILITY[currentPage];

    await refreshAvailability(currentPage, pageKey);

    // Une page ou une PWA déjà ouverte ne doit pas conserver l'ancien statut pendant des heures.
    window.setInterval(() => {
      if (document.visibilityState === 'visible') refreshAvailability(currentPage, pageKey);
    }, 25000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshAvailability(currentPage, pageKey);
    });
    window.addEventListener('pageshow', () => refreshAvailability(currentPage, pageKey));
    window.addEventListener('focus', () => refreshAvailability(currentPage, pageKey));

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('controllerchange', () => window.location.reload(), { once: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
