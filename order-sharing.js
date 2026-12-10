(() => {
  'use strict';
  const clean = (value, max = 4000) => String(value == null ? '' : value).trim().slice(0, max);
  function buildUrl(page, state = {}) {
    const target = new URL(page, window.location.href);
    target.search = '';
    target.hash = '';
    target.searchParams.set('sbh_share', '1');
    [['platform',120],['category',160],['search',200],['sort',40],['serviceId',120],['serviceName',240],['link',2000],['quantity',20],['comments',4000],['contactType',30],['contact',180]].forEach(([key,limit]) => {
      const value = clean(state[key],limit);
      if (value) target.searchParams.set(key,value);
    });
    return target.toString();
  }
  async function copyText(value) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(value);
    const field = document.createElement('textarea');
    field.value = value; field.readOnly = true;
    field.style.cssText = 'position:fixed;opacity:0;left:-9999px;top:0';
    document.body.appendChild(field); field.select();
    const ok = document.execCommand('copy'); field.remove();
    if (!ok) throw new Error('Copie indisponible sur cet appareil.');
  }
  function toast(message,error=false) {
    let node=document.getElementById('sbhOrderShareToast');
    if(!node){node=document.createElement('div');node.id='sbhOrderShareToast';document.body.appendChild(node);}
    node.textContent=message;
    node.style.cssText='position:fixed;left:50%;bottom:calc(100px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:10040;padding:11px 16px;border-radius:12px;background:'+(error?'#7f1d1d':'#142033')+';color:#fff;border:1px solid '+(error?'rgba(248,113,113,.5)':'rgba(212,175,55,.45)')+';box-shadow:0 12px 35px rgba(0,0,0,.35);font:600 13px/1.4 system-ui,sans-serif;max-width:calc(100vw - 32px);text-align:center';
    clearTimeout(node._timer);node._timer=setTimeout(()=>node.remove(),2600);
  }
  async function share(url,title) {
    try {
      if(navigator.share){await navigator.share({title,text:title,url});return;}
      await copyText(url);toast('Lien copié. Vous pouvez maintenant le partager.');
    } catch(error) {
      if(error && error.name==='AbortError')return;
      try{await copyText(url);toast('Lien copié. Vous pouvez maintenant le partager.');}
      catch(copyError){toast(copyError.message||'Partage impossible.',true);}
    }
  }
  function init() {
    const adapter=window.SBH_ORDER_SHARE_ADAPTER;
    if(!adapter||typeof adapter.getState!=='function'||document.getElementById('sbhOrderShareRoot'))return;
    const style=document.createElement('style');
    style.textContent=[
      '#sbhOrderShareRoot{position:fixed;right:18px;bottom:calc(102px + env(safe-area-inset-bottom));z-index:10030;font-family:inherit}',
      '#sbhOrderShareToggle{display:flex;align-items:center;justify-content:center;gap:9px;min-height:48px;padding:0 17px;border:1px solid rgba(212,175,55,.65);border-radius:28px;background:linear-gradient(135deg,#e8c75a,#b8860b);color:#101827;font-size:13px;font-weight:800;box-shadow:0 10px 30px rgba(0,0,0,.38);cursor:pointer}',
      '#sbhOrderShareMenu{display:none;position:absolute;right:0;bottom:58px;width:min(270px,calc(100vw - 36px));padding:9px;border:1px solid rgba(212,175,55,.28);border-radius:16px;background:#101827;box-shadow:0 16px 44px rgba(0,0,0,.48)}',
      '#sbhOrderShareMenu.open{display:grid;gap:7px}',
      '#sbhOrderShareMenu button{display:flex;align-items:center;gap:10px;width:100%;padding:12px 13px;border:1px solid rgba(255,255,255,.09);border-radius:11px;background:rgba(255,255,255,.045);color:#f8fafc;text-align:left;font:700 12px/1.3 system-ui,sans-serif;cursor:pointer}',
      '#sbhOrderShareMenu button:disabled{opacity:.4;cursor:not-allowed}',
      '#sbhOrderShareMenu button i{width:18px;text-align:center;color:#e8c75a}',
      '#sbhOrderShareHint{padding:4px 8px 2px;color:rgba(255,255,255,.55);font:500 10px/1.4 system-ui,sans-serif}',
      '@media(max-width:520px){#sbhOrderShareRoot{right:12px;bottom:calc(90px + env(safe-area-inset-bottom))}#sbhOrderShareToggle{min-height:46px;padding:0 14px}}'
    ].join('');
    document.head.appendChild(style);
    const root=document.createElement('div');root.id='sbhOrderShareRoot';
    const menu=document.createElement('div');menu.id='sbhOrderShareMenu';menu.setAttribute('role','menu');
    const selection=document.createElement('button');selection.type='button';selection.dataset.kind='selection';selection.innerHTML='<i class="fas fa-filter"></i><span>Partager ma sélection</span>';
    const service=document.createElement('button');service.type='button';service.dataset.kind='service';service.innerHTML='<i class="fas fa-cube"></i><span>Partager ce service</span>';
    const hint=document.createElement('div');hint.id='sbhOrderShareHint';hint.textContent='Le lien rouvre cette page avec la même sélection.';
    menu.append(selection,service,hint);
    const toggle=document.createElement('button');toggle.type='button';toggle.id='sbhOrderShareToggle';toggle.setAttribute('aria-expanded','false');toggle.setAttribute('aria-controls','sbhOrderShareMenu');toggle.innerHTML='<i class="fas fa-share-nodes"></i><span>Partager</span>';
    root.append(menu,toggle);document.body.appendChild(root);
    function refresh(){try{const state=adapter.getState()||{};service.disabled=!(state.serviceId||state.serviceName);}catch(_){service.disabled=true;}}
    toggle.addEventListener('click',()=>{const open=menu.classList.toggle('open');toggle.setAttribute('aria-expanded',open?'true':'false');refresh();});
    [selection,service].forEach(button=>button.addEventListener('click',async()=>{
      let state={};try{state=adapter.getState()||{};}catch(_){}
      const kind=button.dataset.kind;
      if(kind==='service'&&!(state.serviceId||state.serviceName)){toast('Sélectionnez d’abord un service.',true);return;}
      const payload=kind==='service'?state:{platform:state.platform,category:state.category,search:state.search,sort:state.sort};
      const url=buildUrl(adapter.page||window.location.pathname,payload);
      menu.classList.remove('open');toggle.setAttribute('aria-expanded','false');
      await share(url,kind==='service'?'Partager ce service':'Partager ma sélection');
    }));
    document.addEventListener('click',event=>{if(!root.contains(event.target)){menu.classList.remove('open');toggle.setAttribute('aria-expanded','false');}});
    document.addEventListener('keydown',event=>{if(event.key==='Escape'){menu.classList.remove('open');toggle.setAttribute('aria-expanded','false');}});
    refresh();document.addEventListener('change',refresh);document.addEventListener('click',()=>setTimeout(refresh,0));
  }
  window.SBHOrderShare={buildUrl,copyText,toast};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();
