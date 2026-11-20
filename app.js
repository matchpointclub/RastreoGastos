(function(){
  const firebaseConfig = {
    apiKey: "AIzaSyDJ7mWMdkzsBgoEojTQFKbHmn5xQ71B61k",
    authDomain: "rastreo-de-gastos.firebaseapp.com",
    projectId: "rastreo-de-gastos",
    storageBucket: "rastreo-de-gastos.firebasestorage.app",
    messagingSenderId: "247710120971",
    appId: "1:247710120971:web:d429f7e8c8515029339b0e"
  };
  firebase.initializeApp(firebaseConfig);
  const db = firebase.firestore();
  const movimientosRef = db.collection('movimientos');
  const productosRef = db.collection('productos');
  const alertasRef = db.collection('alertas');
  const settingsRef = db.collection('settings').doc('thresholds');
  const accionesRef = db.collection('acciones');

  const OFICIAL_URL = 'https://api.argentinadatos.com/v1/cotizaciones/dolares/oficial';
  const BLUE_URL = 'https://api.argentinadatos.com/v1/cotizaciones/dolares/blue';
  const LIVE_OFICIAL_URL = 'https://dolarapi.com/v1/dolares/oficial';
  const LIVE_BLUE_URL = 'https://dolarapi.com/v1/dolares/blue';
  const RIESGO_PAIS_URL = 'https://api.argentinadatos.com/v1/finanzas/indices/riesgo-pais/ultimo';
  const POLL_MS = 15 * 60 * 1000;
  const LOG_KEY = 'dolar-tracker:cotiz-log';
  const LOG_MAX_AGE_MS = 26 * 60 * 60 * 1000; // guardamos un poco más de 24hs de margen

  let oficialData = [];
  let blueData = [];
  let liveOficial = null;
  let liveBlue = null;
  let currentRange = 'ultimas24h';
  let chart = null;
  let thresholds = { ofMin:'', ofMax:'', blMin:'', blMax:'', gapPct:'', stockDiasAlerta:'' };

  const fmt = (n) => n == null ? '—' : n.toLocaleString('es-AR', { style:'currency', currency:'ARS', minimumFractionDigits:0, maximumFractionDigits:0 });
  const fmtUsd = (n) => 'US$ ' + n.toLocaleString('en-US', { minimumFractionDigits:2, maximumFractionDigits:2 });

  function todayKey(){
    const d = new Date();
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  }

  function isUltimoMes(fechaStr){
    if(!fechaStr) return false;
    const fecha = new Date(fechaStr + 'T00:00:00');
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 30);
    return fecha >= cutoff;
  }

  function readLog(){
    try{
      const raw = localStorage.getItem(LOG_KEY);
      return raw ? JSON.parse(raw) : [];
    }catch(e){ return []; }
  }

  function recordSnapshot(ofVenta, blVenta){
    let log = readLog();
    const now = Date.now();
    log.push({ ts: now, oficial: ofVenta, blue: blVenta });
    const cutoff = now - LOG_MAX_AGE_MS;
    log = log.filter(entry => entry.ts >= cutoff);
    try{ localStorage.setItem(LOG_KEY, JSON.stringify(log)); }catch(e){ /* storage llena, ignorar */ }
  }

  function getUltimas24hSeries(){
    const now = Date.now();
    const cutoff = now - 24 * 60 * 60 * 1000;
    const recent = readLog()
      .filter(entry => entry.ts >= cutoff)
      .sort((a,b) => a.ts - b.ts);
    return {
      labels: recent.map(entry => new Date(entry.ts).toLocaleTimeString('es-AR', { hour:'2-digit', minute:'2-digit' })),
      oficial: recent.map(entry => entry.oficial),
      blue: recent.map(entry => entry.blue),
    };
  }

  function blueAvgRate(){
    if(!liveBlue) return null;
    return (liveBlue.compra + liveBlue.venta) / 2;
  }

  function updateCalcRateLabel(){
    const rate = blueAvgRate();
    const label = document.getElementById('calcRate');
    if(!rate){ label.textContent = 'Cargando cotización…'; return; }
    label.textContent = 'Promedio blue usado: '+fmt(rate)+' por USD (compra '+fmt(liveBlue.compra)+' / venta '+fmt(liveBlue.venta)+')';
  }

  function initCalculator(){
    const arsInput = document.getElementById('calcArs');
    const usdInput = document.getElementById('calcUsd');
    const swapBtn = document.getElementById('calcSwap');

    arsInput.addEventListener('input', ()=>{
      const rate = blueAvgRate();
      if(!rate || arsInput.value === ''){ usdInput.value = ''; return; }
      usdInput.value = (parseFloat(arsInput.value) / rate).toFixed(2);
    });

    usdInput.addEventListener('input', ()=>{
      const rate = blueAvgRate();
      if(!rate || usdInput.value === ''){ arsInput.value = ''; return; }
      arsInput.value = (parseFloat(usdInput.value) * rate).toFixed(2);
    });

    swapBtn.addEventListener('click', ()=>{
      const tmp = arsInput.value;
      arsInput.value = usdInput.value;
      usdInput.value = tmp;
      const rate = blueAvgRate();
      if(rate && arsInput.value !== ''){
        usdInput.value = (parseFloat(arsInput.value) / rate).toFixed(2);
      }
    });
  }

  function refreshCalculator(){
    updateCalcRateLabel();
    const arsInput = document.getElementById('calcArs');
    const usdInput = document.getElementById('calcUsd');
    const rate = blueAvgRate();
    if(!rate) return;
    if(arsInput.value !== '' && document.activeElement !== usdInput){
      usdInput.value = (parseFloat(arsInput.value) / rate).toFixed(2);
    }else if(usdInput.value !== '' && document.activeElement !== arsInput){
      arsInput.value = (parseFloat(usdInput.value) * rate).toFixed(2);
    }
  }

  function applyThresholdsToInputs(){
    document.getElementById('ofMin').value = thresholds.ofMin || '';
    document.getElementById('ofMax').value = thresholds.ofMax || '';
    document.getElementById('blMin').value = thresholds.blMin || '';
    document.getElementById('blMax').value = thresholds.blMax || '';
    document.getElementById('gapPct').value = thresholds.gapPct || '';
    const stockDiasEl = document.getElementById('stockDiasAlerta');
    if(stockDiasEl) stockDiasEl.value = thresholds.stockDiasAlerta || '';
  }

  function initThresholdsSync(){
    settingsRef.onSnapshot((doc)=>{
      if(doc.exists){
        thresholds = Object.assign(thresholds, doc.data());
        applyThresholdsToInputs();
        renderStock();
        checkStockEstancado();
      }
    }, (err)=> console.error('Error sincronizando umbrales', err));
  }

  function saveThresholds(){
    thresholds = {
      ofMin: document.getElementById('ofMin').value,
      ofMax: document.getElementById('ofMax').value,
      blMin: document.getElementById('blMin').value,
      blMax: document.getElementById('blMax').value,
      gapPct: document.getElementById('gapPct').value,
      stockDiasAlerta: document.getElementById('stockDiasAlerta') ? document.getElementById('stockDiasAlerta').value : (thresholds.stockDiasAlerta || ''),
    };
    settingsRef.set(thresholds)
      .then(()=>{
        ['saveThresholds','saveStockDias'].forEach(btnId=>{
          const btn = document.getElementById(btnId);
          if(!btn) return;
          const original = btn.textContent;
          btn.textContent = 'Guardado';
          setTimeout(()=>{ btn.textContent = original; }, 1500);
        });
      })
      .catch((e)=> console.error('No se pudieron guardar los umbrales', e));
  }

  let allAlertas = [];
  let swRegistration = null;

  async function initServiceWorker(){
    if(!('serviceWorker' in navigator)) return;
    try{
      swRegistration = await navigator.serviceWorker.register('sw.js');
    }catch(e){
      console.error('No se pudo registrar el service worker', e);
    }
  }

  function logAlert(msg, dedupeKey){
    const payload = {
      mensaje: msg,
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    };
    if(dedupeKey){
      payload.dedupeKey = dedupeKey;
      // set() con el dedupeKey como ID: si dos pestañas chequean casi al mismo
      // tiempo, ambas escriben al mismo documento en vez de crear uno cada una.
      alertasRef.doc(dedupeKey).set(payload).catch((e)=> console.error('No se pudo guardar la alerta', e));
    }else{
      alertasRef.add(payload).catch((e)=> console.error('No se pudo guardar la alerta', e));
    }
  }

  function renderAlertas(){
    const lists = document.querySelectorAll('.alert-log-list');
    const html = allAlertas.length === 0
      ? '<p class="log-empty">Todavía no se disparó ninguna alerta.</p>'
      : allAlertas.map(a => {
          const time = (a.createdAt && typeof a.createdAt.toDate === 'function')
            ? a.createdAt.toDate().toLocaleString('es-AR', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' })
            : 'Guardando…';
          return '<div class="log-item" data-id="'+a.id+'">'
            + '<span>'+a.mensaje+'</span>'
            + '<span class="log-time">'+time+'</span>'
            + '<button type="button" class="gasto-delete" data-id="'+a.id+'" aria-label="Eliminar alerta">✕</button>'
            + '</div>';
        }).join('');
    lists.forEach(list => { list.innerHTML = html; });
  }

  function initAlertasSync(){
    alertasRef.onSnapshot((snapshot)=>{
      const items = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      allAlertas = items.sort((a,b) => sortKeyMillis(b) - sortKeyMillis(a));
      renderAlertas();
      // Recién con el historial cargado se revisan las alertas de la cartera,
      // para no repetir avisos que ya se dispararon hoy.
      alertasListas = true;
      checkAccionesAlertas();
    }, (err)=> console.error('Error sincronizando alertas', err));
  }

  function initAlertasDelete(){
    document.querySelectorAll('.alert-log-list').forEach(list => {
      list.addEventListener('click', (ev)=>{
        const btn = ev.target.closest('.gasto-delete');
        if(!btn) return;
        alertasRef.doc(btn.dataset.id).delete()
          .catch((e)=> console.error('No se pudo eliminar la alerta', e));
      });
    });
  }

  async function vaciarAlertas(){
    if(allAlertas.length === 0) return;
    const confirmado = window.confirm('¿Vaciar todo el historial de alertas? Esta acción no se puede deshacer.');
    if(!confirmado) return;
    try{
      const batch = db.batch();
      allAlertas.forEach(a => batch.delete(alertasRef.doc(a.id)));
      await batch.commit();
    }catch(e){
      console.error('No se pudo vaciar el historial de alertas', e);
    }
  }

  function initAlertasClear(){
    ['clearAlertas','clearAlertasNeg'].forEach(id => {
      const btn = document.getElementById(id);
      if(btn) btn.addEventListener('click', vaciarAlertas);
    });
  }

  function notify(title, body, dedupeKey){
    if('Notification' in window && Notification.permission === 'granted'){
      if(swRegistration && swRegistration.showNotification){
        // Método compatible con Android: requiere un service worker registrado.
        swRegistration.showNotification(title, { body }).catch(()=>{
          try{ new Notification(title, { body }); }catch(e){ /* solo queda el historial */ }
        });
      }else{
        // Sin service worker (o navegadores que no lo requieren): método clásico.
        try{ new Notification(title, { body }); }catch(e){ /* solo queda el historial */ }
      }
    }
    logAlert(body, dedupeKey);
  }

  function checkThresholds(ofVenta, blVenta){
    if(thresholds.ofMin && ofVenta < parseFloat(thresholds.ofMin)){
      notify('Dólar oficial bajo', 'El oficial bajó a '+fmt(ofVenta));
    }
    if(thresholds.ofMax && ofVenta > parseFloat(thresholds.ofMax)){
      notify('Dólar oficial alto', 'El oficial subió a '+fmt(ofVenta));
    }
    if(thresholds.blMin && blVenta < parseFloat(thresholds.blMin)){
      notify('Dólar blue bajo', 'El blue bajó a '+fmt(blVenta));
    }
    if(thresholds.blMax && blVenta > parseFloat(thresholds.blMax)){
      notify('Dólar blue alto', 'El blue subió a '+fmt(blVenta));
    }
    if(thresholds.gapPct && ofVenta && blVenta){
      const gap = ((ofVenta - blVenta) / blVenta) * 100;
      const limit = parseFloat(thresholds.gapPct);
      if(Math.abs(gap) >= limit){
        const direccion = gap > 0 ? 'más alto que' : 'más bajo que';
        notify('Brecha oficial/blue', 'El oficial quedó '+Math.abs(gap).toFixed(1)+'% '+direccion+' el blue');
      }
    }
  }

  function diasEnStockDe(producto){
    if(!producto || !producto.fechaCompra) return null;
    const hoy = new Date(); hoy.setHours(0,0,0,0);
    const fCompra = new Date(producto.fechaCompra + 'T00:00:00');
    return Math.floor((hoy - fCompra) / (24*60*60*1000));
  }

  // Avisa como máximo una vez por día por artículo. El "ya avisé hoy" se guarda
  // en Firebase (no en localStorage) usando el dedupeKey como ID del documento,
  // para que no se duplique entre pestañas o dispositivos distintos.
  function checkStockEstancado(){
    const limite = parseInt(thresholds.stockDiasAlerta, 10);
    if(!limite || limite <= 0) return;
    const hoyKey = todayKey();
    allProductos
      .filter(p => p.estado !== 'vendido')
      .forEach(p => {
        const dias = diasEnStockDe(p);
        if(dias == null || dias < limite) return;
        const dedupeKey = 'stock_' + p.id + '_' + hoyKey;
        const yaAvisado = allAlertas.some(a => a.dedupeKey === dedupeKey);
        if(!yaAvisado){
          notify('Stock estancado', '"'+p.nombre+'" lleva '+dias+' día'+(dias===1?'':'s')+' en stock sin vender.', dedupeKey);
        }
      });
  }

  function renderBoards(){
    const boards = document.getElementById('boards');
    const yesterdayClose = (arr) => arr.length > 1 ? arr[arr.length-2] : (arr.length ? arr[arr.length-1] : null);

    const ofPrev = yesterdayClose(oficialData);
    const blPrev = yesterdayClose(blueData);

    function boardHtml(cls, label, live, prevEntry){
      if(!live) return '<div class="board '+cls+'"><div class="board-label">'+label+'</div><div class="loading">Sin datos</div></div>';
      const change = prevEntry ? live.venta - prevEntry.venta : 0;
      const changeCls = change >= 0 ? 'up' : 'down';
      const changeSign = change >= 0 ? '+' : '';
      const hora = live.fechaActualizacion ? new Date(live.fechaActualizacion).toLocaleTimeString('es-AR', { hour:'2-digit', minute:'2-digit' }) : '';
      return '<div class="board '+cls+'">'
        + '<div class="board-label">'+label+'</div>'
        + '<div class="price-row">'
        +   '<span class="price">'+fmt(live.venta)+'</span>'
        +   (prevEntry ? '<span class="change '+changeCls+'">'+changeSign+fmt(change)+'</span>' : '')
        + '</div>'
        + '<div class="sub-line"><span>Compra '+fmt(live.compra)+'</span><span>'+hora+'</span></div>'
        + '</div>';
    }

    boards.innerHTML = boardHtml('oficial','Oficial', liveOficial, ofPrev) + boardHtml('blue','Blue', liveBlue, blPrev);
  }

  function buildSeries(range){
    const map = {};
    oficialData.forEach(d => { map[d.fecha] = map[d.fecha] || {}; map[d.fecha].oficial = d.venta; });
    blueData.forEach(d => { map[d.fecha] = map[d.fecha] || {}; map[d.fecha].blue = d.venta; });
    const dates = Object.keys(map).sort();
    const recent = dates.slice(-range);
    return {
      labels: recent.map(d => d.slice(5)),
      oficial: recent.map(d => map[d].oficial ?? null),
      blue: recent.map(d => map[d].blue ?? null),
    };
  }

  function renderChart(){
    const isIntraday = currentRange === 'ultimas24h';
    const series = isIntraday ? getUltimas24hSeries() : buildSeries(currentRange);

    const noteEl = document.getElementById('chartNote');
    if(isIntraday){
      const n = series.labels.length;
      if(n === 0){
        noteEl.textContent = 'Todavía no hay puntos registrados. Se va a ir completando a medida que uses la app (o cada 15 minutos si la dejás abierta).';
      }else if(n < 6){
        noteEl.textContent = 'Llevás ' + n + ' punto' + (n === 1 ? '' : 's') + ' registrado' + (n === 1 ? '' : 's') + ' en esta ventana de 24hs. Se va completando con el uso, no es un dato histórico ya cargado.';
      }else{
        noteEl.textContent = '';
      }
    }else{
      noteEl.textContent = '';
    }
    const ctx = document.getElementById('chart');
    if(chart) chart.destroy();
    chart = new Chart(ctx, {
      type:'line',
      data:{
        labels: series.labels,
        datasets:[
          {
            label:'Oficial',
            data: series.oficial,
            borderColor:'#d9a441',
            backgroundColor:'rgba(217,164,65,0.08)',
            borderWidth:2,
            pointRadius: isIntraday ? 5 : 2,
            pointHoverRadius: isIntraday ? 7 : 4,
            pointBackgroundColor:'#d9a441',
            tension: isIntraday ? 0 : 0.25,
            fill:true,
          },
          {
            label:'Blue',
            data: series.blue,
            borderColor:'#3fb897',
            backgroundColor:'rgba(63,184,151,0.08)',
            borderWidth:2,
            pointRadius: isIntraday ? 5 : 2,
            pointHoverRadius: isIntraday ? 7 : 4,
            pointBackgroundColor:'#3fb897',
            tension: isIntraday ? 0 : 0.25,
            fill:true,
          },
        ],
      },
      options:{
        responsive:true,
        maintainAspectRatio:false,
        interaction:{ mode:'index', intersect:false },
        plugins:{
          legend:{ display:false },
          tooltip:{
            mode:'index', intersect:false,
            callbacks:{
              label:(ctx)=>{
                const v = ctx.parsed.y;
                return ctx.dataset.label + ': ' + (v == null ? '—' : fmt(v));
              },
            },
          },
        },
        scales:{
          x:{ ticks:{ color:'#9a9689', maxRotation:0 }, grid:{ display:false } },
          y:{ ticks:{ color:'#9a9689' }, grid:{ color:'#2a2f3a' } },
        },
      },
    });
  }

  async function fetchRiesgoPais(){
    try{
      const res = await fetch(RIESGO_PAIS_URL);
      if(!res.ok) throw new Error('Respuesta no válida de riesgo país');
      const data = await res.json();
      document.getElementById('riesgoPais').innerHTML =
        'Riesgo país: <span class="rp-value">'+Math.round(data.valor)+' pb</span> · '+data.fecha;
    }catch(e){
      document.getElementById('riesgoPais').textContent = '';
      console.error(e);
    }
  }

  async function fetchHistorical(){
    const [ofRes, blRes] = await Promise.all([fetch(OFICIAL_URL), fetch(BLUE_URL)]);
    if(!ofRes.ok || !blRes.ok) throw new Error('Respuesta no válida de la API histórica');
    oficialData = await ofRes.json();
    blueData = await blRes.json();
    oficialData.sort((a,b)=>a.fecha.localeCompare(b.fecha));
    blueData.sort((a,b)=>a.fecha.localeCompare(b.fecha));
  }

  async function fetchLive(){
    const [ofRes, blRes] = await Promise.all([fetch(LIVE_OFICIAL_URL), fetch(LIVE_BLUE_URL)]);
    if(!ofRes.ok || !blRes.ok) throw new Error('Respuesta no válida de la API en vivo');
    liveOficial = await ofRes.json();
    liveBlue = await blRes.json();
    recordSnapshot(liveOficial.venta, liveBlue.venta);
  }

  async function fetchAll(){
    try{
      await Promise.all([fetchHistorical(), fetchLive(), fetchRiesgoPais()]);
      renderBoards();
      renderChart();
      refreshCalculator();
      ahorrosController.render();
      gastosController.render();
      negocioController.render();
      renderNegocioChart();
      renderAcciones();
      renderPatrimonio();
      if(liveOficial && liveBlue) checkThresholds(liveOficial.venta, liveBlue.venta);
      checkStockEstancado();
    }catch(e){
      document.getElementById('boards').innerHTML = '<div class="err">No se pudo obtener la cotización ahora. Reintentá en un momento.</div>';
      console.error(e);
    }
  }

  document.getElementById('rangeToggle').addEventListener('click', (ev)=>{
    const btn = ev.target.closest('button[data-range]');
    if(!btn) return;
    document.querySelectorAll('#rangeToggle button').forEach(b=>b.classList.remove('active'));
    btn.classList.add('active');
    currentRange = btn.dataset.range === 'ultimas24h' ? 'ultimas24h' : parseInt(btn.dataset.range, 10);
    renderChart();
  });

  document.getElementById('saveThresholds').addEventListener('click', saveThresholds);
  document.getElementById('saveStockDias').addEventListener('click', saveThresholds);

  function updateNotifStatusText(){
    const statusEl = document.getElementById('notifStatus');
    const btn = document.getElementById('enableNotif');
    if(!statusEl) return;
    if(!('Notification' in window)){
      statusEl.textContent = 'Notificaciones: no disponibles en este navegador';
      if(btn) btn.setAttribute('hidden','');
    }else if(Notification.permission === 'granted'){
      statusEl.textContent = 'Notificaciones: activas. Para desactivarlas, hacelo desde la configuración de notificaciones del sitio en tu navegador (no se puede desde acá).';
      if(btn) btn.setAttribute('hidden','');
    }else if(Notification.permission === 'denied'){
      statusEl.textContent = 'Notificaciones: bloqueadas por el navegador. Para activarlas, habilitalas a mano en la configuración del sitio (tocar el botón no alcanza).';
      if(btn) btn.setAttribute('hidden','');
    }else{
      statusEl.textContent = 'Notificaciones: sin activar';
      if(btn) btn.removeAttribute('hidden');
    }
  }

  document.getElementById('enableNotif').addEventListener('click', async ()=>{
    if(!('Notification' in window)){
      updateNotifStatusText();
      return;
    }
    try{
      await Notification.requestPermission();
    }catch(e){ /* el estado real se refleja igual abajo */ }
    updateNotifStatusText();
  });

  // ---------- Paginación genérica (15 filas por página, estilo Google) ----------

  const PAGE_SIZE = 15;
  const paginaActual = {}; // { listId: número de página actual }
  const listRenderers = {}; // { listId: función que vuelve a renderizar esa lista }

  // Dibuja hasta `items.length` filas (vía itemHtmlFn) recortadas a la página
  // actual de `listId`, y arma los controles de paginación debajo (si el
  // contenedor con id `listId+'Pagination'` existe en el HTML).
  function renderPaginado(listId, items, itemHtmlFn, emptyHtml){
    const listEl = document.getElementById(listId);
    if(!listEl) return;
    const pagEl = document.getElementById(listId + 'Pagination');

    if(items.length === 0){
      listEl.innerHTML = emptyHtml;
      if(pagEl) pagEl.innerHTML = '';
      paginaActual[listId] = 1;
      return;
    }

    const totalPaginas = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    let pagina = paginaActual[listId] || 1;
    if(pagina > totalPaginas) pagina = totalPaginas;
    if(pagina < 1) pagina = 1;
    paginaActual[listId] = pagina;

    const inicio = (pagina - 1) * PAGE_SIZE;
    listEl.innerHTML = items.slice(inicio, inicio + PAGE_SIZE).map(itemHtmlFn).join('');

    if(pagEl) pagEl.innerHTML = construirPaginacionHtml(pagina, totalPaginas);
  }

  function construirPaginacionHtml(pagina, totalPaginas){
    if(totalPaginas <= 1) return '';
    const VENTANA = 2; // páginas visibles a cada lado de la actual
    let inicio = Math.max(1, pagina - VENTANA);
    let fin = Math.min(totalPaginas, pagina + VENTANA);
    if(fin - inicio < VENTANA * 2){
      if(inicio === 1) fin = Math.min(totalPaginas, inicio + VENTANA * 2);
      else if(fin === totalPaginas) inicio = Math.max(1, fin - VENTANA * 2);
    }
    let html = '<button type="button" class="page-btn page-prev" data-page="'+(pagina-1)+'"'+(pagina<=1?' disabled':'')+'>‹ Anterior</button>';
    if(inicio > 1){
      html += '<button type="button" class="page-btn" data-page="1">1</button>';
      if(inicio > 2) html += '<span class="page-dots">…</span>';
    }
    for(let p = inicio; p <= fin; p++){
      html += '<button type="button" class="page-btn'+(p===pagina?' active':'')+'" data-page="'+p+'">'+p+'</button>';
    }
    if(fin < totalPaginas){
      if(fin < totalPaginas - 1) html += '<span class="page-dots">…</span>';
      html += '<button type="button" class="page-btn" data-page="'+totalPaginas+'">'+totalPaginas+'</button>';
    }
    html += '<button type="button" class="page-btn page-next" data-page="'+(pagina+1)+'"'+(pagina>=totalPaginas?' disabled':'')+'>Siguiente ›</button>';
    return html;
  }

  document.addEventListener('click', (ev)=>{
    const btn = ev.target.closest('.page-btn');
    if(!btn || btn.hasAttribute('disabled')) return;
    const pagEl = btn.closest('.pagination');
    if(!pagEl) return;
    const listId = pagEl.dataset.for;
    const pagina = parseInt(btn.dataset.page, 10);
    if(!listId || !pagina || isNaN(pagina)) return;
    paginaActual[listId] = pagina;
    const renderFn = listRenderers[listId];
    if(renderFn) renderFn();
    pagEl.scrollIntoView({ block:'nearest' });
  });

  // ---------- Movimientos: Ahorros y Gastos (dos billeteras independientes) ----------

  let allMovimientos = [];

  // Los movimientos viejos no tienen campo "seccion": se tratan como "ahorro"
  // para no perder nada de lo que ya venías cargando.
  function getSeccion(m){
    if(m.seccion === 'gasto') return 'gasto';
    if(m.seccion === 'negocio') return 'negocio';
    return 'ahorro';
  }

  // Momento exacto de carga, para desempatar movimientos del mismo día.
  // - Sin campo createdAt (movimientos viejos): se tratan como lo más antiguo.
  // - createdAt en null (escritura recién enviada, todavía no confirmada por el
  //   servidor): se trata como "ahora", para que aparezca arriba al instante.
  function sortKeyMillis(m){
    if(m.createdAt === undefined) return 0;
    if(m.createdAt === null) return Date.now();
    if(typeof m.createdAt.toMillis === 'function') return m.createdAt.toMillis();
    return 0;
  }

  function ordenarMovimientos(movs){
    return movs.slice().sort((a,b) => {
      const fa = a.fecha || '';
      const fb = b.fecha || '';
      if(fa !== fb) return fb.localeCompare(fa); // fecha más reciente primero
      return sortKeyMillis(b) - sortKeyMillis(a); // dentro del mismo día, lo cargado último primero
    });
  }

  // ---------- Gastos por mes: ingresos / egresos del mes + CAJA TOTAL acumulada ----------

  const MESES_ES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  let gastosMesSeleccionado = todayKey().slice(0,7);

  function mesKeyDe(fecha){ return (fecha || '').slice(0,7); }

  function etiquetaMes(mesKey){
    const partes = mesKey.split('-');
    return MESES_ES[parseInt(partes[1], 10) - 1] + ' ' + partes[0];
  }

  function desplazarMes(mesKey, delta){
    const partes = mesKey.split('-').map(Number);
    const d = new Date(partes[0], partes[1] - 1 + delta, 1);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2,'0');
  }

  function renderGastosMes(){
    if(!document.getElementById('mesLabel')) return;
    const movs = allMovimientos.filter(m => getSeccion(m) === 'gasto');
    const hoyMes = todayKey().slice(0,7);

    // El selector va desde el primer mes con movimientos hasta el mes actual
    // (o hasta el último mes con movimientos cargados, si es posterior).
    const mesesConDatos = movs.map(m => mesKeyDe(m.fecha)).filter(Boolean).sort();
    let minMes = hoyMes, maxMes = hoyMes;
    if(mesesConDatos.length){
      if(mesesConDatos[0] < minMes) minMes = mesesConDatos[0];
      if(mesesConDatos[mesesConDatos.length - 1] > maxMes) maxMes = mesesConDatos[mesesConDatos.length - 1];
    }
    if(gastosMesSeleccionado < minMes) gastosMesSeleccionado = minMes;
    if(gastosMesSeleccionado > maxMes) gastosMesSeleccionado = maxMes;
    const mes = gastosMesSeleccionado;

    // Por moneda: lo que viene de meses anteriores (arrastre), los ingresos y
    // egresos del mes elegido, y la caja total = arrastre + ingresos − egresos.
    const calcular = (moneda) => {
      let arrastre = 0, ingresos = 0, egresos = 0;
      movs.forEach(m => {
        if(m.moneda !== moneda) return;
        const k = mesKeyDe(m.fecha);
        const signo = m.tipo === 'ingreso' ? 1 : -1;
        if(k < mes) arrastre += signo * m.monto;
        else if(k === mes){
          if(signo > 0) ingresos += m.monto;
          else egresos += m.monto;
        }
      });
      return { arrastre, ingresos, egresos, caja: arrastre + ingresos - egresos };
    };
    const ars = calcular('ARS');
    const usd = calcular('USD');

    document.getElementById('mesLabel').textContent = etiquetaMes(mes);
    document.getElementById('mesPrev').disabled = mes <= minMes;
    document.getElementById('mesNext').disabled = mes >= maxMes;

    document.getElementById('mesIngArs').textContent = fmt(ars.ingresos);
    document.getElementById('mesIngUsd').textContent = fmtUsd(usd.ingresos);
    document.getElementById('mesEgrArs').textContent = fmt(ars.egresos);
    document.getElementById('mesEgrUsd').textContent = fmtUsd(usd.egresos);
    document.getElementById('cajaArs').textContent = fmt(ars.caja);
    document.getElementById('cajaUsd').textContent = fmtUsd(usd.caja);
    document.getElementById('cajaDetalle').textContent =
      'Viene de meses anteriores: ' + fmt(ars.arrastre) + ' + ' + fmtUsd(usd.arrastre);

    const rate = blueAvgRate();
    document.getElementById('gastosCombinadoMes').textContent = rate
      ? 'Caja total (pesos + dólares al blue promedio): ' + fmt(ars.caja + usd.caja * rate)
      : '';

    const itemHtml = (m) => {
      const sign = m.tipo === 'ingreso' ? '+' : '−';
      const montoFmt = m.moneda === 'USD' ? fmtUsd(m.monto) : fmt(m.monto);
      return '<div class="gasto-item '+m.tipo+'" data-id="'+m.id+'">'
        + '<div class="gasto-item-info">'
        +   '<span class="gasto-item-desc">'+m.desc+' <span class="gasto-item-moneda">'+m.moneda+'</span></span>'
        +   '<span class="gasto-item-date">'+m.fecha+'</span>'
        + '</div>'
        + '<div class="gasto-item-actions">'
        +   '<span class="gasto-item-amount">'+sign+' '+montoFmt+'</span>'
        +   '<button class="gasto-delete" data-id="'+m.id+'" aria-label="Eliminar movimiento">✕</button>'
        + '</div>'
        + '</div>';
    };
    const delMes = movs.filter(m => mesKeyDe(m.fecha) === mes);
    const ingresosMes = delMes.filter(m => m.tipo === 'ingreso');
    const egresosMes = delMes.filter(m => m.tipo !== 'ingreso');
    document.getElementById('gastoListMesIng').innerHTML = ingresosMes.length
      ? ingresosMes.map(itemHtml).join('')
      : '<p class="log-empty">No hay ingresos en este mes.</p>';
    document.getElementById('gastoListMesEgr').innerHTML = egresosMes.length
      ? egresosMes.map(itemHtml).join('')
      : '<p class="log-empty">No hay egresos en este mes.</p>';
  }

  function initGastosMesNav(){
    const prev = document.getElementById('mesPrev');
    const next = document.getElementById('mesNext');
    if(!prev || !next) return;
    prev.addEventListener('click', ()=>{
      gastosMesSeleccionado = desplazarMes(gastosMesSeleccionado, -1);
      renderGastosMes();
    });
    next.addEventListener('click', ()=>{
      gastosMesSeleccionado = desplazarMes(gastosMesSeleccionado, 1);
      renderGastosMes();
    });
  }

  const SECCION_IDS = {
    ahorro: {
      totalArs:'totalArs', ingresosArs:'ingresosArs', egresosArs:'egresosArs',
      totalUsd:'totalUsd', ingresosUsd:'ingresosUsd', egresosUsd:'egresosUsd',
      combinado:'gastosCombinado', list:'gastoList',
      form:'gastoForm', monedaToggle:'gastoMonedaToggle', typeToggle:'gastoTypeToggle',
      desc:'gastoDesc', monto:'gastoMonto', fecha:'gastoFecha',
      exportBtn:'exportBtn', importBtn:'importBtn', importFile:'importFile',
      arsEquiv:'arsEquivUsd', usdEquiv:'usdEquivArs',
    },
    gasto: {
      // Esta sección se dibuja con renderGastosMes() (por mes), no con el render genérico.
      list:'gastoListMesIng', extraLists:['gastoListMesEgr'],
      form:'gastoFormMes', monedaToggle:'gastoMonedaToggleMes', typeToggle:'gastoTypeToggleMes',
      desc:'gastoDescMes', monto:'gastoMontoMes', fecha:'gastoFechaMes',
      exportBtn:'exportBtnMes', importBtn:'importBtnMes', importFile:'importFileMes',
      // Al cargar un movimiento, se muestra el mes de su fecha para que lo veas enseguida.
      onAdded:(fecha)=>{ gastosMesSeleccionado = mesKeyDe(fecha) || gastosMesSeleccionado; renderGastosMes(); },
    },
    negocio: {
      totalArs:'totalArsNeg', ingresosArs:'ingresosArsNeg', egresosArs:'egresosArsNeg',
      totalUsd:'totalUsdNeg', ingresosUsd:'ingresosUsdNeg', egresosUsd:'egresosUsdNeg',
      combinado:'gastosCombinadoNeg', list:'gastoListNeg',
      form:'gastoFormNeg', monedaToggle:'gastoMonedaToggleNeg', typeToggle:'gastoTypeToggleNeg',
      desc:'gastoDescNeg', monto:'gastoMontoNeg', fecha:'gastoFechaNeg',
      exportBtn:'exportBtnNeg', importBtn:'importBtnNeg', importFile:'importFileNeg',
      arsEquiv:'arsEquivUsdNeg', usdEquiv:'usdEquivArsNeg',
    },
  };

  function crearControladorSeccion(seccionKey, ids){
    let tipoSeleccionado = 'ingreso';
    let monedaSeleccionada = 'ARS';

    function movimientosDeSeccion(){
      return allMovimientos.filter(m => getSeccion(m) === seccionKey);
    }

    function render(){
      if(seccionKey === 'gasto'){ renderGastosMes(); return; }
      const movs = movimientosDeSeccion();
      const porMoneda = (moneda, tipo) => movs
        .filter(m => m.moneda === moneda && m.tipo === tipo)
        .reduce((s,m)=>s+m.monto,0);
      const porMonedaUltimoMes = (moneda, tipo) => movs
        .filter(m => m.moneda === moneda && m.tipo === tipo && isUltimoMes(m.fecha))
        .reduce((s,m)=>s+m.monto,0);

      // Balance total: con todo el historial de esta sección
      const totalArs = porMoneda('ARS','ingreso') - porMoneda('ARS','egreso');
      const totalUsd = porMoneda('USD','ingreso') - porMoneda('USD','egreso');

      // Ingresos/Egresos mostrados: solo últimos 30 días
      const ingresosArs = porMonedaUltimoMes('ARS','ingreso');
      const egresosArs = porMonedaUltimoMes('ARS','egreso');
      const ingresosUsd = porMonedaUltimoMes('USD','ingreso');
      const egresosUsd = porMonedaUltimoMes('USD','egreso');

      document.getElementById(ids.totalArs).textContent = fmt(totalArs);
      document.getElementById(ids.ingresosArs).textContent = fmt(ingresosArs);
      document.getElementById(ids.egresosArs).textContent = fmt(egresosArs);

      document.getElementById(ids.totalUsd).textContent = fmtUsd(totalUsd);
      document.getElementById(ids.ingresosUsd).textContent = fmtUsd(ingresosUsd);
      document.getElementById(ids.egresosUsd).textContent = fmtUsd(egresosUsd);

      const rate = blueAvgRate();

      // Equivalencia cruzada: cuánto valen los pesos en dólares y viceversa,
      // al tipo de cambio blue promedio de hoy.
      if(ids.arsEquiv){
        const arsEquivEl = document.getElementById(ids.arsEquiv);
        if(arsEquivEl) arsEquivEl.textContent = rate ? '≈ ' + fmtUsd(totalArs / rate) : '';
      }
      if(ids.usdEquiv){
        const usdEquivEl = document.getElementById(ids.usdEquiv);
        if(usdEquivEl) usdEquivEl.textContent = rate ? '≈ ' + fmt(totalUsd * rate) : '';
      }

      const combinadoEl = document.getElementById(ids.combinado);
      combinadoEl.textContent = rate
        ? 'Total ahorrado (pesos + dólares al blue promedio): ' + fmt(totalArs + totalUsd * rate)
        : '';

      renderPaginado(ids.list, movs, (m)=>{
        const sign = m.tipo === 'ingreso' ? '+' : '−';
        const montoFmt = m.moneda === 'USD' ? fmtUsd(m.monto) : fmt(m.monto);
        return '<div class="gasto-item '+m.tipo+'" data-id="'+m.id+'">'
          + '<div class="gasto-item-info">'
          +   '<span class="gasto-item-desc">'+m.desc+' <span class="gasto-item-moneda">'+m.moneda+'</span></span>'
          +   '<span class="gasto-item-date">'+m.fecha+'</span>'
          + '</div>'
          + '<div class="gasto-item-actions">'
          +   '<span class="gasto-item-amount">'+sign+' '+montoFmt+'</span>'
          +   '<button class="gasto-delete" data-id="'+m.id+'" aria-label="Eliminar movimiento">✕</button>'
          + '</div>'
          + '</div>';
      }, '<p class="log-empty">Todavía no cargaste movimientos.</p>');
    }

    listRenderers[ids.list] = render;

    function initForm(){
      const form = document.getElementById(ids.form);
      const typeToggle = document.getElementById(ids.typeToggle);
      const monedaToggle = document.getElementById(ids.monedaToggle);
      const fechaInput = document.getElementById(ids.fecha);
      // Fecha local (no UTC): de noche, toISOString() ya devuelve el día siguiente
      // en Argentina, y con gastos por mes eso podría mandar el movimiento al mes equivocado.
      fechaInput.value = todayKey();

      typeToggle.addEventListener('click', (ev)=>{
        const btn = ev.target.closest('.type-btn');
        if(!btn) return;
        tipoSeleccionado = btn.dataset.type;
        typeToggle.querySelectorAll('.type-btn').forEach(b=>b.classList.remove('active'));
        btn.classList.add('active');
      });

      monedaToggle.addEventListener('click', (ev)=>{
        const btn = ev.target.closest('.type-btn');
        if(!btn) return;
        monedaSeleccionada = btn.dataset.moneda;
        monedaToggle.querySelectorAll('.type-btn').forEach(b=>b.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById(ids.monto).placeholder = monedaSeleccionada === 'USD' ? 'Monto en USD' : 'Monto en ARS';
      });

      form.addEventListener('submit', (ev)=>{
        ev.preventDefault();
        const desc = document.getElementById(ids.desc).value.trim();
        const monto = parseFloat(document.getElementById(ids.monto).value);
        const fecha = fechaInput.value || todayKey();
        if(!desc || !monto || monto <= 0) return;

        movimientosRef.add({
          tipo: tipoSeleccionado, moneda: monedaSeleccionada, desc, monto, fecha, seccion: seccionKey,
          createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        }).catch((e)=> console.error('No se pudo guardar el movimiento', e));
        form.reset();
        fechaInput.value = todayKey();
        if(ids.onAdded) ids.onAdded(fecha);
      });

      [ids.list].concat(ids.extraLists || []).forEach(listId => {
        document.getElementById(listId).addEventListener('click', (ev)=>{
          const btn = ev.target.closest('.gasto-delete');
          if(!btn) return;
          const confirmado = window.confirm('¿Estás seguro que desea eliminar este movimiento?');
          if(!confirmado) return;
          movimientosRef.doc(btn.dataset.id).delete()
            .catch((e)=> console.error('No se pudo eliminar el movimiento', e));
        });
      });
    }

    function initBackup(){
      document.getElementById(ids.exportBtn).addEventListener('click', ()=>{
        const payload = {
          exportado: new Date().toISOString(),
          seccion: seccionKey,
          movimientos: movimientosDeSeccion(),
          thresholds,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type:'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'dolar-tracker-'+seccionKey+'-backup-' + todayKey() + '.json';
        a.click();
        URL.revokeObjectURL(url);
      });

      const importInput = document.getElementById(ids.importFile);
      document.getElementById(ids.importBtn).addEventListener('click', ()=> importInput.click());

      importInput.addEventListener('change', async (ev)=>{
        const file = ev.target.files[0];
        if(!file) return;
        try{
          const text = await file.text();
          const data = JSON.parse(text);
          if(!Array.isArray(data.movimientos)) throw new Error('Archivo con formato inesperado');
          const batch = db.batch();
          data.movimientos.forEach(m => {
            const { id, seccion, createdAt, ...resto } = m;
            const docRef = movimientosRef.doc();
            batch.set(docRef, Object.assign({}, resto, {
              seccion: seccionKey,
              createdAt: firebase.firestore.FieldValue.serverTimestamp(),
            }));
          });
          await batch.commit();
          if(data.thresholds){
            await settingsRef.set(Object.assign({}, thresholds, data.thresholds));
          }
          alert('Se importaron '+data.movimientos.length+' movimiento(s).');
        }catch(e){
          alert('No se pudo leer el archivo. Verificá que sea un backup exportado desde esta misma app.');
          console.error(e);
        }
        importInput.value = '';
      });
    }

    return { render, initForm, initBackup };
  }

  const ahorrosController = crearControladorSeccion('ahorro', SECCION_IDS.ahorro);
  const gastosController = crearControladorSeccion('gasto', SECCION_IDS.gasto);
  const negocioController = crearControladorSeccion('negocio', SECCION_IDS.negocio);

  // ---------- Reventa: stock de artículos (paletas, bolsos, zapatillas, accesorios) ----------

  let allProductos = [];
  let productoMonedaSeleccionada = 'ARS';
  let ventaProductoId = null;

  function ordenarProductos(items){
    return items.slice().sort((a,b) => {
      const fa = a.fechaCompra || '';
      const fb = b.fechaCompra || '';
      if(fa !== fb) return fb.localeCompare(fa);
      return sortKeyMillis(b) - sortKeyMillis(a);
    });
  }

  function renderStock(){
    const enStock = allProductos.filter(p => p.estado !== 'vendido');
    // Los vendidos se ordenan por fecha de venta (no por fecha de compra, que es
    // el orden que trae allProductos), de la más reciente a la más antigua.
    const vendidos = allProductos
      .filter(p => p.estado === 'vendido')
      .slice()
      .sort((a,b) => {
        const fa = a.fechaVenta || '';
        const fb = b.fechaVenta || '';
        if(fa !== fb) return fb.localeCompare(fa);
        return sortKeyMillis(b) - sortKeyMillis(a);
      });

    const sumBy = (arr, moneda, field) => arr
      .filter(p => p.moneda === moneda)
      .reduce((s,p) => s + (p[field] || 0), 0);

    const stockArs = sumBy(enStock, 'ARS', 'costo');
    const stockUsd = sumBy(enStock, 'USD', 'costo');

    const gananciaArs = vendidos
      .filter(p => p.moneda === 'ARS')
      .reduce((s,p) => s + ((p.precioVenta || 0) - (p.costo || 0)), 0);
    const gananciaUsd = vendidos
      .filter(p => p.moneda === 'USD')
      .reduce((s,p) => s + ((p.precioVenta || 0) - (p.costo || 0)), 0);

    const stockInvertidoEl = document.getElementById('stockInvertido');
    if(stockInvertidoEl){
      stockInvertidoEl.textContent = 'Invertido en stock actual: ' + fmt(stockArs) + ' + ' + fmtUsd(stockUsd);
    }
    const gananciaEl = document.getElementById('gananciaRealizada');
    if(gananciaEl){
      gananciaEl.textContent = 'Ganancia realizada (vendido): ' + fmt(gananciaArs) + ' + ' + fmtUsd(gananciaUsd);
    }

    const stockListEl = document.getElementById('stockList');
    if(stockListEl){
      const limiteDias = parseInt(thresholds.stockDiasAlerta, 10);
      renderPaginado('stockList', enStock, (p)=>{
        const montoFmt = p.moneda === 'USD' ? fmtUsd(p.costo) : fmt(p.costo);
        const dias = diasEnStockDe(p);
        let diasTexto = '';
        if(dias != null){
          const diasLabel = dias+' día'+(dias===1?'':'s')+' en stock';
          const estancado = limiteDias && dias >= limiteDias;
          diasTexto = ' · ' + (estancado ? '<span class="egr">'+diasLabel+'</span>' : diasLabel);
        }
        return '<div class="gasto-item egreso" data-id="'+p.id+'">'
          + '<div class="gasto-item-info">'
          +   '<span class="gasto-item-desc">'+p.nombre+' <span class="gasto-item-moneda">'+p.moneda+'</span></span>'
          +   '<span class="gasto-item-date">Comprado '+(p.fechaCompra||'')+' · Costo '+montoFmt+diasTexto+'</span>'
          + '</div>'
          + '<div class="gasto-item-actions">'
          +   '<button type="button" class="ghost vender-btn" data-id="'+p.id+'">Vender</button>'
          +   '<button type="button" class="gasto-delete" data-id="'+p.id+'" aria-label="Eliminar artículo">✕</button>'
          + '</div>'
          + '</div>';
      }, '<p class="log-empty">Todavía no cargaste artículos en stock.</p>');
    }

    const vendidosListEl = document.getElementById('vendidosList');
    if(vendidosListEl){
      renderPaginado('vendidosList', vendidos, (p)=>{
        const costoFmt = p.moneda === 'USD' ? fmtUsd(p.costo) : fmt(p.costo);
        const ventaFmt = p.moneda === 'USD' ? fmtUsd(p.precioVenta || 0) : fmt(p.precioVenta || 0);
        const ganancia = (p.precioVenta || 0) - (p.costo || 0);
        const gananciaFmt = p.moneda === 'USD' ? fmtUsd(Math.abs(ganancia)) : fmt(Math.abs(ganancia));
        const sign = ganancia >= 0 ? '+' : '−';
        return '<div class="gasto-item ingreso" data-id="'+p.id+'">'
          + '<div class="gasto-item-info">'
          +   '<span class="gasto-item-desc">'+p.nombre+' <span class="gasto-item-moneda">'+p.moneda+'</span></span>'
          +   '<span class="gasto-item-date">Vendido '+(p.fechaVenta||'')+' · '+costoFmt+' → '+ventaFmt+'</span>'
          + '</div>'
          + '<div class="gasto-item-actions">'
          +   '<span class="gasto-item-amount">'+sign+' '+gananciaFmt+'</span>'
          +   '<button type="button" class="gasto-delete" data-id="'+p.id+'" aria-label="Eliminar artículo">✕</button>'
          + '</div>'
          + '</div>';
      }, '<p class="log-empty">Todavía no vendiste nada.</p>');
    }
  }
  listRenderers['stockList'] = renderStock;
  listRenderers['vendidosList'] = renderStock;

  function initProductosSync(){
    productosRef.onSnapshot((snapshot)=>{
      const items = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      allProductos = ordenarProductos(items);
      renderStock();
      checkStockEstancado();
      renderAhorrosChart();
      renderPatrimonio();
    }, (err)=> console.error('Error sincronizando productos', err));
  }

  async function eliminarProducto(id){
    const p = allProductos.find(x => x.id === id);
    if(!p) return;
    const incluyeVenta = p.estado === 'vendido';
    const confirmado = window.confirm(
      '¿Eliminar "'+p.nombre+'"? Esto también borra el/los movimiento(s) de caja asociados (compra'
      + (incluyeVenta ? ' y venta' : '') + ') y el historial de alertas de stock estancado de este artículo.'
    );
    if(!confirmado) return;
    try{
      const batch = db.batch();
      if(p.movCompraId) batch.delete(movimientosRef.doc(p.movCompraId));
      if(p.movVentaId) batch.delete(movimientosRef.doc(p.movVentaId));
      batch.delete(productosRef.doc(id));
      // Limpia también las alertas de "stock estancado" ya disparadas para este
      // artículo puntual, para que no queden huérfanas en el historial.
      const prefijo = 'stock_' + id + '_';
      allAlertas
        .filter(a => a.dedupeKey && a.dedupeKey.indexOf(prefijo) === 0)
        .forEach(a => batch.delete(alertasRef.doc(a.id)));
      await batch.commit();
    }catch(e){
      console.error('No se pudo eliminar el artículo', e);
    }
  }

  function initStockForm(){
    const monedaToggle = document.getElementById('productoMonedaToggle');
    const nombreInput = document.getElementById('productoNombre');
    const cantidadInput = document.getElementById('productoCantidad');
    const costoInput = document.getElementById('productoCosto');
    const fechaInput = document.getElementById('productoFecha');
    const form = document.getElementById('productoForm');
    if(!form) return;

    fechaInput.value = todayKey();

    monedaToggle.addEventListener('click', (ev)=>{
      const btn = ev.target.closest('.type-btn');
      if(!btn) return;
      productoMonedaSeleccionada = btn.dataset.moneda;
      monedaToggle.querySelectorAll('.type-btn').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
      costoInput.placeholder = productoMonedaSeleccionada === 'USD' ? 'Costo por unidad en USD' : 'Costo por unidad en ARS';
    });

    form.addEventListener('submit', async (ev)=>{
      ev.preventDefault();
      const nombreBase = nombreInput.value.trim();
      const costo = parseFloat(costoInput.value);
      const fechaCompra = fechaInput.value || todayKey();
      const cantidadRaw = cantidadInput ? parseInt(cantidadInput.value, 10) : 1;
      const cantidad = Math.min(200, Math.max(1, isNaN(cantidadRaw) ? 1 : cantidadRaw));
      if(!nombreBase || !costo || costo <= 0) return;
      try{
        const batch = db.batch();
        for(let i = 0; i < cantidad; i++){
          const nombre = cantidad > 1 ? nombreBase + ' #' + (i + 1) : nombreBase;
          const movRef = movimientosRef.doc();
          const prodRef = productosRef.doc();
          batch.set(movRef, {
            tipo:'egreso', moneda: productoMonedaSeleccionada, desc:'Compra stock: '+nombre,
            monto: costo, fecha: fechaCompra, seccion:'negocio',
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
          });
          batch.set(prodRef, {
            nombre, moneda: productoMonedaSeleccionada, costo, fechaCompra, estado:'stock',
            movCompraId: movRef.id, createdAt: firebase.firestore.FieldValue.serverTimestamp(),
          });
        }
        await batch.commit();
        form.reset();
        fechaInput.value = todayKey();
        if(cantidadInput) cantidadInput.value = '1';
        productoMonedaSeleccionada = 'ARS';
        monedaToggle.querySelectorAll('.type-btn').forEach(b=>b.classList.remove('active'));
        monedaToggle.querySelector('[data-moneda="ARS"]').classList.add('active');
        costoInput.placeholder = 'Costo por unidad en ARS';
      }catch(e){
        console.error('No se pudo agregar el artículo', e);
      }
    });
  }

  function initVentaPanel(){
    const stockListEl = document.getElementById('stockList');
    const vendidosListEl = document.getElementById('vendidosList');
    const panel = document.getElementById('ventaPanel');
    const panelNombre = document.getElementById('ventaPanelNombre');
    const precioInput = document.getElementById('ventaPrecio');
    const fechaInput = document.getElementById('ventaFecha');
    const confirmarBtn = document.getElementById('ventaConfirmar');
    const cancelarBtn = document.getElementById('ventaCancelar');
    if(!stockListEl || !panel) return;

    function cerrarPanel(){
      ventaProductoId = null;
      panel.setAttribute('hidden','');
    }

    stockListEl.addEventListener('click', (ev)=>{
      const venderBtn = ev.target.closest('.vender-btn');
      if(venderBtn){
        const p = allProductos.find(x => x.id === venderBtn.dataset.id);
        if(!p) return;
        ventaProductoId = p.id;
        const costoFmt = p.moneda === 'USD' ? fmtUsd(p.costo) : fmt(p.costo);
        panelNombre.textContent = p.nombre + ' (' + p.moneda + ') · costo ' + costoFmt;
        precioInput.value = '';
        fechaInput.value = todayKey();
        panel.removeAttribute('hidden');
        precioInput.focus();
        return;
      }
      const delBtn = ev.target.closest('.gasto-delete');
      if(delBtn) eliminarProducto(delBtn.dataset.id);
    });

    vendidosListEl.addEventListener('click', (ev)=>{
      const delBtn = ev.target.closest('.gasto-delete');
      if(delBtn) eliminarProducto(delBtn.dataset.id);
    });

    cancelarBtn.addEventListener('click', cerrarPanel);

    confirmarBtn.addEventListener('click', async ()=>{
      if(!ventaProductoId) return;
      const p = allProductos.find(x => x.id === ventaProductoId);
      if(!p) return;
      const precioVenta = parseFloat(precioInput.value);
      const fechaVenta = fechaInput.value || todayKey();
      if(precioVenta === '' || isNaN(precioVenta) || precioVenta < 0){
        alert('Ingresá un precio de venta válido.');
        return;
      }
      try{
        const movRef = await movimientosRef.add({
          tipo:'ingreso', moneda: p.moneda, desc:'Venta: '+p.nombre,
          monto: precioVenta, fecha: fechaVenta, seccion:'negocio',
          createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        });
        await productosRef.doc(p.id).update({
          estado:'vendido', precioVenta, fechaVenta, movVentaId: movRef.id,
        });
        cerrarPanel();
      }catch(e){
        console.error('No se pudo registrar la venta', e);
      }
    });
  }

  // ---------- Patrimonio total (Ahorros + caja y stock de Paletas + acciones e inversiones) ----------

  function renderPatrimonio(){
    const totalEl = document.getElementById('patrimonioTotal');
    const breakdownEl = document.getElementById('patrimonioBreakdown');
    if(!totalEl) return;
    const setTexto = (id, txt) => { const el = document.getElementById(id); if(el) el.textContent = txt; };

    const sumaMovs = (seccion, moneda) => allMovimientos
      .filter(m => getSeccion(m) === seccion && m.moneda === moneda)
      .reduce((s,m) => s + (m.tipo === 'ingreso' ? m.monto : -m.monto), 0);

    const ahorroArs = sumaMovs('ahorro', 'ARS');
    const ahorroUsd = sumaMovs('ahorro', 'USD');
    const negocioArs = sumaMovs('negocio', 'ARS');
    const negocioUsd = sumaMovs('negocio', 'USD');

    const enStock = allProductos.filter(p => p.estado !== 'vendido');
    const stockArs = enStock.filter(p => p.moneda === 'ARS').reduce((s,p) => s + (p.costo || 0), 0);
    const stockUsd = enStock.filter(p => p.moneda === 'USD').reduce((s,p) => s + (p.costo || 0), 0);

    // Acciones, CEDEARs y fondos a valor de mercado (a costo si todavía no tienen precio)
    const cartera = calcularCartera();

    // Todo lo que no son dólares: caja en pesos + stock de Paletas + inversiones en pesos
    const cajaPesos = ahorroArs + negocioArs;
    const totalSinDolares = cajaPesos + stockArs + cartera.valorArs;
    // Todo lo que está en dólares, incluidas las inversiones compradas en dólares
    const totalDolares = ahorroUsd + negocioUsd + stockUsd + cartera.valorUsd;
    const rate = blueAvgRate();

    totalEl.textContent = rate
      ? fmt(totalSinDolares + totalDolares * rate)
      : fmt(totalSinDolares) + ' + ' + fmtUsd(totalDolares);
    breakdownEl.textContent = rate
      ? 'Pesos + dólares al blue promedio (' + fmt(rate) + '), con acciones e inversiones incluidas.'
      : '';

    setTexto('pgCajaPesos', fmt(cajaPesos));
    setTexto('pgCajaPesosSub', 'Ahorros ' + fmt(ahorroArs) + ' · Caja Paletas ' + fmt(negocioArs));

    setTexto('pgStockPesos', fmt(stockArs));
    setTexto('pgStockPesosSub', 'Mercadería sin vender, a costo');

    setTexto('pgInversiones', fmt(cartera.valorArs));
    let subInv = cartera.posiciones.length
      ? 'Invertido ' + fmt(cartera.invertidoArs)
        + (cartera.baseConPrecioArs > 0
          ? ' · Resultado ' + (cartera.gananciaNoRealArs >= 0 ? '+' : '−') + fmt(Math.abs(cartera.gananciaNoRealArs))
          : '')
      : 'Todavía no cargaste inversiones';
    if(cartera.sinPrecio > 0) subInv += ' · ' + cartera.sinPrecio + ' sin precio (a costo)';
    setTexto('pgInversionesSub', subInv);

    setTexto('pgDolares', fmtUsd(totalDolares));
    setTexto('pgDolaresSub',
      'Ahorros ' + fmtUsd(ahorroUsd) + ' · Caja Paletas ' + fmtUsd(negocioUsd)
      + ' · Stock ' + fmtUsd(stockUsd) + ' · Inversiones ' + fmtUsd(cartera.valorUsd)
      + (rate ? ' · ≈ ' + fmt(totalDolares * rate) : ''));

    setTexto('pgTotalPesos', fmt(totalSinDolares));
    setTexto('pgTotalPesosSub', 'Caja en pesos + Stock Paletas + Acciones e inversiones, sin contar los dólares');
  }

  function initMovimientosSync(){
    movimientosRef.onSnapshot((snapshot)=>{
      const movs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      allMovimientos = ordenarMovimientos(movs);
      ahorrosController.render();
      gastosController.render();
      negocioController.render();
      renderAhorrosChart();
      renderNegocioChart();
      renderPatrimonio();
    }, (err)=> console.error('Error sincronizando movimientos', err));
  }

  // ---------- Gráfico de evolución de Ahorros (60 días o historia completa) ----------

  let ahorrosChart = null;
  let negocioChart = null;
  let currentNegocioRange = 30;
  let currentAhorrosRange = 60;

  function buildAhorrosSeries(range){
    const movs = allMovimientos.filter(m => getSeccion(m) === 'ahorro');
    const today = new Date(); today.setHours(0,0,0,0);

    let startDate;
    if(range === 'all'){
      const fechas = movs.map(m => m.fecha).filter(Boolean).sort();
      startDate = fechas.length ? new Date(fechas[0] + 'T00:00:00') : today;
    }else{
      startDate = new Date(today);
      startDate.setDate(startDate.getDate() - (range - 1));
    }
    if(startDate > today) startDate = new Date(today);

    const rateForDate = buildBlueRateLookup();

    // Saldo acumulado justo antes del inicio de la ventana
    let runningArs = 0, runningUsd = 0;
    movs.forEach(m => {
      const f = new Date(m.fecha + 'T00:00:00');
      if(f < startDate){
        const sign = m.tipo === 'ingreso' ? 1 : -1;
        if(m.moneda === 'ARS') runningArs += sign * m.monto;
        else runningUsd += sign * m.monto;
      }
    });

    // Movimientos agrupados por día dentro de la ventana
    const byDate = {};
    movs.forEach(m => {
      const f = new Date(m.fecha + 'T00:00:00');
      if(f >= startDate && f <= today){
        byDate[m.fecha] = byDate[m.fecha] || { ars:0, usd:0 };
        const sign = m.tipo === 'ingreso' ? 1 : -1;
        if(m.moneda === 'ARS') byDate[m.fecha].ars += sign * m.monto;
        else byDate[m.fecha].usd += sign * m.monto;
      }
    });

    // Valor de stock de Paletas por día: entra al costo en la fecha de compra,
    // sale al mismo costo en la fecha de venta (si ya se vendió).
    const stockEventos = {};
    allProductos.forEach(p => {
      if(!p.fechaCompra || !p.costo) return;
      stockEventos[p.fechaCompra] = stockEventos[p.fechaCompra] || { ars:0, usd:0 };
      if(p.moneda === 'USD') stockEventos[p.fechaCompra].usd += p.costo;
      else stockEventos[p.fechaCompra].ars += p.costo;
      if(p.estado === 'vendido' && p.fechaVenta){
        stockEventos[p.fechaVenta] = stockEventos[p.fechaVenta] || { ars:0, usd:0 };
        if(p.moneda === 'USD') stockEventos[p.fechaVenta].usd -= p.costo;
        else stockEventos[p.fechaVenta].ars -= p.costo;
      }
    });
    let runningStockArs = 0, runningStockUsd = 0;
    Object.keys(stockEventos).forEach(fecha => {
      const f = new Date(fecha + 'T00:00:00');
      if(f < startDate){
        runningStockArs += stockEventos[fecha].ars;
        runningStockUsd += stockEventos[fecha].usd;
      }
    });

    // Caja de Paletas (aportes, ventas, retiros, gastos) por día — se suma al
    // valor de stock para que la línea de Paletas represente el total real
    // (plata líquida + mercadería sin vender), no solo el stock.
    const negocioMovs = allMovimientos.filter(m => getSeccion(m) === 'negocio');
    let runningCajaArs = 0, runningCajaUsd = 0;
    negocioMovs.forEach(m => {
      const f = new Date(m.fecha + 'T00:00:00');
      if(f < startDate){
        const sign = m.tipo === 'ingreso' ? 1 : -1;
        if(m.moneda === 'ARS') runningCajaArs += sign * m.monto;
        else runningCajaUsd += sign * m.monto;
      }
    });
    const byDateCaja = {};
    negocioMovs.forEach(m => {
      const f = new Date(m.fecha + 'T00:00:00');
      if(f >= startDate && f <= today){
        byDateCaja[m.fecha] = byDateCaja[m.fecha] || { ars:0, usd:0 };
        const sign = m.tipo === 'ingreso' ? 1 : -1;
        if(m.moneda === 'ARS') byDateCaja[m.fecha].ars += sign * m.monto;
        else byDateCaja[m.fecha].usd += sign * m.monto;
      }
    });

    const days = Math.round((today - startDate) / (24*60*60*1000)) + 1;
    const labels = [];
    const arsSeries = [];
    const usdSeries = [];
    const paletasPesosSeries = [];
    const totalPesosSeries = []; // solo para el tooltip: no se dibuja como línea
    const accionesSeries = [];   // valor de la cartera (foto diaria), en pesos; null antes de la primera foto
    let snapIdx = 0, ultimoSnap = null;
    for(let i = 0; i < days; i++){
      const d = new Date(startDate);
      d.setDate(d.getDate() + i);
      const key = d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
      if(byDate[key]){
        runningArs += byDate[key].ars;
        runningUsd += byDate[key].usd;
      }
      if(stockEventos[key]){
        runningStockArs += stockEventos[key].ars;
        runningStockUsd += stockEventos[key].usd;
      }
      if(byDateCaja[key]){
        runningCajaArs += byDateCaja[key].ars;
        runningCajaUsd += byDateCaja[key].usd;
      }
      const rate = rateForDate(key) ?? blueAvgRate() ?? 0;
      labels.push(range === 'all' && days > 120 ? key.slice(2) : key.slice(5));
      arsSeries.push(runningArs);
      usdSeries.push(runningUsd);
      const stockPesos = runningStockArs + runningStockUsd * rate;
      const cajaPesos = runningCajaArs + runningCajaUsd * rate;
      paletasPesosSeries.push(stockPesos + cajaPesos);
      // Total del día en pesos: pesos ahorrados + dólares al blue de ese día + Paletas (caja + stock)
      while(snapIdx < allSnapshots.length && (allSnapshots[snapIdx].fecha || allSnapshots[snapIdx].id) <= key){
        ultimoSnap = allSnapshots[snapIdx]; snapIdx++;
      }
      const accPesos = ultimoSnap && ultimoSnap.valorTotalArs != null ? ultimoSnap.valorTotalArs : null;
      accionesSeries.push(accPesos);
      totalPesosSeries.push(runningArs + runningUsd * rate + stockPesos + cajaPesos + (accPesos || 0));
    }
    return { labels, arsSeries, usdSeries, paletasPesosSeries, accionesSeries, totalPesosSeries };
  }

  function renderAhorrosChart(){
    const canvas = document.getElementById('ahorrosChart');
    if(!canvas) return;
    const series = buildAhorrosSeries(currentAhorrosRange);
    if(ahorrosChart) ahorrosChart.destroy();
    ahorrosChart = new Chart(canvas, {
      type:'line',
      data:{
        labels: series.labels,
        datasets:[
          {
            label:'Ahorros (pesos)',
            data: series.arsSeries,
            borderColor:'#d9a441',
            backgroundColor:'rgba(217,164,65,0.08)',
            borderWidth:2,
            pointRadius:0,
            tension:0.25,
            fill:true,
            yAxisID:'y',
          },
          {
            label:'Ahorros (dólares)',
            data: series.usdSeries,
            borderColor:'#3fb897',
            backgroundColor:'rgba(63,184,151,0.08)',
            borderWidth:2,
            pointRadius:0,
            tension:0.25,
            fill:true,
            yAxisID:'y1',
          },
          {
            label:'Paletas (caja + stock)',
            data: series.paletasPesosSeries,
            borderColor:'#218ad9',
            backgroundColor:'rgba(58, 99, 166, 0.06)',
            borderWidth:2,
            borderDash:[6,4],
            pointRadius:0,
            tension:0.25,
            fill:true,
            yAxisID:'y',
          },
          {
            label:'Acciones e inversiones',
            data: series.accionesSeries,
            borderColor:'#b07ae0',
            backgroundColor:'rgba(176,122,224,0.06)',
            borderWidth:2,
            pointRadius:0,
            tension:0.25,
            fill:true,
            spanGaps:false,
            yAxisID:'y',
          },
        ],
      },
      options:{
        responsive:true,
        maintainAspectRatio:false,
        interaction:{ mode:'index', intersect:false },
        plugins:{
          legend:{ display:false },
          tooltip:{
            mode:'index', intersect:false,
            footerMarginTop:8,
            callbacks:{
              label:(ctx)=>{
                const v = ctx.parsed.y;
                const esUsd = ctx.dataset.label.indexOf('dólares') !== -1;
                const formatear = esUsd ? fmtUsd : fmt;
                return ctx.dataset.label + ': ' + (v == null ? '—' : formatear(v));
              },
              footer:(items)=>{
                if(!items.length) return '';
                const total = series.totalPesosSeries[items[0].dataIndex];
                return total == null ? '' : 'Total (en pesos): ' + fmt(total);
              },
            },
          },
        },
        scales:{
          x:{ ticks:{ color:'#9a9689', maxRotation:0, autoSkip:true, maxTicksLimit:8 }, grid:{ display:false } },
          y:{ position:'left', ticks:{ color:'#d9a441' }, grid:{ color:'#2a2f3a' } },
          y1:{ position:'right', ticks:{ color:'#3fb897' }, grid:{ display:false } },
        },
      },
    });
  }

  // ---------- Gráfico de evolución del capital total de Paletas (1 mes / 6 meses / todo) ----------

  // Cotización blue histórica por fecha, para convertir saldos en USD a pesos
  // del día correspondiente (no al valor de hoy). Devuelve una función
  // rateForDate(dateKey) que usa la cotización más cercana disponible.
  function buildBlueRateLookup(){
    const blueByDate = {};
    blueData.forEach(d => { blueByDate[d.fecha] = d.venta; });
    if(liveBlue) blueByDate[todayKey()] = liveBlue.venta;
    const blueDatesSorted = Object.keys(blueByDate).sort();
    return function rateForDate(dateKey){
      if(blueByDate[dateKey] != null) return blueByDate[dateKey];
      let rate = null;
      for(let i = blueDatesSorted.length - 1; i >= 0; i--){
        if(blueDatesSorted[i] <= dateKey){ rate = blueByDate[blueDatesSorted[i]]; break; }
      }
      if(rate == null && blueDatesSorted.length) rate = blueByDate[blueDatesSorted[0]];
      return rate;
    };
  }

  function buildNegocioCapitalSeries(range){
    const movs = allMovimientos.filter(m => getSeccion(m) === 'negocio');
    const today = new Date(); today.setHours(0,0,0,0);

    let startDate;
    if(range === 'all'){
      const fechas = movs.map(m => m.fecha).filter(Boolean).sort();
      startDate = fechas.length ? new Date(fechas[0] + 'T00:00:00') : today;
    }else{
      startDate = new Date(today);
      startDate.setDate(startDate.getDate() - (range - 1));
    }
    if(startDate > today) startDate = new Date(today);

    const rateForDate = buildBlueRateLookup();

    // Saldo acumulado justo antes del inicio de la ventana
    let runningArs = 0, runningUsd = 0;
    movs.forEach(m => {
      const f = new Date(m.fecha + 'T00:00:00');
      if(f < startDate){
        const sign = m.tipo === 'ingreso' ? 1 : -1;
        if(m.moneda === 'ARS') runningArs += sign * m.monto;
        else runningUsd += sign * m.monto;
      }
    });

    const byDate = {};
    movs.forEach(m => {
      const f = new Date(m.fecha + 'T00:00:00');
      if(f >= startDate && f <= today){
        byDate[m.fecha] = byDate[m.fecha] || { ars:0, usd:0 };
        const sign = m.tipo === 'ingreso' ? 1 : -1;
        if(m.moneda === 'ARS') byDate[m.fecha].ars += sign * m.monto;
        else byDate[m.fecha].usd += sign * m.monto;
      }
    });

    const days = Math.round((today - startDate) / (24*60*60*1000)) + 1;
    const labels = [];
    const data = [];
    for(let i = 0; i < days; i++){
      const d = new Date(startDate);
      d.setDate(d.getDate() + i);
      const key = d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
      if(byDate[key]){
        runningArs += byDate[key].ars;
        runningUsd += byDate[key].usd;
      }
      const rate = rateForDate(key) ?? blueAvgRate() ?? 0;
      labels.push(range === 'all' && days > 120 ? key.slice(2) : key.slice(5));
      data.push(runningArs + runningUsd * rate);
    }
    return { labels, data };
  }

  function renderNegocioChart(){
    const canvas = document.getElementById('negocioChart');
    if(!canvas) return;
    const series = buildNegocioCapitalSeries(currentNegocioRange);
    if(negocioChart) negocioChart.destroy();
    negocioChart = new Chart(canvas, {
      type:'line',
      data:{
        labels: series.labels,
        datasets:[
          {
            label:'Capital total (ARS)',
            data: series.data,
            borderColor:'#d9a441',
            backgroundColor:'rgba(217,164,65,0.08)',
            borderWidth:2,
            pointRadius:0,
            tension:0.25,
            fill:true,
          },
        ],
      },
      options:{
        responsive:true,
        maintainAspectRatio:false,
        interaction:{ mode:'index', intersect:false },
        plugins:{
          legend:{ display:false },
          tooltip:{
            mode:'index', intersect:false,
            callbacks:{
              label:(ctx)=>{
                const v = ctx.parsed.y;
                return 'Capital: ' + (v == null ? '—' : fmt(v));
              },
            },
          },
        },
        scales:{
          x:{ ticks:{ color:'#9a9689', maxRotation:0, autoSkip:true, maxTicksLimit:8 }, grid:{ display:false } },
          y:{ ticks:{ color:'#9a9689', callback:(v)=>fmt(v) }, grid:{ color:'#2a2f3a' } },
        },
      },
    });
  }

  function initNegocioRangeToggle(){
    const toggle = document.getElementById('negocioRangeToggle');
    if(!toggle) return;
    toggle.addEventListener('click', (ev)=>{
      const btn = ev.target.closest('button[data-range]');
      if(!btn) return;
      toggle.querySelectorAll('button').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
      currentNegocioRange = btn.dataset.range === 'all' ? 'all' : parseInt(btn.dataset.range, 10);
      renderNegocioChart();
    });
  }

  function initAhorrosRangeToggle(){
    const toggle = document.getElementById('ahorrosRangeToggle');
    if(!toggle) return;
    toggle.addEventListener('click', (ev)=>{
      const btn = ev.target.closest('button[data-range]');
      if(!btn) return;
      toggle.querySelectorAll('button').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
      currentAhorrosRange = btn.dataset.range === 'all' ? 'all' : parseInt(btn.dataset.range, 10);
      renderAhorrosChart();
    });
  }

  // ---------- Acciones: cartera (CEDEARs, acciones y fondos) con precios, rendimiento vs dólar e inflación ----------

  let allAcciones = [];
  let allPreciosMeta = [];          // metadatos por posición: ticker, tipo, precio manual, alertas
  let allSnapshots = [];            // foto diaria del valor de la cartera
  let accionesChart = null;
  let accionesEvolucionChart = null;
  let accionesPosChart = null;
  let accionesPosModo = 'valor';
  let ventaAccionEmpresa = null;
  let posPanelId = null;
  let accionesAuto = { map:{}, ts:null, error:false, intentado:false };
  let cclHistData = [];
  let cclLookup = null;
  let liveCcl = null;
  let inflacionData = [];
  let accionesSettings = { metaAnual: 31 };
  let alertasListas = false;
  let ultimoSnapshotJson = '';
  const avisosAccionesEnviados = new Set();

  const ACCIONES_COLORS = ['#d9a441','#3fb897','#218ad9','#c96fd0','#e0665c','#7fae4f','#e0a5d0','#7a8fa6','#e0c65c','#5c7fe0'];
  const INSTRUMENTO_LABEL = { cedear:'CEDEAR', accion:'Acción', fondo:'Fondo' };
  // Nombres comunes que no coinciden con el ticker de BYMA
  const TICKER_ALIAS = { 'YPF':'YPFD' };

  const DATA912_STOCKS_URL = 'https://data912.com/live/arg_stocks';
  const DATA912_CEDEARS_URL = 'https://data912.com/live/arg_cedears';
  const CCL_HIST_URL = 'https://api.argentinadatos.com/v1/cotizaciones/dolares/contadoconliquidacion';
  const LIVE_CCL_URL = 'https://dolarapi.com/v1/dolares/contadoconliquidacion';
  const INFLACION_URL = 'https://api.argentinadatos.com/v1/finanzas/indices/inflacion';

  const preciosRef = db.collection('preciosAcciones');
  const snapshotsRef = db.collection('accionesSnapshots');
  const accionesSettingsRef = db.collection('settings').doc('acciones');

  // ----- helpers -----

  function esc(s){
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }

  function slugEmpresa(nombre){
    return String(nombre || '').normalize('NFD').replace(/[̀-ͯ]/g,'')
      .replace(/[^A-Za-z0-9]+/g,'_').replace(/^_+|_+$/g,'') || 'X';
  }

  function posId(empresa, moneda){ return slugEmpresa(empresa) + '_' + (moneda === 'USD' ? 'USD' : 'ARS'); }

  function metaDe(id){ return allPreciosMeta.find(m => m.id === id) || null; }

  function fmtMoneda(n, moneda){ return moneda === 'USD' ? fmtUsd(n) : fmt(n); }

  function fmtPrecio(n, moneda){
    if(n == null || isNaN(n)) return '—';
    if(moneda === 'USD') return fmtUsd(n);
    return n.toLocaleString('es-AR', { style:'currency', currency:'ARS', minimumFractionDigits:2, maximumFractionDigits:2 });
  }

  function fmtCant(n){
    if(n == null || isNaN(n)) return '—';
    return String(+Number(n).toFixed(4));
  }

  function pctTxt(frac){
    if(frac == null || isNaN(frac)) return '—';
    return (frac >= 0 ? '+' : '−') + (Math.abs(frac) * 100).toFixed(1) + '%';
  }

  function colorPct(frac){
    return '<span class="'+(frac >= 0 ? 'pos-up' : 'pos-down')+'">'+pctTxt(frac)+'</span>';
  }

  function colorMonto(n, moneda){
    return '<span class="'+(n >= 0 ? 'pos-up' : 'pos-down')+'">'+(n >= 0 ? '+' : '−')+fmtMoneda(Math.abs(n), moneda)+'</span>';
  }

  function redondear2(n){ return Math.round(n * 100) / 100; }

  function dateKeyDeMs(ms){
    const d = new Date(ms);
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  }

  function colorParaEmpresa(nombre, index){
    // Color estable por empresa (mismo color siempre, sin importar el orden),
    // más un fallback por índice si hay colisión de hash.
    let hash = 0;
    for(let i = 0; i < nombre.length; i++){ hash = (hash * 31 + nombre.charCodeAt(i)) >>> 0; }
    return ACCIONES_COLORS[hash % ACCIONES_COLORS.length] || ACCIONES_COLORS[index % ACCIONES_COLORS.length];
  }

  function ordenarAcciones(items){
    return items.slice().sort((a,b) => {
      const fa = a.fecha || '';
      const fb = b.fecha || '';
      if(fa !== fb) return fb.localeCompare(fa);
      return sortKeyMillis(b) - sortKeyMillis(a);
    });
  }

  function esVenta(a){ return a.tipo === 'venta'; }

  // ----- tipo de cambio e inflación -----

  function buildRateLookupFromArray(arr){
    const byDate = {};
    arr.forEach(d => { if(d && d.fecha && d.venta != null) byDate[d.fecha] = d.venta; });
    const keys = Object.keys(byDate).sort();
    return function(dateKey){
      if(!keys.length) return null;
      if(byDate[dateKey] != null) return byDate[dateKey];
      let rate = null;
      for(let i = keys.length - 1; i >= 0; i--){
        if(keys[i] <= dateKey){ rate = byDate[keys[i]]; break; }
      }
      if(rate == null) rate = byDate[keys[0]];
      return rate;
    };
  }

  // CCL de cada fecha de compra; si el histórico del CCL no cargó, usa el blue.
  function rateLookupAcciones(){
    if(cclLookup) return cclLookup;
    return buildBlueRateLookup();
  }

  function cclNowInfo(){
    if(liveCcl && liveCcl.venta) return { rate: liveCcl.venta, tipo:'CCL' };
    const r = blueAvgRate();
    return r ? { rate: r, tipo:'blue, porque el CCL no está disponible' } : { rate: null, tipo:'' };
  }

  // Inflación acumulada de los meses completos posteriores al mes de la fecha dada.
  function inflacionDesde(dateKey){
    if(!inflacionData.length) return null;
    const mesCompra = dateKey.slice(0,7);
    let factor = 1;
    inflacionData.forEach(d => {
      const mes = (d.fecha || '').slice(0,7);
      if(mes > mesCompra) factor *= 1 + (Number(d.valor) || 0) / 100;
    });
    return factor - 1;
  }

  // ----- agrupación y valuación -----

  function emptyMonedaStats(){
    return {
      cantidadComprada:0, invertido:0, cantidadVendida:0, ingresoVenta:0, precioProm:0,
      cantidadActual:0, invertidoActual:0, ganancia:0, compras:[], ticker:'', instrumento:'',
    };
  }

  // Agrupa compras y ventas por empresa y moneda usando costo promedio ponderado.
  // El costo incluye la comisión de compra; el ingreso de una venta es neto de su comisión.
  function agruparTenencias(){
    const map = {};
    allAcciones.forEach(a => {
      if(!map[a.empresa]) map[a.empresa] = { empresa: a.empresa, ARS: emptyMonedaStats(), USD: emptyMonedaStats() };
      const bucket = map[a.empresa][a.moneda === 'USD' ? 'USD' : 'ARS'];
      const comision = Number(a.comision) || 0;
      if(esVenta(a)){
        bucket.cantidadVendida += a.cantidad;
        bucket.ingresoVenta += a.cantidad * a.precio - comision;
      }else{
        const costo = a.cantidad * a.precio + comision;
        bucket.cantidadComprada += a.cantidad;
        bucket.invertido += costo;
        bucket.compras.push({
          fecha: a.fecha,
          ms: new Date((a.fecha || todayKey()) + 'T00:00:00').getTime(),
          cantidad: a.cantidad,
          costo,
        });
        // allAcciones viene de lo más nuevo a lo más viejo: se queda con el dato más reciente
        if(!bucket.ticker && a.ticker) bucket.ticker = a.ticker;
        if(!bucket.instrumento && a.instrumento) bucket.instrumento = a.instrumento;
      }
    });
    const tenencias = Object.values(map).map(t => {
      ['ARS','USD'].forEach(moneda => {
        const b = t[moneda];
        const meta = metaDe(posId(t.empresa, moneda));
        b.ticker = ((meta && meta.ticker) || b.ticker || TICKER_ALIAS[t.empresa] || t.empresa || '').toUpperCase();
        b.instrumento = (meta && meta.instrumento) || b.instrumento || 'accion';
        b.cantidadActual = b.cantidadComprada - b.cantidadVendida;
        b.precioProm = b.cantidadComprada ? b.invertido / b.cantidadComprada : 0;
        b.invertidoActual = b.precioProm * Math.max(0, b.cantidadActual);
        b.ganancia = b.ingresoVenta - (b.precioProm * b.cantidadVendida);
      });
      t.cantidadTotalActual = t.ARS.cantidadActual + t.USD.cantidadActual;
      t.gananciaTotalArs = t.ARS.ganancia;
      t.gananciaTotalUsd = t.USD.ganancia;
      return t;
    });
    return tenencias.sort((a,b) => a.empresa.localeCompare(b.empresa));
  }

  // Precio actual de una posición: cotización automática (no aplica a fondos) o el precio cargado a mano.
  function resolverPrecio(b, meta){
    const manual = (meta && Number(meta.precioManual) > 0) ? Number(meta.precioManual) : null;
    const autoPx = (b.instrumento !== 'fondo' && b.ticker) ? accionesAuto.map[b.ticker.toUpperCase()] : null;
    if(meta && meta.usarManual && manual) return { precio: manual, fuente:'manual', fecha: meta.fechaPrecio || '' };
    if(autoPx) return { precio: autoPx, fuente:'auto', fecha:'' };
    if(manual) return { precio: manual, fuente:'manual', fecha: meta ? (meta.fechaPrecio || '') : '' };
    return null;
  }

  // Valúa todas las posiciones abiertas. Es la única fuente de números de la cartera:
  // la usan la pantalla de Acciones, el Patrimonio, las alertas y la foto diaria.
  function calcularCartera(){
    const tenencias = agruparTenencias();
    const info = cclNowInfo();
    const rateNow = info.rate;
    const rateFor = rateLookupAcciones();
    const hoyMs = new Date(todayKey() + 'T00:00:00').getTime();
    const out = {
      posiciones: [], valorArs:0, valorUsd:0, invertidoArs:0, invertidoUsd:0,
      gananciaNoRealArs:0, gananciaNoRealUsd:0, baseConPrecioArs:0, baseConPrecioUsd:0,
      sinPrecio:0, rateNow, rateTipo: info.tipo, totalPesosEq:0,
    };

    tenencias.forEach(t => {
      ['ARS','USD'].forEach(moneda => {
        const b = t[moneda];
        if(b.cantidadActual <= 1e-9) return;
        const id = posId(t.empresa, moneda);
        const meta = metaDe(id);
        const precioInfo = resolverPrecio(b, meta);
        const conPrecio = !!precioInfo;
        const valorActual = conPrecio ? b.cantidadActual * precioInfo.precio : b.invertidoActual;
        const gananciaNoReal = conPrecio ? valorActual - b.invertidoActual : 0;
        const pctNoReal = (conPrecio && b.invertidoActual > 0) ? gananciaNoReal / b.invertidoActual : 0;

        // Fecha promedio de compra, ponderada por lo gastado en cada una
        let sumCosto = 0, sumMs = 0;
        b.compras.forEach(c => { sumCosto += c.costo; sumMs += c.costo * c.ms; });
        const msProm = sumCosto > 0 ? sumMs / sumCosto : hoyMs;
        const fechaProm = dateKeyDeMs(msProm);
        const dias = Math.max(0, Math.round((hoyMs - msProm) / 86400000));

        // Costo de lo que queda, expresado en la otra moneda al tipo de cambio de cada compra
        const frac = b.cantidadComprada > 0 ? b.cantidadActual / b.cantidadComprada : 0;
        let costoOtra = 0, okRate = true;
        b.compras.forEach(c => {
          const r = rateFor(c.fecha);
          if(!r){ okRate = false; return; }
          costoOtra += (moneda === 'ARS' ? c.costo / r : c.costo * r);
        });
        costoOtra *= frac;

        let rendUsd = null, rendArs = null;
        if(conPrecio && okRate && rateNow && costoOtra > 0){
          if(moneda === 'ARS'){
            rendUsd = (valorActual / rateNow) / costoOtra - 1;
            rendArs = pctNoReal;
          }else{
            rendArs = (valorActual * rateNow) / costoOtra - 1;
            rendUsd = pctNoReal;
          }
        }
        const infl = inflacionDesde(fechaProm);
        const rendReal = (rendArs != null && infl != null) ? (1 + rendArs) / (1 + infl) - 1 : null;
        const tea = (conPrecio && dias >= 1 && b.invertidoActual > 0) ? Math.pow(1 + pctNoReal, 365 / dias) - 1 : null;
        const valorPesosEq = moneda === 'USD' ? (rateNow ? valorActual * rateNow : null) : valorActual;

        out.posiciones.push({
          id, empresa: t.empresa, moneda, ticker: b.ticker, instrumento: b.instrumento,
          cantidad: b.cantidadActual, precioProm: b.precioProm,
          precio: conPrecio ? precioInfo.precio : null,
          fuente: conPrecio ? precioInfo.fuente : null,
          fechaPrecio: conPrecio ? precioInfo.fecha : '',
          conPrecio, valorActual, invertidoActual: b.invertidoActual,
          gananciaNoReal, pctNoReal, valorPesosEq,
          fechaProm, dias, rendUsd, rendArs, infl, rendReal, tea,
          gananciaRealizada: b.ganancia, hayVentas: b.cantidadVendida > 0, meta,
        });

        if(moneda === 'USD'){
          out.valorUsd += valorActual; out.invertidoUsd += b.invertidoActual;
          if(conPrecio){ out.gananciaNoRealUsd += gananciaNoReal; out.baseConPrecioUsd += b.invertidoActual; }
        }else{
          out.valorArs += valorActual; out.invertidoArs += b.invertidoActual;
          if(conPrecio){ out.gananciaNoRealArs += gananciaNoReal; out.baseConPrecioArs += b.invertidoActual; }
        }
        if(!conPrecio) out.sinPrecio++;
        if(valorPesosEq != null) out.totalPesosEq += valorPesosEq;
      });
    });

    out.posiciones.sort((a,b) => (b.valorPesosEq || 0) - (a.valorPesosEq || 0));
    return out;
  }

  // ----- cotizaciones automáticas -----

  async function fetchPreciosAuto(){
    accionesAuto.intentado = true;
    try{
      const [stRes, ceRes] = await Promise.all([fetch(DATA912_STOCKS_URL), fetch(DATA912_CEDEARS_URL)]);
      const map = {};
      const cargar = async (res) => {
        if(!res.ok) return;
        const arr = await res.json();
        if(!Array.isArray(arr)) return;
        arr.forEach(r => {
          const px = r.c > 0 ? r.c : (r.px_bid > 0 ? r.px_bid : 0);
          if(r.symbol && px > 0) map[String(r.symbol).toUpperCase()] = px;
        });
      };
      await cargar(stRes);
      await cargar(ceRes);
      if(Object.keys(map).length === 0) throw new Error('Cotizaciones vacías');
      accionesAuto = { map, ts: Date.now(), error:false, intentado:true };
    }catch(e){
      // Si falla, se conservan los últimos precios que habían llegado (si los hubo)
      accionesAuto = { map: accionesAuto.map || {}, ts: accionesAuto.ts, error:true, intentado:true };
      console.error('No se pudieron cargar las cotizaciones automáticas', e);
    }
  }

  async function fetchCclHist(){
    try{
      const res = await fetch(CCL_HIST_URL);
      if(!res.ok) throw new Error('Respuesta no válida del histórico del CCL');
      const data = await res.json();
      if(!Array.isArray(data) || !data.length) throw new Error('Histórico del CCL vacío');
      data.sort((a,b) => a.fecha.localeCompare(b.fecha));
      cclHistData = data;
      cclLookup = buildRateLookupFromArray(data);
    }catch(e){
      console.error('No se pudo cargar el histórico del CCL (se usa el blue)', e);
    }
  }

  async function fetchCclLive(){
    try{
      const res = await fetch(LIVE_CCL_URL);
      if(!res.ok) throw new Error('Respuesta no válida del CCL en vivo');
      const data = await res.json();
      if(data && data.venta) liveCcl = data;
    }catch(e){
      console.error('No se pudo cargar el CCL en vivo (se usa el blue)', e);
    }
  }

  async function fetchInflacion(){
    try{
      const res = await fetch(INFLACION_URL);
      if(!res.ok) throw new Error('Respuesta no válida de inflación');
      const data = await res.json();
      if(Array.isArray(data) && data.length){
        inflacionData = data.slice().sort((a,b) => (a.fecha || '').localeCompare(b.fecha || ''));
      }
    }catch(e){
      console.error('No se pudo cargar la inflación', e);
    }
  }

  async function fetchAccionesExtras(){
    await Promise.allSettled([fetchPreciosAuto(), fetchCclHist(), fetchCclLive(), fetchInflacion()]);
    renderAcciones();
    renderPatrimonio();
    checkAccionesAlertas();
    guardarSnapshotCartera();
  }

  // ----- foto diaria de la cartera (para el gráfico de evolución) -----

  function guardarSnapshotCartera(){
    const c = calcularCartera();
    if(!c.posiciones.length || c.sinPrecio > 0 || !c.rateNow) return;
    const rate = c.rateNow;
    const valorTotalArs = c.valorArs + c.valorUsd * rate;
    const payload = {
      fecha: todayKey(),
      valorArs: redondear2(c.valorArs), valorUsd: redondear2(c.valorUsd),
      invertidoArs: redondear2(c.invertidoArs), invertidoUsd: redondear2(c.invertidoUsd),
      ccl: redondear2(rate),
      valorTotalArs: redondear2(valorTotalArs),
      valorTotalUsd: redondear2(valorTotalArs / rate),
      invertidoTotalArs: redondear2(c.invertidoArs + c.invertidoUsd * rate),
      posiciones: c.posiciones.reduce((o,p) => { o[p.id] = redondear2(p.valorPesosEq != null ? p.valorPesosEq : 0); return o; }, {}),
    };
    const json = JSON.stringify(payload);
    if(json === ultimoSnapshotJson) return;
    ultimoSnapshotJson = json;
    snapshotsRef.doc(payload.fecha)
      .set(Object.assign({}, payload, { updatedAt: firebase.firestore.FieldValue.serverTimestamp() }), { merge:true })
      .catch((e) => console.error('No se pudo guardar la foto diaria de la cartera', e));
  }

  function initSnapshotsSync(){
    snapshotsRef.onSnapshot((snapshot) => {
      allSnapshots = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
        .sort((a,b) => (a.fecha || a.id).localeCompare(b.fecha || b.id));
      renderAccionesEvolucion();
      renderAccionesPosiciones();
      renderAhorrosChart();
    }, (err) => console.error('Error sincronizando la evolución de la cartera', err));
  }

  // ----- alertas -----

  function checkAccionesAlertas(){
    if(!alertasListas) return;
    const c = calcularCartera();
    const hoyKey = todayKey();
    c.posiciones.forEach(p => {
      if(!p.conPrecio || !p.meta) return;
      const m = p.meta;
      const caida = parseFloat(m.alertaCaidaPct);
      const suba = parseFloat(m.alertaSubaPct);
      const objetivo = parseFloat(m.precioObjetivo);
      const nombre = p.empresa + ' (' + p.moneda + ')';
      const pct = p.pctNoReal * 100;
      const disparar = (tipo, titulo, msg) => {
        const dedupeKey = 'accion_' + p.id + '_' + tipo + '_' + hoyKey;
        if(avisosAccionesEnviados.has(dedupeKey)) return;
        if(allAlertas.some(a => a.dedupeKey === dedupeKey)){ avisosAccionesEnviados.add(dedupeKey); return; }
        avisosAccionesEnviados.add(dedupeKey);
        notify(titulo, msg, dedupeKey);
      };
      if(caida > 0 && pct <= -caida){
        disparar('caida', 'Posición en baja', nombre + ' está ' + Math.abs(pct).toFixed(1) + '% por debajo de tu precio promedio de compra.');
      }
      if(suba > 0 && pct >= suba){
        disparar('suba', 'Posición en alza', nombre + ' está ' + pct.toFixed(1) + '% por encima de tu precio promedio de compra.');
      }
      if(objetivo > 0 && p.precio >= objetivo){
        disparar('objetivo', 'Precio objetivo alcanzado', nombre + ' llegó a ' + fmtPrecio(p.precio, p.moneda) + ' (objetivo ' + fmtPrecio(objetivo, p.moneda) + ').');
      }
    });
  }

  // ----- render -----

  function setResultado(el, valor, moneda, base){
    if(!el) return;
    const pct = base > 0 ? valor / base : null;
    el.className = valor >= 0 ? 'ing' : 'egr';
    el.textContent = (valor >= 0 ? '+' : '−') + fmtMoneda(Math.abs(valor), moneda) + (pct != null ? ' (' + pctTxt(pct) + ')' : '');
  }

  function setTxt(id, txt){
    const el = document.getElementById(id);
    if(el) el.textContent = txt;
  }

  function textoEstadoCotizaciones(c){
    const partes = [];
    if(accionesAuto.ts){
      const hora = new Date(accionesAuto.ts).toLocaleTimeString('es-AR', { hour:'2-digit', minute:'2-digit' });
      partes.push('Cotizaciones automáticas (data912, con unas 2 hs de demora): actualizadas ' + hora + (accionesAuto.error ? ', pero el último intento falló' : ''));
    }else if(accionesAuto.intentado && accionesAuto.error){
      partes.push('No se pudieron cargar las cotizaciones automáticas. Cargá el precio a mano en cada posición ("Precio / alertas").');
    }else{
      partes.push('Cargando cotizaciones…');
    }
    if(c.rateNow) partes.push('Dólar de referencia: ' + fmt(c.rateNow) + ' (' + c.rateTipo + ')');
    if(c.sinPrecio > 0) partes.push(c.sinPrecio === 1 ? '1 posición sin precio (se cuenta a costo)' : c.sinPrecio + ' posiciones sin precio (se cuentan a costo)');
    return partes.join(' · ');
  }

  function renderAccionesResumen(c){
    setTxt('accValorArs', fmt(c.valorArs));
    setTxt('accInvArs', fmt(c.invertidoArs));
    setResultado(document.getElementById('accResArs'), c.gananciaNoRealArs, 'ARS', c.baseConPrecioArs);
    setTxt('accValorUsd', fmtUsd(c.valorUsd));
    setTxt('accInvUsd', fmtUsd(c.invertidoUsd));
    setResultado(document.getElementById('accResUsd'), c.gananciaNoRealUsd, 'USD', c.baseConPrecioUsd);
    setTxt('accValorArsEquiv', c.rateNow ? '≈ ' + fmtUsd(c.valorArs / c.rateNow) : '');
    setTxt('accValorUsdEquiv', c.rateNow ? '≈ ' + fmt(c.valorUsd * c.rateNow) : '');

    const totalEl = document.getElementById('accTotalLinea');
    if(totalEl){
      if(c.rateNow && c.posiciones.length){
        const total = c.valorArs + c.valorUsd * c.rateNow;
        const base = c.invertidoArs + c.invertidoUsd * c.rateNow;
        totalEl.textContent = 'Total cartera (pesos + dólares al ' + c.rateTipo.split(',')[0] + ' ' + fmt(c.rateNow) + '): ' + fmt(total)
          + ' · Invertido: ' + fmt(base);
      }else{
        totalEl.textContent = '';
      }
    }
    setTxt('accCotizStatus', textoEstadoCotizaciones(c));
  }

  function renderAccionesChart(c){
    const canvas = document.getElementById('accionesChart');
    if(!canvas) return;
    const wrap = canvas.closest('.acciones-chart-wrap');
    const totalEl = document.getElementById('accionesInvertidoTotal');
    const gananciaEl = document.getElementById('accionesGananciaRealizada');
    const legendEl = document.getElementById('accionesLegend');
    const todas = agruparTenencias();

    // "Invertido" y "Ganancia realizada" se calculan con todas las empresas,
    // incluidas las vendidas por completo.
    if(totalEl){
      const invArs = todas.reduce((s,t) => s + t.ARS.invertidoActual, 0);
      const invUsd = todas.reduce((s,t) => s + t.USD.invertidoActual, 0);
      const partes = [];
      if(invArs) partes.push(fmt(invArs));
      if(invUsd) partes.push(fmtUsd(invUsd));
      totalEl.textContent = todas.length ? ('Invertido total (a precio de compra, con comisiones): ' + (partes.length ? partes.join(' + ') : fmt(0))) : '';
    }
    if(gananciaEl){
      const hayVentas = todas.some(t => t.ARS.cantidadVendida > 0 || t.USD.cantidadVendida > 0);
      if(hayVentas){
        const gArs = todas.reduce((s,t) => s + t.gananciaTotalArs, 0);
        const gUsd = todas.reduce((s,t) => s + t.gananciaTotalUsd, 0);
        const partesG = [];
        if(gArs) partesG.push((gArs >= 0 ? '+' : '−') + fmt(Math.abs(gArs)));
        if(gUsd) partesG.push((gUsd >= 0 ? '+' : '−') + fmtUsd(Math.abs(gUsd)));
        gananciaEl.textContent = 'Ganancia realizada (vendido, neta de comisiones): ' + (partesG.length ? partesG.join(' + ') : fmt(0));
      }else{
        gananciaEl.textContent = '';
      }
    }

    // La torta se arma por valor de mercado (en pesos), no por cantidad de acciones
    const porEmpresa = {};
    c.posiciones.forEach(p => {
      if(p.valorPesosEq == null || p.valorPesosEq <= 0) return;
      porEmpresa[p.empresa] = (porEmpresa[p.empresa] || 0) + p.valorPesosEq;
    });
    const items = Object.keys(porEmpresa).map(e => ({ empresa: e, valor: porEmpresa[e] })).sort((a,b) => b.valor - a.valor);

    if(items.length === 0){
      if(accionesChart){ accionesChart.destroy(); accionesChart = null; }
      if(wrap) wrap.setAttribute('data-empty','true');
      if(legendEl) legendEl.innerHTML = '';
      return;
    }
    if(wrap) wrap.removeAttribute('data-empty');

    const total = items.reduce((s,i) => s + i.valor, 0);
    const colores = items.map((it,i) => colorParaEmpresa(it.empresa, i));

    if(accionesChart) accionesChart.destroy();
    accionesChart = new Chart(canvas, {
      type:'pie',
      data:{
        labels: items.map(it => it.empresa),
        datasets:[{
          data: items.map(it => it.valor),
          backgroundColor: colores,
          borderColor: '#1c2028',
          borderWidth: 2,
        }],
      },
      options:{
        responsive:true,
        maintainAspectRatio:false,
        plugins:{
          legend:{ display:false },
          tooltip:{
            callbacks:{
              label:(ctx)=>{
                const pct = total ? (ctx.parsed / total * 100) : 0;
                return ctx.label + ': ' + fmt(ctx.parsed) + ' (' + pct.toFixed(1) + '%)';
              },
            },
          },
        },
      },
    });

    if(legendEl){
      legendEl.innerHTML = items.map((it,i) => {
        const pct = total ? (it.valor / total * 100) : 0;
        return '<span><span class="dot" style="background:'+colores[i]+'"></span>'+esc(it.empresa)+' · '+pct.toFixed(1)+'% · '+fmt(it.valor)+'</span>';
      }).join('');
    }
  }

  // Una línea por posición (empresa + moneda): valor de mercado (fotos diarias) o lo invertido
  // acumulado (reconstruido con tus compras y ventas). Todo expresado en pesos.
  function renderAccionesPosiciones(c){
    const canvas = document.getElementById('accionesPosChart');
    if(!canvas) return;
    c = c || calcularCartera();
    const legendEl = document.getElementById('accionesPosLegend');
    const noteEl = document.getElementById('accionesPosNote');
    if(accionesPosChart){ accionesPosChart.destroy(); accionesPosChart = null; }
    const pos = c.posiciones;
    if(!pos.length){
      if(legendEl) legendEl.innerHTML = '';
      if(noteEl) noteEl.textContent = 'Todavía no cargaste acciones.';
      return;
    }
    const rateFor = rateLookupAcciones();
    const hoy = todayKey();
    const modo = accionesPosModo;
    const empConAmbas = {};
    pos.forEach(p => { empConAmbas[p.empresa] = (empConAmbas[p.empresa] || 0) + 1; });
    const nombre = (p) => p.empresa + (empConAmbas[p.empresa] > 1 ? (p.moneda === 'USD' ? ' (US$)' : ' ($)') : '');

    // Eventos por posición, de lo más viejo a lo más nuevo (compras antes que ventas el mismo día)
    const eventos = {};
    allAcciones.forEach(a => {
      const id = posId(a.empresa, a.moneda);
      (eventos[id] = eventos[id] || []).push(a);
    });
    Object.keys(eventos).forEach(id => eventos[id].sort((x,y) => {
      const f = (x.fecha || '').localeCompare(y.fecha || '');
      if(f) return f;
      return (esVenta(x) ? 1 : 0) - (esVenta(y) ? 1 : 0);
    }));

    const fechasSet = {};
    pos.forEach(p => (eventos[p.id] || []).forEach(a => { if(a.fecha) fechasSet[a.fecha] = true; }));
    allSnapshots.forEach(sn => { fechasSet[sn.fecha || sn.id] = true; });
    fechasSet[hoy] = true;
    const fechas = Object.keys(fechasSet).sort();

    const datasets = pos.map(p => {
      const evs = eventos[p.id] || [];
      let i = 0, qty = 0, costo = 0, snapIdx = 0, ultimoSnap = null;
      const data = [], cants = [];
      fechas.forEach(f => {
        while(i < evs.length && (evs[i].fecha || '') <= f){
          const a = evs[i], com = Number(a.comision) || 0;
          if(esVenta(a)){
            const prom = qty > 0 ? costo / qty : 0;
            qty = Math.max(0, qty - a.cantidad);
            costo = Math.max(0, costo - prom * a.cantidad);
          }else{
            qty += a.cantidad; costo += a.cantidad * a.precio + com;
          }
          i++;
        }
        cants.push(qty);
        if(modo === 'invertido'){
          const r = p.moneda === 'USD' ? (rateFor(f) || c.rateNow || 0) : 1;
          data.push(qty > 1e-9 ? costo * r : null);
        }else{
          while(snapIdx < allSnapshots.length && (allSnapshots[snapIdx].fecha || allSnapshots[snapIdx].id) <= f){
            ultimoSnap = allSnapshots[snapIdx]; snapIdx++;
          }
          let v = null;
          if(f === hoy) v = p.valorPesosEq;
          else if(ultimoSnap && ultimoSnap.posiciones && ultimoSnap.posiciones[p.id] != null && qty > 1e-9) v = ultimoSnap.posiciones[p.id];
          data.push(v);
        }
      });
      const color = colorParaEmpresa(p.empresa, 0);
      return {
        label: nombre(p), data, cants, borderColor: color, backgroundColor: color,
        borderWidth:2, pointRadius: fechas.length < 15 ? 4 : 2, pointHoverRadius:5,
        tension:0.2, fill:false, spanGaps:true,
        borderDash: p.moneda === 'USD' ? [6,4] : [],
      };
    });

    if(legendEl){
      legendEl.innerHTML = datasets.map(d => '<span><span class="dot" style="background:'+d.borderColor+'"></span>'+esc(d.label)+'</span>').join('');
    }
    if(noteEl){
      const conSnap = allSnapshots.length;
      noteEl.textContent = modo === 'valor'
        ? 'Valor en pesos de cada posición (las de dólares, al CCL del día; van punteadas). Arranca cuando se guardó la primera foto diaria y se completa con el uso' + (conSnap ? ' (' + conSnap + ' foto' + (conSnap === 1 ? '' : 's') + ' hasta ahora).' : '.') + ' Al pasar el dedo o el mouse ves la cantidad acumulada.'
        : 'Lo que fuiste poniendo en cada posición (a precio de compra, con comisiones), reconstruido desde tus compras y ventas. Las de dólares se pasan a pesos al CCL de cada fecha.';
    }

    accionesPosChart = new Chart(canvas, {
      type:'line',
      data:{ labels: fechas.map(f => f.slice(5)), datasets },
      options:{
        responsive:true,
        maintainAspectRatio:false,
        interaction:{ mode:'index', intersect:false },
        plugins:{
          legend:{ display:false },
          tooltip:{
            mode:'index', intersect:false,
            callbacks:{
              label:(ctx)=>{
                const v = ctx.parsed.y;
                const cant = ctx.dataset.cants[ctx.dataIndex];
                return ctx.dataset.label + ': ' + (v == null ? '—' : fmt(v)) + (cant > 0 ? ' · ' + fmtCant(cant) + ' acumuladas' : '');
              },
            },
          },
        },
        scales:{
          x:{ ticks:{ color:'#9a9689', maxRotation:0, autoSkip:true, maxTicksLimit:8 }, grid:{ display:false } },
          y:{ ticks:{ color:'#9a9689' }, grid:{ color:'#2a2f3a' } },
        },
      },
    });
  }

  function initAccionesPosToggle(){
    const toggle = document.getElementById('accPosModoToggle');
    if(!toggle) return;
    toggle.addEventListener('click', (ev)=>{
      const btn = ev.target.closest('button[data-modo]');
      if(!btn) return;
      toggle.querySelectorAll('button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      accionesPosModo = btn.dataset.modo === 'invertido' ? 'invertido' : 'valor';
      renderAccionesPosiciones();
    });
  }

  function renderAccionesEvolucion(){
    const canvas = document.getElementById('accionesEvolucionChart');
    if(!canvas) return;
    const noteEl = document.getElementById('accionesEvolucionNote');
    const snaps = allSnapshots;
    if(accionesEvolucionChart){ accionesEvolucionChart.destroy(); accionesEvolucionChart = null; }
    if(noteEl){
      const faltan = calcularCartera().sinPrecio;
      let nota = '';
      if(snaps.length === 0){
        nota = 'Todavía no hay datos. Se guarda una foto del valor de tu cartera por cada día que abrís la app con todas las posiciones valuadas.';
      }else if(snaps.length < 5){
        nota = 'Llevás ' + snaps.length + ' día' + (snaps.length === 1 ? '' : 's') + ' registrado' + (snaps.length === 1 ? '' : 's') + '. El gráfico se va completando con el uso: no es un historial ya cargado.';
      }
      if(faltan > 0){
        nota += (nota ? ' ' : '') + 'Hoy no se guarda la foto porque ' + (faltan === 1 ? '1 posición no tiene precio' : faltan + ' posiciones no tienen precio') + ': cargalo en "Precio / alertas" de cada una.';
      }
      noteEl.textContent = nota;
    }
    if(snaps.length === 0) return;

    accionesEvolucionChart = new Chart(canvas, {
      type:'line',
      data:{
        labels: snaps.map(s => (s.fecha || s.id).slice(5)),
        datasets:[
          {
            label:'Valor (pesos)',
            data: snaps.map(s => s.valorTotalArs),
            borderColor:'#d9a441', backgroundColor:'rgba(217,164,65,0.08)',
            borderWidth:2, pointRadius: snaps.length < 15 ? 4 : 0, pointBackgroundColor:'#d9a441',
            tension:0.25, fill:true, yAxisID:'y',
          },
          {
            label:'Invertido (pesos)',
            data: snaps.map(s => s.invertidoTotalArs),
            borderColor:'#9a9689', borderWidth:2, borderDash:[6,4],
            pointRadius:0, tension:0.25, fill:false, yAxisID:'y',
          },
          {
            label:'Valor (US$ al CCL)',
            data: snaps.map(s => s.valorTotalUsd),
            borderColor:'#3fb897', backgroundColor:'rgba(63,184,151,0.08)',
            borderWidth:2, pointRadius: snaps.length < 15 ? 4 : 0, pointBackgroundColor:'#3fb897',
            tension:0.25, fill:false, yAxisID:'y1',
          },
        ],
      },
      options:{
        responsive:true,
        maintainAspectRatio:false,
        interaction:{ mode:'index', intersect:false },
        plugins:{
          legend:{ display:false },
          tooltip:{
            mode:'index', intersect:false,
            callbacks:{
              label:(ctx)=>{
                const v = ctx.parsed.y;
                const esUsd = ctx.dataset.label.indexOf('US$') !== -1;
                return ctx.dataset.label + ': ' + (v == null ? '—' : (esUsd ? fmtUsd(v) : fmt(v)));
              },
            },
          },
        },
        scales:{
          x:{ ticks:{ color:'#9a9689', maxRotation:0, autoSkip:true, maxTicksLimit:8 }, grid:{ display:false } },
          y:{ position:'left', ticks:{ color:'#d9a441' }, grid:{ color:'#2a2f3a' } },
          y1:{ position:'right', ticks:{ color:'#3fb897' }, grid:{ display:false } },
        },
      },
    });
  }

  function fuenteTexto(p){
    if(p.fuente === 'auto') return 'cotización automática';
    return 'cargado a mano' + (p.fechaPrecio ? ' el ' + esc(p.fechaPrecio) : '');
  }

  function filaPosicionAbierta(p, c){
    const pct = (c.totalPesosEq > 0 && p.valorPesosEq != null) ? (p.valorPesosEq / c.totalPesosEq * 100) : null;
    const unidad = p.instrumento === 'fondo' ? 'cuotapartes' : 'unid.';
    const lineas = [];

    lineas.push(fmtCant(p.cantidad) + ' ' + unidad + (pct != null ? ' · ' + pct.toFixed(1) + '% de la cartera' : '')
      + ' · Promedio de compra: <b>' + fmtPrecio(p.precioProm, p.moneda) + '</b>');

    if(p.conPrecio){
      lineas.push('Precio actual: <b>' + fmtPrecio(p.precio, p.moneda) + '</b> (' + fuenteTexto(p) + ') · Valor: <b>' + fmtMoneda(p.valorActual, p.moneda) + '</b>');
      let res = 'Resultado no realizado: ' + colorMonto(p.gananciaNoReal, p.moneda) + ' (' + colorPct(p.pctNoReal) + ')';
      if(p.hayVentas) res += ' · Realizado: ' + colorMonto(p.gananciaRealizada, p.moneda);
      lineas.push(res);
    }else{
      lineas.push('Sin precio: tocá "Precio / alertas" para cargarlo (mientras tanto se cuenta a costo: ' + fmtMoneda(p.invertidoActual, p.moneda) + ')');
    }

    if(p.rendUsd != null && p.rendArs != null){
      let t = 'Desde la compra · en dólares: ' + colorPct(p.rendUsd) + ' · en pesos: ' + colorPct(p.rendArs);
      if(p.infl != null){
        t += ' · inflación: ' + pctTxt(p.infl);
        if(p.rendReal != null) t += ' → real: ' + colorPct(p.rendReal);
      }
      lineas.push(t);
    }

    if(p.instrumento === 'fondo' && p.tea != null){
      const meta = accionesSettings.metaAnual;
      let t = 'Rendimiento anualizado: <b>' + pctTxt(p.tea) + '</b>';
      if(meta > 0) t += ' · meta ' + meta + '%: ' + ((p.tea * 100) >= meta ? '<span class="pos-up">la alcanza</span>' : '<span class="pos-down">por debajo</span>');
      if(p.dias < 30) t += ' · período corto, tomalo con cuidado';
      lineas.push(t);
    }

    lineas.push('Compra promedio: ' + esc(p.fechaProm) + ' (hace ' + p.dias + ' día' + (p.dias === 1 ? '' : 's') + ')');

    return '<div class="gasto-item posicion ' + (p.conPrecio && p.pctNoReal < 0 ? 'egreso' : 'ingreso') + '">'
      + '<div class="gasto-item-info pos-info">'
      +   '<span class="gasto-item-desc">' + esc(p.empresa)
      +     ' <span class="gasto-item-moneda">' + p.moneda + '</span>'
      +     ' <span class="gasto-item-moneda tipo">' + esc(INSTRUMENTO_LABEL[p.instrumento] || p.instrumento) + (p.ticker && p.instrumento !== 'fondo' ? ' · ' + esc(p.ticker) : '') + '</span></span>'
      +   lineas.map(l => '<span class="pos-line">' + l + '</span>').join('')
      + '</div>'
      + '<div class="gasto-item-actions pos-actions">'
      +   '<button type="button" class="ghost vender-accion-btn" data-empresa="' + esc(p.empresa) + '" data-moneda="' + p.moneda + '">Vender</button>'
      +   '<button type="button" class="ghost pos-edit-btn" data-empresa="' + esc(p.empresa) + '" data-moneda="' + p.moneda + '">Precio / alertas</button>'
      + '</div>'
      + '</div>';
  }

  function filaPosicionCerrada(empresa, moneda, b){
    const g = b.ganancia;
    return '<div class="gasto-item posicion egreso">'
      + '<div class="gasto-item-info pos-info">'
      +   '<span class="gasto-item-desc">' + esc(empresa) + ' <span class="gasto-item-moneda">' + moneda + '</span></span>'
      +   '<span class="pos-line">Posición cerrada (vendida por completo) · Ganancia realizada: ' + colorMonto(g, moneda) + '</span>'
      + '</div>'
      + '</div>';
  }

  function renderAccionesTenencias(c){
    const listEl = document.getElementById('accionesTenenciasList');
    if(!listEl) return;
    const filas = c.posiciones.map(p => filaPosicionAbierta(p, c));
    agruparTenencias().forEach(t => {
      ['ARS','USD'].forEach(moneda => {
        const b = t[moneda];
        if(b.cantidadActual <= 1e-9 && b.cantidadVendida > 0) filas.push(filaPosicionCerrada(t.empresa, moneda, b));
      });
    });
    listEl.innerHTML = filas.length ? filas.join('') : '<p class="log-empty">Todavía no cargaste acciones.</p>';
  }

  function renderAccionesMovimientos(){
    const listEl = document.getElementById('accionesList');
    if(!listEl) return;
    const compras = allAcciones.filter(a => !esVenta(a));
    renderPaginado('accionesList', compras, (a)=>{
      const comision = Number(a.comision) || 0;
      const montoFmt = fmtPrecio(a.precio, a.moneda);
      const totalFmt = fmtMoneda(a.precio * a.cantidad + comision, a.moneda);
      const tipo = a.instrumento ? (' <span class="gasto-item-moneda tipo">' + esc(INSTRUMENTO_LABEL[a.instrumento] || a.instrumento) + (a.ticker ? ' · ' + esc(a.ticker) : '') + '</span>') : '';
      return '<div class="gasto-item ingreso" data-id="'+a.id+'">'
        + '<div class="gasto-item-info">'
        +   '<span class="gasto-item-desc">'+esc(a.empresa)+' <span class="gasto-item-moneda">'+a.moneda+'</span>'+tipo+'</span>'
        +   '<span class="gasto-item-date">'+esc(a.fecha)+' · '+fmtCant(a.cantidad)+' a '+montoFmt+(comision ? ' + comisión '+fmtMoneda(comision, a.moneda) : '')+' · Total '+totalFmt+(a.movCompraId ? ' · descontado de Ahorros' : '')+'</span>'
        + '</div>'
        + '<div class="gasto-item-actions">'
        +   '<button class="gasto-delete" data-id="'+a.id+'" aria-label="Eliminar compra">✕</button>'
        + '</div>'
        + '</div>';
    }, '<p class="log-empty">Todavía no cargaste compras de acciones.</p>');
  }
  listRenderers['accionesList'] = renderAccionesMovimientos;

  function renderAccionesVentas(){
    const listEl = document.getElementById('accionesVentasList');
    if(!listEl) return;
    const ventas = allAcciones.filter(a => esVenta(a));
    const tenencias = agruparTenencias();
    renderPaginado('accionesVentasList', ventas, (a)=>{
      const t = tenencias.find(x => x.empresa === a.empresa);
      const precioProm = t ? t[a.moneda === 'USD' ? 'USD' : 'ARS'].precioProm : 0;
      const comision = Number(a.comision) || 0;
      const neto = a.precio * a.cantidad - comision;
      const ganancia = neto - precioProm * a.cantidad;
      const montoFmt = fmtPrecio(a.precio, a.moneda);
      const netoFmt = fmtMoneda(neto, a.moneda);
      const gananciaFmt = fmtMoneda(Math.abs(ganancia), a.moneda);
      const sign = ganancia >= 0 ? '+' : '−';
      return '<div class="gasto-item '+(ganancia>=0?'ingreso':'egreso')+'" data-id="'+a.id+'">'
        + '<div class="gasto-item-info">'
        +   '<span class="gasto-item-desc">'+esc(a.empresa)+' <span class="gasto-item-moneda">'+a.moneda+'</span></span>'
        +   '<span class="gasto-item-date">'+esc(a.fecha)+' · '+fmtCant(a.cantidad)+' a '+montoFmt+(comision ? ' − comisión '+fmtMoneda(comision, a.moneda) : '')+' · Neto '+netoFmt+(a.movVentaId ? ' · acreditado en Ahorros' : '')+'</span>'
        + '</div>'
        + '<div class="gasto-item-actions">'
        +   '<span class="gasto-item-amount">'+sign+' '+gananciaFmt+'</span>'
        +   '<button class="gasto-delete" data-id="'+a.id+'" aria-label="Eliminar venta">✕</button>'
        + '</div>'
        + '</div>';
    }, '<p class="log-empty">Todavía no vendiste acciones.</p>');
  }
  listRenderers['accionesVentasList'] = renderAccionesVentas;

  function renderAcciones(){
    const c = calcularCartera();
    renderAccionesResumen(c);
    renderAccionesChart(c);
    renderAccionesTenencias(c);
    renderAccionesMovimientos();
    renderAccionesVentas();
    renderAccionesEvolucion();
    renderAccionesPosiciones(c);
  }

  // ----- sincronización con Firebase -----

  function reaccionarACambioDeCartera(){
    renderAcciones();
    renderPatrimonio();
    checkAccionesAlertas();
    guardarSnapshotCartera();
  }

  function initAccionesSync(){
    accionesRef.onSnapshot((snapshot)=>{
      const items = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      allAcciones = ordenarAcciones(items);
      reaccionarACambioDeCartera();
    }, (err)=> console.error('Error sincronizando acciones', err));
  }

  function initPreciosSync(){
    preciosRef.onSnapshot((snapshot)=>{
      allPreciosMeta = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      reaccionarACambioDeCartera();
    }, (err)=> console.error('Error sincronizando precios de acciones', err));
  }

  function initAccionesSettingsSync(){
    const input = document.getElementById('accMetaAnual');
    const saveBtn = document.getElementById('accSaveMeta');
    if(input) input.value = accionesSettings.metaAnual;
    accionesSettingsRef.onSnapshot((doc)=>{
      if(doc.exists){
        const d = doc.data();
        if(typeof d.metaAnual === 'number') accionesSettings.metaAnual = d.metaAnual;
      }
      if(input && document.activeElement !== input) input.value = accionesSettings.metaAnual;
      renderAcciones();
    }, (err)=> console.error('Error sincronizando la meta de rendimiento', err));
    if(saveBtn){
      saveBtn.addEventListener('click', ()=>{
        const v = parseFloat(input.value);
        if(isNaN(v) || v < 0) return;
        accionesSettingsRef.set({ metaAnual: v }, { merge:true })
          .then(()=>{
            const original = saveBtn.textContent;
            saveBtn.textContent = 'Guardado';
            setTimeout(()=>{ saveBtn.textContent = original; }, 1500);
          })
          .catch((e)=> console.error('No se pudo guardar la meta', e));
      });
    }
  }

  function initAccionesExtrasUi(){
    const btn = document.getElementById('accRefreshBtn');
    if(!btn) return;
    btn.addEventListener('click', async ()=>{
      btn.disabled = true;
      const original = btn.textContent;
      btn.textContent = 'Actualizando…';
      try{ await fetchAccionesExtras(); }
      finally{ btn.disabled = false; btn.textContent = original; }
    });
  }

  // ----- formulario de compra -----

  function initAccionesForm(){
    const form = document.getElementById('accionForm');
    if(!form) return;
    const empresaInput = document.getElementById('accionEmpresa');
    const tickerInput = document.getElementById('accionTicker');
    const instrumentoSel = document.getElementById('accionInstrumento');
    const cantidadInput = document.getElementById('accionCantidad');
    const precioInput = document.getElementById('accionPrecio');
    const comisionInput = document.getElementById('accionComision');
    const fechaInput = document.getElementById('accionFecha');
    const descontarChk = document.getElementById('accionDescontar');
    const monedaToggle = document.getElementById('accionMonedaToggle');
    let monedaSeleccionada = 'ARS';

    fechaInput.value = todayKey();

    function actualizarPlaceholders(){
      const esFondo = instrumentoSel.value === 'fondo';
      cantidadInput.placeholder = esFondo ? 'Cantidad de cuotapartes' : 'Cantidad';
      precioInput.placeholder = (esFondo ? 'Valor de la cuotaparte en ' : 'Precio por unidad en ') + monedaSeleccionada;
      tickerInput.disabled = esFondo;
      if(esFondo) tickerInput.value = '';
    }
    actualizarPlaceholders();
    instrumentoSel.addEventListener('change', actualizarPlaceholders);

    // El nombre se guarda siempre en mayúsculas, para que no queden tenencias
    // separadas por escribir "ypf" una vez y "YPF" otra.
    [empresaInput, tickerInput].forEach(inp => {
      inp.addEventListener('input', ()=>{
        const pos = inp.selectionStart;
        inp.value = inp.value.toUpperCase();
        inp.setSelectionRange(pos, pos);
      });
    });

    monedaToggle.addEventListener('click', (ev)=>{
      const btn = ev.target.closest('.type-btn');
      if(!btn) return;
      monedaSeleccionada = btn.dataset.moneda;
      monedaToggle.querySelectorAll('.type-btn').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
      actualizarPlaceholders();
    });

    form.addEventListener('submit', async (ev)=>{
      ev.preventDefault();
      const empresa = empresaInput.value.trim().toUpperCase();
      const instrumento = instrumentoSel.value;
      const ticker = instrumento === 'fondo' ? '' : tickerInput.value.trim().toUpperCase();
      const cantidad = parseFloat(cantidadInput.value);
      const precio = parseFloat(precioInput.value);
      const comision = parseFloat(comisionInput.value) || 0;
      const fecha = fechaInput.value || todayKey();
      if(!empresa || !cantidad || cantidad <= 0 || !precio || precio <= 0 || comision < 0) return;

      try{
        const batch = db.batch();
        const accRef = accionesRef.doc();
        const data = {
          empresa, instrumento, ticker, cantidad, precio, comision,
          moneda: monedaSeleccionada, fecha, tipo:'compra',
          createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        };
        if(descontarChk.checked){
          const movRef = movimientosRef.doc();
          batch.set(movRef, {
            tipo:'egreso', moneda: monedaSeleccionada,
            desc:'Compra ' + (INSTRUMENTO_LABEL[instrumento] || '') + ': ' + empresa,
            monto: redondear2(cantidad * precio + comision), fecha, seccion:'ahorro',
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
          });
          data.movCompraId = movRef.id;
        }
        batch.set(accRef, data);
        await batch.commit();
      }catch(e){
        console.error('No se pudo guardar la compra de acciones', e);
        return;
      }

      form.reset();
      fechaInput.value = todayKey();
      monedaSeleccionada = 'ARS';
      monedaToggle.querySelectorAll('.type-btn').forEach(b=>b.classList.remove('active'));
      monedaToggle.querySelector('[data-moneda="ARS"]').classList.add('active');
      instrumentoSel.value = 'cedear';
      actualizarPlaceholders();
    });

    document.getElementById('accionesList').addEventListener('click', (ev)=>{
      const btn = ev.target.closest('.gasto-delete');
      if(!btn) return;
      const a = allAcciones.find(x => x.id === btn.dataset.id);
      const extra = (a && a.movCompraId) ? ' También se borra el egreso que se descontó de tus Ahorros.' : '';
      if(!window.confirm('¿Estás seguro que desea eliminar esta compra?' + extra)) return;
      const batch = db.batch();
      if(a && a.movCompraId) batch.delete(movimientosRef.doc(a.movCompraId));
      batch.delete(accionesRef.doc(btn.dataset.id));
      batch.commit().catch((e)=> console.error('No se pudo eliminar la compra', e));
    });

    document.getElementById('accionesVentasList').addEventListener('click', (ev)=>{
      const btn = ev.target.closest('.gasto-delete');
      if(!btn) return;
      const a = allAcciones.find(x => x.id === btn.dataset.id);
      const extra = (a && a.movVentaId) ? ' También se borra el ingreso que se acreditó en tus Ahorros.' : '';
      if(!window.confirm('¿Estás seguro que desea eliminar esta venta?' + extra)) return;
      const batch = db.batch();
      if(a && a.movVentaId) batch.delete(movimientosRef.doc(a.movVentaId));
      batch.delete(accionesRef.doc(btn.dataset.id));
      batch.commit().catch((e)=> console.error('No se pudo eliminar la venta', e));
    });
  }

  // ----- panel de venta -----

  function initVentaAccionPanel(){
    const tenenciasListEl = document.getElementById('accionesTenenciasList');
    const panel = document.getElementById('ventaAccionPanel');
    const panelNombre = document.getElementById('ventaAccionNombre');
    const cantidadInput = document.getElementById('ventaAccionCantidad');
    const precioInput = document.getElementById('ventaAccionPrecio');
    const comisionInput = document.getElementById('ventaAccionComision');
    const fechaInput = document.getElementById('ventaAccionFecha');
    const acreditarChk = document.getElementById('ventaAccionAcreditar');
    const confirmarBtn = document.getElementById('ventaAccionConfirmar');
    const cancelarBtn = document.getElementById('ventaAccionCancelar');
    if(!tenenciasListEl || !panel) return;
    let monedaSeleccionada = 'ARS';

    function cerrarPanel(){
      ventaAccionEmpresa = null;
      panel.setAttribute('hidden','');
    }

    function actualizarDisponible(){
      const tenencia = agruparTenencias().find(t => t.empresa === ventaAccionEmpresa);
      const disponible = tenencia ? tenencia[monedaSeleccionada].cantidadActual : 0;
      panelNombre.textContent = ventaAccionEmpresa + ' (' + (monedaSeleccionada === 'USD' ? 'dólares' : 'pesos') + ') · disponibles: ' + fmtCant(disponible);
      return disponible;
    }

    tenenciasListEl.addEventListener('click', (ev)=>{
      const btn = ev.target.closest('.vender-accion-btn');
      if(!btn) return;
      ventaAccionEmpresa = btn.dataset.empresa;
      // La moneda es la de la posición desde donde se tocó "Vender"
      monedaSeleccionada = btn.dataset.moneda === 'USD' ? 'USD' : 'ARS';
      cantidadInput.value = '';
      precioInput.value = '';
      comisionInput.value = '';
      acreditarChk.checked = false;
      fechaInput.value = todayKey();
      actualizarDisponible();
      panel.removeAttribute('hidden');
      cantidadInput.focus();
    });

    cancelarBtn.addEventListener('click', cerrarPanel);

    confirmarBtn.addEventListener('click', async ()=>{
      if(!ventaAccionEmpresa) return;
      const cantidad = parseFloat(cantidadInput.value);
      const precio = parseFloat(precioInput.value);
      const comision = parseFloat(comisionInput.value) || 0;
      const fecha = fechaInput.value || todayKey();
      const disponible = actualizarDisponible();
      if(!cantidad || cantidad <= 0){ alert('Ingresá una cantidad válida.'); return; }
      if(cantidad > disponible + 1e-9){ alert('No podés vender más de lo que tenés ('+fmtCant(disponible)+' disponibles en '+monedaSeleccionada+').'); return; }
      if(!precio || precio <= 0){ alert('Ingresá un precio de venta válido.'); return; }
      if(comision < 0){ alert('La comisión no puede ser negativa.'); return; }

      try{
        const batch = db.batch();
        const accRef = accionesRef.doc();
        const tenencia = agruparTenencias().find(t => t.empresa === ventaAccionEmpresa);
        const b = tenencia ? tenencia[monedaSeleccionada] : null;
        const data = {
          empresa: ventaAccionEmpresa, cantidad, precio, comision, moneda: monedaSeleccionada, fecha, tipo:'venta',
          instrumento: b ? b.instrumento : '', ticker: b ? b.ticker : '',
          createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        };
        const neto = redondear2(cantidad * precio - comision);
        if(acreditarChk.checked && neto > 0){
          const movRef = movimientosRef.doc();
          batch.set(movRef, {
            tipo:'ingreso', moneda: monedaSeleccionada, desc:'Venta: ' + ventaAccionEmpresa,
            monto: neto, fecha, seccion:'ahorro',
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
          });
          data.movVentaId = movRef.id;
        }
        batch.set(accRef, data);
        await batch.commit();
        cerrarPanel();
      }catch(e){
        console.error('No se pudo registrar la venta', e);
      }
    });
  }

  // ----- panel de precio y alertas por posición -----

  function initPosPanel(){
    const listEl = document.getElementById('accionesTenenciasList');
    const panel = document.getElementById('posPanel');
    if(!listEl || !panel) return;
    const nombreEl = document.getElementById('posPanelNombre');
    const instrumentoSel = document.getElementById('posInstrumento');
    const tickerInput = document.getElementById('posTicker');
    const precioInput = document.getElementById('posPrecioManual');
    const usarChk = document.getElementById('posUsarManual');
    const caidaInput = document.getElementById('posAlertaCaida');
    const subaInput = document.getElementById('posAlertaSuba');
    const objetivoInput = document.getElementById('posObjetivo');
    let posEmpresa = null, posMoneda = 'ARS';

    function cerrar(){
      posPanelId = null;
      panel.setAttribute('hidden','');
    }

    tickerInput.addEventListener('input', ()=>{
      const pos = tickerInput.selectionStart;
      tickerInput.value = tickerInput.value.toUpperCase();
      tickerInput.setSelectionRange(pos, pos);
    });
    instrumentoSel.addEventListener('change', ()=>{
      tickerInput.disabled = instrumentoSel.value === 'fondo';
    });

    listEl.addEventListener('click', (ev)=>{
      const btn = ev.target.closest('.pos-edit-btn');
      if(!btn) return;
      posEmpresa = btn.dataset.empresa;
      posMoneda = btn.dataset.moneda === 'USD' ? 'USD' : 'ARS';
      posPanelId = posId(posEmpresa, posMoneda);
      const tenencia = agruparTenencias().find(t => t.empresa === posEmpresa);
      const b = tenencia ? tenencia[posMoneda] : null;
      const meta = metaDe(posPanelId) || {};
      nombreEl.textContent = posEmpresa + ' (' + posMoneda + ')';
      instrumentoSel.value = (b && b.instrumento) || 'accion';
      tickerInput.value = (b && b.ticker) || '';
      tickerInput.disabled = instrumentoSel.value === 'fondo';
      precioInput.value = meta.precioManual > 0 ? meta.precioManual : '';
      usarChk.checked = !!meta.usarManual;
      caidaInput.value = meta.alertaCaidaPct || '';
      subaInput.value = meta.alertaSubaPct || '';
      objetivoInput.value = meta.precioObjetivo || '';
      panel.removeAttribute('hidden');
      panel.scrollIntoView({ block:'nearest' });
      precioInput.focus();
    });

    document.getElementById('posCancelar').addEventListener('click', cerrar);

    document.getElementById('posGuardar').addEventListener('click', ()=>{
      if(!posPanelId) return;
      const instrumento = instrumentoSel.value;
      const precioManual = parseFloat(precioInput.value);
      const tienePrecio = !isNaN(precioManual) && precioManual > 0;
      const num = (el) => { const v = parseFloat(el.value); return (!isNaN(v) && v > 0) ? v : null; };
      const meta = metaDe(posPanelId) || {};
      const payload = {
        empresa: posEmpresa, moneda: posMoneda, instrumento,
        ticker: instrumento === 'fondo' ? '' : tickerInput.value.trim().toUpperCase(),
        precioManual: tienePrecio ? precioManual : null,
        // La fecha se actualiza solo si el precio cambió
        fechaPrecio: tienePrecio ? (precioManual === meta.precioManual && meta.fechaPrecio ? meta.fechaPrecio : todayKey()) : null,
        usarManual: tienePrecio && usarChk.checked,
        alertaCaidaPct: num(caidaInput), alertaSubaPct: num(subaInput), precioObjetivo: num(objetivoInput),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      };
      preciosRef.doc(posPanelId).set(payload, { merge:true })
        .then(()=> cerrar())
        .catch((e)=> console.error('No se pudo guardar el precio y las alertas', e));
    });
  }

  // ---------- Navegación ----------

  function initNav(){
    const menuBtn = document.getElementById('menuBtn');
    const navMenu = document.getElementById('navMenu');
    const pageTitle = document.getElementById('pageTitle');
    const pageEyebrow = document.getElementById('pageEyebrow');

    const viewMeta = {
      ahorros: { title:'Ahorros', eyebrow:'Tu ahorro' },
      gastosmes: { title:'Mis gastos', eyebrow:'Gastos del mes' },
      negocio: { title:'Paletas', eyebrow:'Stock y reventa' },
      acciones: { title:'Acciones', eyebrow:'Cartera de acciones' },
      cotizaciones: { title:'Pizarra del dólar', eyebrow:'Cotizaciones · Argentina' },
    };

    menuBtn.addEventListener('click', ()=>{
      const isHidden = navMenu.hasAttribute('hidden');
      if(isHidden){ navMenu.removeAttribute('hidden'); menuBtn.setAttribute('aria-expanded','true'); }
      else{ navMenu.setAttribute('hidden',''); menuBtn.setAttribute('aria-expanded','false'); }
    });

    navMenu.addEventListener('click', (ev)=>{
      const btn = ev.target.closest('.nav-item');
      if(!btn) return;
      if(btn.id === 'logoutBtn') return; // tiene su propio listener (cerrar sesión), no cambia de vista
      const view = btn.dataset.view;
      document.querySelectorAll('.nav-item').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('view-ahorros').toggleAttribute('hidden', view !== 'ahorros');
      document.getElementById('view-gastosmes').toggleAttribute('hidden', view !== 'gastosmes');
      document.getElementById('view-negocio').toggleAttribute('hidden', view !== 'negocio');
      document.getElementById('view-acciones').toggleAttribute('hidden', view !== 'acciones');
      document.getElementById('view-cotizaciones').toggleAttribute('hidden', view !== 'cotizaciones');
      const meta = viewMeta[view] || viewMeta.ahorros;
      pageTitle.textContent = meta.title;
      pageEyebrow.textContent = meta.eyebrow;
      navMenu.setAttribute('hidden','');
      menuBtn.setAttribute('aria-expanded','false');
    });

    document.addEventListener('click', (ev)=>{
      if(navMenu.hasAttribute('hidden')) return;
      if(navMenu.contains(ev.target) || menuBtn.contains(ev.target)) return;
      navMenu.setAttribute('hidden','');
      menuBtn.setAttribute('aria-expanded','false');
    });
  }

  let appIniciada = false;

  function iniciarApp(){
    if(appIniciada) return;
    appIniciada = true;
    initServiceWorker();
    initThresholdsSync();
    initCalculator();
    initNav();
    updateNotifStatusText();
    initAlertasSync();
    initAlertasDelete();
    initAlertasClear();
    initMovimientosSync();
    ahorrosController.initForm();
    ahorrosController.initBackup();
    gastosController.initForm();
    gastosController.initBackup();
    initGastosMesNav();
    negocioController.initForm();
    negocioController.initBackup();
    initProductosSync();
    initStockForm();
    initVentaPanel();
    initNegocioRangeToggle();
    initAhorrosRangeToggle();
    initAccionesSync();
    initPreciosSync();
    initSnapshotsSync();
    initAccionesSettingsSync();
    initAccionesForm();
    initVentaAccionPanel();
    initPosPanel();
    initAccionesExtrasUi();
    initAccionesPosToggle();
    fetchAll();
    setInterval(fetchAll, POLL_MS);
    // Cotizaciones de acciones, CCL e inflación: van aparte para que si una API falla no afecte al resto
    fetchAccionesExtras();
    setInterval(fetchAccionesExtras, POLL_MS);
  }

  // ---------- Acceso privado (Firebase Authentication) ----------

  function traducirErrorAuth(e){
    console.error('Error de autenticación:', e.code, e.message);
    const map = {
      'auth/invalid-email': 'Email inválido.',
      'auth/user-not-found': 'No existe una cuenta con ese email.',
      'auth/wrong-password': 'Contraseña incorrecta.',
      'auth/email-already-in-use': 'Ya existe una cuenta con ese email. Probá "Ingresar" en vez de "Crear cuenta".',
      'auth/weak-password': 'La contraseña debe tener al menos 6 caracteres.',
      'auth/invalid-credential': 'Email o contraseña incorrectos.',
      'auth/too-many-requests': 'Demasiados intentos. Esperá un momento y probá de nuevo.',
      'auth/operation-not-allowed': 'El método de email/contraseña no está activado en Firebase (Authentication → Sign-in method).',
      'auth/unauthorized-domain': 'Este dominio no está autorizado en Firebase. Agregalo en Authentication → Settings → Authorized domains, o probá con "localhost" en vez de "127.0.0.1".',
      'auth/network-request-failed': 'No se pudo conectar. Revisá tu conexión a internet.',
    };
    return map[e.code] || ('No se pudo procesar la solicitud (' + (e.code || 'error desconocido') + '). Intentá de nuevo.');
  }

  function initAuth(){
    const auth = firebase.auth();
    // Persistencia local: una vez logueado, la sesión queda guardada en este
    // navegador/dispositivo y no hay que volver a iniciar sesión cada vez.
    auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL)
      .catch((e)=> console.error('No se pudo fijar la persistencia de sesión', e));

    const authScreen = document.getElementById('authScreen');
    const appEl = document.getElementById('app');
    const form = document.getElementById('authForm');
    const emailInput = document.getElementById('authEmail');
    const passwordInput = document.getElementById('authPassword');
    const toggleBtn = document.getElementById('authToggleBtn');
    const toggleLabel = document.getElementById('authToggleLabel');
    const submitBtn = document.getElementById('authSubmitBtn');
    const errorEl = document.getElementById('authError');
    const logoutBtn = document.getElementById('logoutBtn');
    let modoCrearCuenta = false;

    auth.onAuthStateChanged((user)=>{
      if(user){
        if(authScreen) authScreen.setAttribute('hidden','');
        if(appEl) appEl.removeAttribute('hidden');
        iniciarApp();
      }else{
        if(appEl) appEl.setAttribute('hidden','');
        if(authScreen) authScreen.removeAttribute('hidden');
      }
    });

    if(toggleBtn){
      toggleBtn.addEventListener('click', ()=>{
        modoCrearCuenta = !modoCrearCuenta;
        toggleLabel.textContent = modoCrearCuenta ? '¿Ya tenés cuenta?' : '¿Primera vez acá?';
        toggleBtn.textContent = modoCrearCuenta ? 'Ingresar' : 'Crear cuenta';
        submitBtn.textContent = modoCrearCuenta ? 'Crear cuenta' : 'Ingresar';
        errorEl.textContent = '';
      });
    }

    if(form){
      form.addEventListener('submit', async (ev)=>{
        ev.preventDefault();
        errorEl.textContent = '';
        const email = emailInput.value.trim();
        const password = passwordInput.value;
        submitBtn.disabled = true;
        try{
          if(modoCrearCuenta){
            await auth.createUserWithEmailAndPassword(email, password);
          }else{
            await auth.signInWithEmailAndPassword(email, password);
          }
        }catch(e){
          errorEl.textContent = traducirErrorAuth(e);
        }finally{
          submitBtn.disabled = false;
        }
      });
    }

    if(logoutBtn){
      logoutBtn.addEventListener('click', ()=>{
        auth.signOut();
      });
    }
  }

  initAuth();
})();