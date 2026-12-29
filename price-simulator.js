(() => {
  'use strict';
  const API_URL = '/api/price-simulator/catalog';
  const FLOWS = [
    { key: 'standard', label: 'Commande standard', page: 'commander.html', icon: 'fa-cart-shopping' },
    { key: 'reseller', label: 'Commande revendeur', page: 'commande-revendeur.html', icon: 'fa-crown' },
    { key: 'automatic', label: 'Commande automatique', page: 'commande-automatique.html', icon: 'fa-robot' },
    { key: 'advanced', label: 'Commande avancée', page: 'commande-avancee.html', icon: 'fa-wand-magic-sparkles' }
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
    const variant = root.dataset.variant === 'compact' ? 'compact' : 'full';
    root.innerHTML = [
      '<div class="sbh-sim-shell sbh-sim-shell-' + variant + '">',
        '<div class="sbh-sim-card">',
          '<div class="sbh-sim-grid">',
            '<div class="sbh-sim-field">',
              '<label class="sbh-sim-label" for="sbh-sim-flow-' + root.id + '"><i class="fa-solid fa-layer-group"></i> Type de commande</label>',
              '<div class="sbh-sim-select-wrap"><select id="sbh-sim-flow-' + root.id + '" data-role="flow" aria-label="Type de commande"></select></div>',
              '<small class="sbh-sim-field-hint" data-role="flowHint">Choisissez le parcours qui vous convient.</small>',
            '</div>',
            '<div class="sbh-sim-field">',
              '<label class="sbh-sim-label" for="sbh-sim-platform-' + root.id + '"><i class="fa-solid fa-globe"></i> Plateforme</label>',
              '<div class="sbh-sim-select-wrap"><select id="sbh-sim-platform-' + root.id + '" data-role="platform" aria-label="Plateforme" disabled></select></div>',
              '<small class="sbh-sim-field-hint" data-role="platformHint">Sélectionnez le réseau à développer.</small>',
            '</div>',
            '<div class="sbh-sim-field sbh-sim-field-wide">',
              '<label class="sbh-sim-label" for="sbh-sim-service-' + root.id + '"><i class="fa-solid fa-sparkles"></i> Service à simuler</label>',
              '<div class="sbh-sim-select-wrap"><select id="sbh-sim-service-' + root.id + '" data-role="service" aria-label="Service" disabled></select></div>',
              '<small class="sbh-sim-field-hint" data-role="serviceHint">Le tarif du service sélectionné sera utilisé pour le calcul.</small>',
            '</div>',
          '</div>',
          '<div class="sbh-sim-quantity" data-role="quantityBox" hidden>',
            '<div class="sbh-sim-quantity-head">',
              '<span class="sbh-sim-quantity-title"><i class="fa-solid fa-sliders"></i> Quantité souhaitée</span>',
              '<output class="sbh-sim-quantity-output" data-role="quantityValue" aria-live="polite">1</output>',
            '</div>',
            '<div class="sbh-sim-slider-row">',
              '<button type="button" class="sbh-sim-stepper" data-role="minus" aria-label="Diminuer la quantité"><i class="fa-solid fa-minus"></i></button>',
              '<input class="sbh-sim-range" type="range" data-role="quantity" min="1" max="1" step="1" value="1" aria-label="Quantité souhaitée">',
              '<button type="button" class="sbh-sim-stepper" data-role="plus" aria-label="Augmenter la quantité"><i class="fa-solid fa-plus"></i></button>',
            '</div>',
            '<div class="sbh-sim-range-scale"><span data-role="minimum">1</span><span data-role="maximum">1</span></div>',
          '</div>',
          '<div class="sbh-sim-result">',
            '<div class="sbh-sim-result-left">',
              '<div class="sbh-sim-result-label"><i class="fa-solid fa-calculator"></i> ESTIMATION DU PRIX TOTAL</div>',
              '<div class="sbh-sim-result-price" data-role="total" aria-live="polite">—</div>',
              '<div class="sbh-sim-result-detail" data-role="detail">Choisissez un service pour afficher son prix.</div>',
            '</div>',
            '<a class="sbh-sim-cta" data-role="cta" href="#" aria-disabled="true">Continuer vers la commande <i class="fa-solid fa-arrow-right"></i></a>',
          '</div>',
          '<p class="sbh-sim-note" data-role="note"><i class="fa-solid fa-circle-info"></i><span>Cette simulation ne déclenche aucune commande et ne débite aucun solde.</span></p>',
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
    const minusButton = root.querySelector('[data-role="minus"]');
    const plusButton = root.querySelector('[data-role="plus"]');

    const availableFlows = FLOWS.filter(flow => Array.isArray(catalog.paths && catalog.paths[flow.key]) && catalog.paths[flow.key].length);
    setOptions(flowSelect, FLOWS.map(flow => {
      const available = availableFlows.some(item => item.key === flow.key);
      return { value: flow.key, label: flow.label + (available ? '' : ' — indisponible') };
    }), 'Sélectionner un parcours');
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
      minusButton.disabled = true;
      plusButton.disabled = true;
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
      setOptions(platformSelect, platforms.map(([name,count]) => ({
        value: name,
        label: name + ' · ' + formatNumber(count) + ' service' + (count > 1 ? 's' : '')
      })), platforms.length ? 'Sélectionner une plateforme' : 'Aucune offre disponible');
      serviceSelect.disabled = true;
      setOptions(serviceSelect, [], 'Sélectionnez d’abord une plateforme');
      clearQuote(platforms.length ? 'Choisissez un service pour afficher le montant.' : 'Ce parcours est momentanément indisponible.');

      const flowHint = root.querySelector('[data-role="flowHint"]');
      if (currentFlow && currentFlow.key === 'reseller') {
        flowHint.textContent = catalog.personalizedDiscount
          ? 'Votre remise revendeur personnelle est prise en compte.'
          : 'La remise revendeur indicative sera confirmée après connexion.';
        noteLabel.querySelector('span').textContent = 'La remise revendeur est estimée à partir des conditions de votre parcours ; le tarif final sera confirmé à la commande.';
      } else {
        flowHint.textContent = 'Choisissez le parcours correspondant à votre commande.';
        noteLabel.querySelector('span').textContent = 'Le montant est estimé à partir du catalogue disponible. Aucune commande n’est passée pendant cette simulation.';
      }

      if (platforms.length) {
        platformSelect.value = platforms[0][0];
        refreshServices();
      }
    }

    function refreshServices() {
      const platform = platformSelect.value;
      const filtered = services.filter(service => (service.platform || 'Autre') === platform);
      const sorted = filtered.slice().sort((a,b) => String(a.name).localeCompare(String(b.name), 'fr'));
      serviceSelect.disabled = !sorted.length;
      setOptions(serviceSelect, sorted.map(service => {
        const pricing = service.pricingMode === 'package' ? 'Forfait' :
          (service.pricingMode === 'per_unit' ? formatPrice(service.priceXAF) + ' / unité' : formatPrice(service.priceXAF) + ' / 1 000');
        return { value: service.id, label: service.name + '  ·  ' + pricing };
      }), sorted.length ? 'Sélectionner un service' : 'Aucun service sur cette plateforme');

      root.querySelector('[data-role="serviceHint"]').textContent = sorted.length
        ? formatNumber(sorted.length) + ' service' + (sorted.length > 1 ? 's disponibles' : ' disponible') + ' sur cette plateforme.'
        : 'Aucun service disponible sur cette plateforme pour ce parcours.';
      clearQuote(sorted.length ? 'Sélectionnez le service à estimer.' : 'Essayez une autre plateforme.');
      if (sorted.length) {
        serviceSelect.value = String(sorted[0].id);
        selectService();
      }
    }

    function updateStepperState() {
      const value = Number(quantitySlider.value) || 1;
      const min = Number(quantitySlider.min) || 1;
      const max = Number(quantitySlider.max) || min;
      minusButton.disabled = quantitySlider.disabled || value <= min;
      plusButton.disabled = quantitySlider.disabled || value >= max;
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
      totalLabel.classList.remove('is-updated');
      void totalLabel.offsetWidth;
      totalLabel.classList.add('is-updated');

      const unit = selectedService.pricingMode === 'package' ? 'Prix du forfait' :
        (selectedService.pricingMode === 'per_unit' ? formatPrice(selectedService.priceXAF) + ' par unité' :
          formatPrice(selectedService.priceXAF) + ' pour 1 000');
      detailLabel.textContent = unit + (currentFlow.key === 'reseller' ? ' · remise estimée comprise' : '');
      cta.href = buildOrderUrl(currentFlow, selectedService, quantity);
      cta.setAttribute('aria-disabled', 'false');
      updateStepperState();
    }

    flowSelect.addEventListener('change', refreshPlatforms);
    platformSelect.addEventListener('change', refreshServices);
    serviceSelect.addEventListener('change', selectService);
    quantitySlider.addEventListener('input', updateQuote);
    quantitySlider.addEventListener('change', updateQuote);
    minusButton.addEventListener('click', () => {
      quantitySlider.value = String(Math.max(Number(quantitySlider.min), Number(quantitySlider.value) - 1));
      updateQuote();
    });
    plusButton.addEventListener('click', () => {
      quantitySlider.value = String(Math.min(Number(quantitySlider.max), Number(quantitySlider.value) + 1));
      updateQuote();
    });

    if (!availableFlows.length) {
      flowSelect.disabled = true;
      platformSelect.disabled = true;
      serviceSelect.disabled = true;
      clearQuote('Aucun catalogue n’est disponible pour le moment. Réessayez plus tard.');
      noteLabel.querySelector('span').textContent = 'Le service de tarification est temporairement indisponible.';
      return;
    }
    refreshPlatforms();
  }

  function showLoadError(root) {
    root.innerHTML = '<div class="sbh-sim-state"><strong>Simulateur momentanément indisponible</strong><small>Impossible de charger les tarifs actuels. Réessayez dans quelques instants.</small></div>';
  }

  const roots = Array.from(document.querySelectorAll('#priceSimulatorWidget, #priceSimulatorFull'));
  if (!roots.length) return;

  let requestSequence = 0;
  async function loadAndRender(user) {
    const sequence = ++requestSequence;
    roots.forEach(root => {
      root.innerHTML = '<div class="sbh-sim-loading"><span class="sbh-sim-loader"></span><strong>Préparation du simulateur</strong><small>Chargement des services et des tarifs disponibles…</small></div>';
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