(() => {
  'use strict';
  const API_URL = '/api/price-simulator/catalog';
  const FLOWS = [
    { key: 'standard', label: 'Commande standard', page: 'commander.html' },
    { key: 'reseller', label: 'Commande revendeur', page: 'commande-revendeur.html' },
    { key: 'automatic', label: 'Commande automatique', page: 'commande-automatique.html' },
    { key: 'advanced', label: 'Commande avancée', page: 'commande-avancee.html' }
  ];
  const formatNumber = value => new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 }).format(Math.max(0, Math.round(Number(value) || 0)));
  const formatPrice = value => formatNumber(value) + ' FCFA';

  function firebaseAuth() {
    try {
      if (window.firebase && Array.isArray(window.firebase.apps) && window.firebase.apps.length) return window.firebase.auth();
    } catch (_) {}
    return null;
  }

  function setOptions(select, options, placeholder) {
    select.innerHTML = '';
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = placeholder;
    select.appendChild(empty);
    options.forEach(item => {
      const option = document.createElement('option');
      option.value = String(item.value);
      option.textContent = item.label;
      select.appendChild(option);
    });
  }

  function buildOrderUrl(flow, service, quantity) {
    const params = new URLSearchParams();
    params.set('sbh_share', '1');
    params.set('serviceId', String(service.id));
    params.set('serviceName', String(service.name || ''));
    if (!service.isCustomComments) params.set('quantity', String(quantity));
    return flow.page + '?' + params.toString();
  }

  function mount(root, catalog) {
    const variant = root.dataset.variant === 'full' ? 'full' : 'compact';
    root.innerHTML = [
      '<div class="sbh-sim-shell ' + (variant === 'full' ? 'sbh-sim-shell-full' : 'sbh-sim-shell-compact') + '">',
        '<div class="sbh-sim-card">',
          '<div class="sbh-sim-grid">',
            '<div class="sbh-sim-field"><label>Type de commande</label><select data-role="flow" aria-label="Type de commande"></select></div>',
            '<div class="sbh-sim-field"><label>Plateforme</label><select data-role="platform" aria-label="Plateforme" disabled><option value="">Chargement...</option></select></div>',
            '<div class="sbh-sim-field" style="grid-column:1/-1;"><label>Service</label><select data-role="service" aria-label="Service" disabled><option value="">Choisissez d’abord une plateforme</option></select></div>',
          '</div>',
          '<div class="sbh-sim-quantity" data-role="quantityBox" hidden>',
            '<div class="sbh-sim-quantity-head"><label>Quantité souhaitée</label><output class="sbh-sim-quantity-output" data-role="quantityValue">1</output></div>',
            '<input class="sbh-sim-range" type="range" data-role="quantity" min="1" max="1" step="1" value="1" aria-label="Quantité souhaitée">',
            '<div class="sbh-sim-range-scale"><span data-role="minimum">1</span><span data-role="maximum">1</span></div>',
          '</div>',
          '<div class="sbh-sim-result">',
            '<div><div class="sbh-sim-result-label">Prix total</div><div class="sbh-sim-result-price" data-role="total">—</div><div class="sbh-sim-result-detail" data-role="detail">Sélectionnez un service pour calculer le prix.</div></div>',
            '<a class="sbh-sim-cta" data-role="cta" href="commander.html" aria-disabled="true">Passer commande <i class="fas fa-arrow-right"></i></a>',
          '</div>',
          '<p class="sbh-sim-note" data-role="note">Les tarifs affichés sont calculés à partir des catalogues de services actuellement disponibles.</p>',
        '</div>',
      '</div>'
    ].join('');

    const flowSelect = root.querySelector('[data-role="flow"]');
    const platformSelect = root.querySelector('[data-role="platform"]');
    const serviceSelect = root.querySelector('[data-role="service"]');
    const quantityBox = root.querySelector('[data-role="quantityBox"]');
    const quantitySlider = root.querySelector('[data-role="quantity"]');
    const quantityValue = root.querySelector('[data-role="quantityValue"]');
    const minimumLabel = root.querySelector('[data-role="minimum"]');
    const maximumLabel = root.querySelector('[data-role="maximum"]');
    const totalLabel = root.querySelector('[data-role="total"]');
    const detailLabel = root.querySelector('[data-role="detail"]');
    const noteLabel = root.querySelector('[data-role="note"]');
    const cta = root.querySelector('[data-role="cta"]');

    const availableFlows = FLOWS.filter(flow => Array.isArray(catalog.paths && catalog.paths[flow.key]) && catalog.paths[flow.key].length);
    setOptions(flowSelect, FLOWS.map(flow => {
      const available = availableFlows.some(item => item.key === flow.key);
      return { value: flow.key, label: flow.label + (available ? '' : ' — indisponible') };
    }), 'Choisir un parcours');
    Array.from(flowSelect.options).forEach(option => {
      if (option.value && !availableFlows.some(flow => flow.key === option.value)) option.disabled = true;
    });
    const defaultFlow = availableFlows.some(flow => flow.key === 'standard') ? 'standard' : (availableFlows[0] && availableFlows[0].key);
    flowSelect.value = defaultFlow || '';

    let services = [];
    let selectedService = null;
    let currentFlow = null;

    function clearQuote(message) {
      selectedService = null;
      quantityBox.hidden = true;
      totalLabel.textContent = '—';
      detailLabel.textContent = message;
      cta.setAttribute('aria-disabled', 'true');
      cta.href = '#';
    }

    function refreshPlatforms() {
      currentFlow = FLOWS.find(flow => flow.key === flowSelect.value) || null;
      services = currentFlow ? (catalog.paths[currentFlow.key] || []) : [];
      const counts = new Map();
      services.forEach(service => {
        const name = service.platform || 'Autre';
        counts.set(name, (counts.get(name) || 0) + 1);
      });
      const platforms = [...counts.entries()].sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0], 'fr'));
      platformSelect.disabled = !platforms.length;
      setOptions(platformSelect, platforms.map(([name,count]) => ({ value: name, label: name + ' (' + formatNumber(count) + ')' })), platforms.length ? 'Choisir une plateforme' : 'Aucune offre disponible');
      serviceSelect.disabled = true;
      setOptions(serviceSelect, [], 'Choisissez une plateforme');
      quantityBox.hidden = true;
      clearQuote(platforms.length ? 'Choisissez une plateforme et un service.' : 'Ce parcours est momentanément indisponible.');
      if (platforms.length) {
        platformSelect.value = platforms[0][0];
        refreshServices();
      }
      if (currentFlow && currentFlow.key === 'reseller') {
        noteLabel.textContent = catalog.personalizedDiscount
          ? 'Votre remise revendeur personnelle est prise en compte dans ce calcul.'
          : 'Simulation revendeur indicative ; votre taux personnel sera appliqué après connexion.';
      } else {
        noteLabel.textContent = 'Tarif calculé à partir du catalogue actuellement disponible. Le montant est recalculé dès que vous changez le service ou la quantité.';
      }
    }

    function refreshServices() {
      const platform = platformSelect.value;
      const filtered = services.filter(service => (service.platform || 'Autre') === platform);
      const sorted = filtered.slice().sort((a,b) => String(a.name).localeCompare(String(b.name), 'fr'));
      serviceSelect.disabled = !sorted.length;
      setOptions(serviceSelect, sorted.map(service => ({
        value: service.id,
        label: service.name + ' · ' + (service.pricingMode === 'package' ? 'forfait' :
          (service.pricingMode === 'per_unit' ? formatPrice(service.priceXAF) + '/unité' : formatPrice(service.priceXAF) + '/1 000'))
      })), sorted.length ? 'Choisir un service' : 'Aucun service sur cette plateforme');
      clearQuote('Choisissez le service à simuler.');
      if (sorted.length) {
        serviceSelect.value = String(sorted[0].id);
        selectService();
      }
    }

    function selectService() {
      selectedService = services.find(service =>
        String(service.id) === String(serviceSelect.value) &&
        (service.platform || 'Autre') === platformSelect.value) || null;
      if (!selectedService) {
        clearQuote('Choisissez un service pour afficher son prix.');
        return;
      }

      let min = Math.max(1, Number(selectedService.min) || 1);
      let max = Math.max(min, Number(selectedService.max) || min);
      if (selectedService.pricingMode === 'package') min = max = 1;
      quantitySlider.min = String(min);
      quantitySlider.max = String(max);
      quantitySlider.step = '1';
      quantitySlider.value = String(min);
      quantitySlider.disabled = selectedService.pricingMode === 'package' || max <= min;
      minimumLabel.textContent = formatNumber(min);
      maximumLabel.textContent = formatNumber(max);
      quantityBox.hidden = false;
      updateQuote();
    }

    function updateQuote() {
      if (!selectedService || !currentFlow) return;
      const quantity = Math.max(1, Number(quantitySlider.value) || 1);
      quantityValue.textContent = formatNumber(quantity);

      let subtotal;
      if (selectedService.pricingMode === 'package') subtotal = selectedService.priceXAF;
      else if (selectedService.pricingMode === 'per_unit') subtotal = selectedService.priceXAF * quantity;
      else subtotal = Math.round(selectedService.priceXAF * quantity / 1000);

      let total = subtotal;
      if (currentFlow.key === 'reseller') {
        const discount = Math.round(subtotal * (Number(catalog.resellerDiscountRate) || 0) / 100);
        total = Math.max(0, subtotal - discount);
      }

      totalLabel.textContent = formatPrice(total);
      const unit = selectedService.pricingMode === 'package' ? 'Forfait' :
        (selectedService.pricingMode === 'per_unit' ? formatPrice(selectedService.priceXAF) + ' par unité' :
          formatPrice(selectedService.priceXAF) + ' pour 1 000');
      detailLabel.textContent = unit + (currentFlow.key === 'reseller' ? ' · remise comprise' : '');
      cta.href = buildOrderUrl(currentFlow, selectedService, quantity);
      cta.setAttribute('aria-disabled', 'false');
    }

    flowSelect.addEventListener('change', refreshPlatforms);
    platformSelect.addEventListener('change', refreshServices);
    serviceSelect.addEventListener('change', selectService);
    quantitySlider.addEventListener('input', updateQuote);
    quantitySlider.addEventListener('change', updateQuote);

    if (!availableFlows.length) {
      flowSelect.disabled = true;
      platformSelect.disabled = true;
      serviceSelect.disabled = true;
      clearQuote('Aucun catalogue n’est disponible pour le moment. Réessayez plus tard.');
      noteLabel.textContent = 'Le service de tarification est temporairement indisponible.';
      return;
    }
    refreshPlatforms();
  }

  function showLoadError(root) {
    root.innerHTML = '<div class="sbh-sim-state"><strong>Simulateur momentanément indisponible</strong>Impossible de charger les tarifs actuels. Réessayez dans quelques instants.</div>';
  }

  const roots = Array.from(document.querySelectorAll('#priceSimulatorWidget, #priceSimulatorFull'));
  if (!roots.length) return;

  let requestSequence = 0;
  async function loadAndRender(user) {
    const sequence = ++requestSequence;
    roots.forEach(root => {
      root.innerHTML = '<div class="sbh-sim-state"><strong>Chargement du catalogue…</strong>Récupération des tarifs actuels.</div>';
    });

    try {
      const headers = { 'Accept': 'application/json' };
      if (user && typeof user.getIdToken === 'function') {
        try { headers.Authorization = 'Bearer ' + await user.getIdToken(); } catch (_) {}
      }
      const response = await fetch(API_URL, { method: 'GET', cache: 'no-store', headers });
      const catalog = await response.json().catch(() => ({}));
      if (!response.ok || catalog.success !== true || !catalog.paths) throw new Error(catalog.error || 'Catalog unavailable');
      if (sequence !== requestSequence) return;
      roots.forEach(root => mount(root, catalog));
    } catch (error) {
      if (sequence !== requestSequence) return;
      console.error('[Price simulator] Loading failed:', error);
      roots.forEach(showLoadError);
    }
  }

  const auth = firebaseAuth();
  if (auth && typeof auth.onAuthStateChanged === 'function') {
    auth.onAuthStateChanged(user => loadAndRender(user));
  } else {
    loadAndRender(null);
  }
})();