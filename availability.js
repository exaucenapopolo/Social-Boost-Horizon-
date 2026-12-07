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

  function addStyles() {
    if (document.getElementById('sbhAvailabilityStyles')) return;
    const style = document.createElement('style');
    style.id = 'sbhAvailabilityStyles';
    style.textContent = [
      '.sbh-maintenance-choice{opacity:.82!important;filter:saturate(.65);cursor:not-allowed!important;position:relative;border:1px solid rgba(248,113,113,.6)!important}',
      '.sbh-maintenance-choice .sbh-maintenance-badge{display:inline-flex;align-items:center;gap:5px;margin:7px 0 0;padding:5px 9px;border-radius:30px;background:rgba(185,28,28,.26);border:1px solid rgba(248,113,113,.65);color:#fff;font-size:.68rem;font-weight:800;letter-spacing:.02em}',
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

  function disableChoice(element, item) {
    if (!element) return;
    element.classList.add('sbh-maintenance-choice');
    element.dataset.maintenanceEnabled = 'false';
    element.setAttribute('aria-disabled', 'true');
    element.setAttribute('title', item.message || 'Temporairement indisponible');
    const target = element.querySelector('.pm-body, .card-content, .modal-option-content') || element;
    let badge = element.querySelector('.sbh-maintenance-badge');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'sbh-maintenance-badge';
      badge.innerHTML = '<i class="fas fa-tools" aria-hidden="true"></i> Indisponible · Maintenance';
      target.appendChild(badge);
    }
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

  function blockUnverifiedPaymentChoices() {
    const blockedItems = {};
    document.querySelectorAll('[data-maintenance-key^="payment_"]').forEach(element => {
      blockedItems[element.dataset.maintenanceKey] = {
        enabled: false,
        message: 'La disponibilité de ce moyen de paiement ne peut pas être vérifiée. Réessayez plus tard.'
      };
    });
    applyDashboard(blockedItems);
  }

  function applyDashboard(items) {
    document.querySelectorAll('[data-maintenance-key]').forEach(element => {
      const item = items[element.dataset.maintenanceKey];
      if (!item) return;
      if (item.enabled === false) disableChoice(element, item);
      else enableChoice(element);
    });
    prioritizePaymentChoices();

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

  function showPageMaintenance(item) {
    addStyles();
    document.body.style.overflow = 'hidden';
    document.querySelectorAll('body > *:not(#sbhMaintenanceOverlay)').forEach(node => {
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

  async function init() {
    const pathParts = window.location.pathname.split('/').filter(Boolean);
    let currentPage = String(pathParts[pathParts.length - 1] || '').toLowerCase();
    if (currentPage.endsWith('.html')) currentPage = currentPage.slice(0, -5);
    const pageKey = PAGE_AVAILABILITY[currentPage];

    try {
      const response = await fetch('/api/availability', {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (!response.ok) throw new Error('Réponse disponibilité HTTP ' + response.status);
      const data = await response.json();
      if (!data || !data.success || !data.items) throw new Error('Paramètres de disponibilité invalides.');

      if (pageKey && data.items[pageKey] && data.items[pageKey].enabled === false) {
        showPageMaintenance(data.items[pageKey]);
        return;
      }
      applyDashboard(data.items);
    } catch (error) {
      console.warn('[SBH Availability] Statut non vérifié:', error.message);
      blockUnverifiedPaymentChoices();
      if (pageKey) {
        showPageMaintenance({
          message: 'La disponibilité de ce moyen de paiement ne peut pas être vérifiée pour le moment. Pour protéger votre compte, la page reste bloquée. Revenez dans quelques instants.'
        });
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
