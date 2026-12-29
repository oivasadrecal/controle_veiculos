(() => {
  'use strict';

  const STORAGE_KEYS = {
    LOCAL_VEHICLES: 'controle_veiculos_local_v1',
    ALERT_DAYS: 'controle_veiculos_alert_days_v1'
  };

  const SYSTEMS = [
    { key: 'dieletrico', label: 'Dielétrico', docLabel: 'Laudo', defaultMonths: 6, validityLabel: '6 meses' },
    { key: 'tacografo', label: 'Tacógrafo', docLabel: 'Cert.', defaultMonths: 24, validityLabel: '2 anos' },
    { key: 'acustico', label: 'Acústico', docLabel: 'Laudo', defaultMonths: 12, validityLabel: '1 ano' }
  ];

  const state = {
    vehicles: [],
    statusFilter: 'all',       // all | expired | warning | ok
    systemFilter: 'all',       // all | dieletrico | tacografo | acustico
    availabilityFilter: 'all', // all | available | maintenance | pronto | manutencao | recolhido
    vehicleTypeFilter: 'all',  // all | Caminhão | Picape | Outro
    search: '',
    sortBy: 'urgency',
    loading: true,
    saving: false,
    firebaseReady: false,
    firebaseConnected: false,
    connectionError: false,
    connectionErrorDetail: '',
    pendingDeleteId: null,
    renewTarget: null          // { vehicleId, sysKey, activeMonths }
  };

  let autoSyncTimer = null;
  let activeBaseCache = null;

  // ---------- Helpers de Configuração e Base Ativa (?base=...) ----------
  function getActiveBase() {
    if (activeBaseCache) return activeBaseCache;
    const cfg = window.FLEET_CONFIG || {};
    const bases = cfg.BASES || {};
    const defaultKey = cfg.DEFAULT_BASE || 'otnb-cx';

    const params = new URLSearchParams(window.location.search);
    const rawParam = (params.get('base') || '').trim().toLowerCase();

    let resolvedKey = defaultKey;
    if (rawParam) {
      if (bases[rawParam]) {
        resolvedKey = rawParam;
      } else {
        for (const [key, info] of Object.entries(bases)) {
          const aliases = Array.isArray(info.aliases) ? info.aliases : [];
          if (aliases.includes(rawParam)) {
            resolvedKey = key;
            break;
          }
        }
      }
    }

    const baseInfo = bases[resolvedKey] || {
      code: 'OTNB-CX',
      title: cfg.FLEET_TITLE || 'Controle de Vencimentos da Frota / OTNB-CX',
      pageTitle: 'Controle de Vencimentos da Frota OTNB-CX — Dielétrico, Tacógrafo e Acústico',
      collection: cfg.FIRESTORE_COLLECTION || 'viaturas'
    };

    activeBaseCache = {
      key: resolvedKey,
      code: baseInfo.code || 'OTNB-CX',
      title: baseInfo.title || cfg.FLEET_TITLE || 'Controle de Vencimentos da Frota',
      pageTitle: baseInfo.pageTitle || baseInfo.title || 'Controle de Vencimentos da Frota',
      collection: (baseInfo.collection || cfg.FIRESTORE_COLLECTION || 'viaturas').trim()
    };
    return activeBaseCache;
  }

  function getLocalVehiclesStorageKey() {
    const base = getActiveBase();
    // Mantém a chave original para OTNB-CX e isola completamente o cache das demais bases
    return base.key === 'otnb-cx' ? STORAGE_KEYS.LOCAL_VEHICLES : `controle_veiculos_local_${base.key}`;
  }

  function getAlertDaysStorageKey() {
    const base = getActiveBase();
    return base.key === 'otnb-cx' ? STORAGE_KEYS.ALERT_DAYS : `controle_veiculos_alert_days_${base.key}`;
  }

  function getFirebaseConfig() {
    const cfg = window.FLEET_CONFIG || {};
    return cfg.FIREBASE_CONFIG && cfg.FIREBASE_CONFIG.projectId ? cfg.FIREBASE_CONFIG : null;
  }

  function getCollectionName() {
    return getActiveBase().collection;
  }

  function hasFirebaseConfigured() {
    const fb = getFirebaseConfig();
    return Boolean(fb && fb.projectId && fb.apiKey);
  }

  function getAlertDays() {
    const stored = parseInt(localStorage.getItem(getAlertDaysStorageKey()) || '', 10);
    if (!Number.isNaN(stored) && stored >= 1 && stored <= 180) return stored;
    const fromConfig = window.FLEET_CONFIG && Number(window.FLEET_CONFIG.ALERT_DAYS);
    return fromConfig && fromConfig >= 1 ? fromConfig : 15;
  }

  function getValidityMonths(sysKey) {
    const cfgMap = window.FLEET_CONFIG && window.FLEET_CONFIG.SYSTEM_VALIDITY_MONTHS;
    if (cfgMap && Number(cfgMap[sysKey]) > 0) return Number(cfgMap[sysKey]);
    const found = SYSTEMS.find((s) => s.key === sysKey);
    return found ? found.defaultMonths : 12;
  }

  // ---------- Helpers de Data (sem bug de fuso horário) ----------
  function getTodayStart() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  function parseISODate(isoStr) {
    if (!isoStr || typeof isoStr !== 'string') return null;
    const match = isoStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const dt = new Date(year, month, day);
    if (dt.getFullYear() !== year || dt.getMonth() !== month || dt.getDate() !== day) return null;
    return dt;
  }

  function normalizeFlexibleDate(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';

    const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoMatch) {
      const y = isoMatch[1];
      const m = isoMatch[2].padStart(2, '0');
      const d = isoMatch[3].padStart(2, '0');
      const candidate = `${y}-${m}-${d}`;
      return parseISODate(candidate) ? candidate : '';
    }

    const brMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
    if (brMatch) {
      let y = brMatch[3];
      if (y.length === 2) y = `20${y}`;
      const m = brMatch[2].padStart(2, '0');
      const d = brMatch[1].padStart(2, '0');
      const candidate = `${y}-${m}-${d}`;
      return parseISODate(candidate) ? candidate : '';
    }

    return '';
  }

  function toISODate(dateObj) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function addMonthsToISO(isoStr, months) {
    const base = parseISODate(isoStr) || getTodayStart();
    const targetMonthIndex = base.getMonth() + months;
    const targetYear = base.getFullYear() + Math.floor(targetMonthIndex / 12);
    const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;
    const lastDayOfTargetMonth = new Date(targetYear, normalizedMonth + 1, 0).getDate();
    const clampedDay = Math.min(base.getDate(), lastDayOfTargetMonth);
    return toISODate(new Date(targetYear, normalizedMonth, clampedDay));
  }

  function formatDateBR(isoStr) {
    const dt = parseISODate(isoStr);
    if (!dt) return '—';
    const d = String(dt.getDate()).padStart(2, '0');
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const y = dt.getFullYear();
    return `${d}/${m}/${y}`;
  }

  function evaluateSystem(dateStr) {
    const dt = parseISODate(dateStr);
    if (!dt) {
      return {
        status: 'none',
        daysDiff: null,
        pillText: 'Sem data',
        dateFormatted: 'Não informado',
        rank: 999999
      };
    }

    const today = getTodayStart();
    const msPerDay = 24 * 60 * 60 * 1000;
    const diff = Math.round((dt.getTime() - today.getTime()) / msPerDay);
    const alertDays = getAlertDays();

    if (diff < 0) {
      const absDays = Math.abs(diff);
      return {
        status: 'expired',
        daysDiff: diff,
        pillText: absDays === 1 ? 'Vencido há 1 dia' : `Vencido há ${absDays} dias`,
        dateFormatted: formatDateBR(dateStr),
        rank: diff
      };
    }

    if (diff === 0) {
      return {
        status: 'warning',
        daysDiff: 0,
        pillText: 'Vence hoje',
        dateFormatted: formatDateBR(dateStr),
        rank: 0
      };
    }

    if (diff <= alertDays) {
      return {
        status: 'warning',
        daysDiff: diff,
        pillText: diff === 1 ? 'Vence amanhã' : `Vence em ${diff} dias`,
        dateFormatted: formatDateBR(dateStr),
        rank: diff
      };
    }

    return {
      status: 'ok',
      daysDiff: diff,
      pillText: `Em dia · ${diff}d`,
      dateFormatted: formatDateBR(dateStr),
      rank: diff
    };
  }

  function evaluateVehicle(vehicle) {
    const evals = {};
    let hasExpired = false;
    let hasWarning = false;
    let hasOk = false;
    let minRank = 999999;

    for (const sys of SYSTEMS) {
      const ev = evaluateSystem(vehicle[`${sys.key}_vencimento`]);
      evals[sys.key] = ev;
      if (ev.status === 'expired') hasExpired = true;
      else if (ev.status === 'warning') hasWarning = true;
      else if (ev.status === 'ok') hasOk = true;
      if (ev.rank < minRank) minRank = ev.rank;
    }

    let overallStatus = 'none';
    if (hasExpired) overallStatus = 'expired';
    else if (hasWarning) overallStatus = 'warning';
    else if (hasOk) overallStatus = 'ok';

    return { evals, overallStatus, minRank };
  }

  // ---------- Fallback Local (isolado por base) ----------
  function loadLocalVehicles() {
    try {
      const raw = localStorage.getItem(getLocalVehiclesStorageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.filter((v) => v && !String(v.id || '').startsWith('vtr-demo-'));
        }
      }
    } catch (_) {
      // ignora
    }
    return [];
  }

  function saveLocalVehicles(list) {
    try {
      localStorage.setItem(getLocalVehiclesStorageKey(), JSON.stringify(list));
    } catch (_) {
      // ignora limite de storage
    }
  }

  // ---------- Firebase Firestore via API REST Oficial (HTTP padrão, sem bloqueio WebChannel) ----------
  const VEHICLE_FIELDS = [
    'id', 'prefixo', 'placa', 'modelo', 'tipo_veiculo', 'unidade',
    'em_manutencao', 'situacao_operacional', 'desequipada', 'reserva',
    'dieletrico_vencimento', 'dieletrico_laudo',
    'tacografo_vencimento', 'tacografo_laudo',
    'acustico_vencimento', 'acustico_laudo',
    'observacoes', 'atualizado_em'
  ];

  function isTruthyFlag(val) {
    if (val === true) return true;
    const s = String(val ?? '').trim().toLowerCase();
    return s === 'true' || s === 'sim' || s === '1';
  }

  function normalizeOperationalStatus(rawSituacao, rawEmManutencao) {
    const s = String(rawSituacao ?? '').trim().toLowerCase();
    if (/recolhid|externa/.test(s)) return 'recolhido';
    if (/manutenc|oficina/.test(s)) return 'manutencao';
    if (/pront|dispon|boa/.test(s)) return 'pronto';
    // Compatibilidade com registros antigos que só tinham em_manutencao = true
    const m = String(rawEmManutencao ?? '').trim().toLowerCase();
    if (rawEmManutencao === true || m === 'true' || m === 'sim' || m === '1' || m === 'manutencao' || m === 'manutenção') {
      return 'manutencao';
    }
    return 'pronto';
  }

  function getVehicleOperationalStatus(vehicle) {
    return normalizeOperationalStatus(vehicle && vehicle.situacao_operacional, vehicle && vehicle.em_manutencao);
  }

  function isUnavailableVehicle(vehicle) {
    return getVehicleOperationalStatus(vehicle) !== 'pronto';
  }

  function isMaintenance(val) {
    if (val && typeof val === 'object') return isUnavailableVehicle(val);
    return normalizeOperationalStatus('', val) !== 'pronto';
  }

  function stripAccentsLower(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  function normalizeVehicleType(rawType, modeloFallback = '') {
    const t = stripAccentsLower(rawType);
    const m = stripAccentsLower(modeloFallback);

    // Excluídos da frota operacional de Cesto Aéreo / Picapes
    if (/\bmobi\b/.test(t) || /\bmobi\b/.test(m)) return 'Mobi';
    if (/\bfiorino\b/.test(t) || /\bfiorino\b/.test(m)) return 'Fiorino';

    // Caminhões operacionais: somente Cesto aéreo, Cesto aéreo simples, Cesto aéreo 4x4
    if (/cesto\s*aereo(\s*(simples|4x4))?/.test(m) || /cesto\s*aereo/.test(t)) {
      return 'Caminhão';
    }

    // Picapes: Hilux, S10 / S-10, Ranger (ou tipo Picape)
    if (
      /picape|pick-?up|caminhonete/.test(t) ||
      /\b(hilux|s[-\s]?10|ranger|picape|pick-?up|caminhonete)\b/.test(m)
    ) {
      return 'Picape';
    }

    // Se o modelo não foi preenchido mas o usuário selecionou Caminhão explicitamente
    if (!m && /caminh/.test(t)) {
      return 'Caminhão';
    }

    return 'Outro';
  }

  function isExcludedFromOperationalCapacity(vehicle) {
    const tipo = normalizeVehicleType(vehicle.tipo_veiculo, vehicle.modelo);
    return tipo !== 'Caminhão' && tipo !== 'Picape';
  }

  function firestoreBaseDocRoot() {
    const fb = getFirebaseConfig();
    return `projects/${fb.projectId}/databases/(default)/documents`;
  }

  function firestoreRestUrl(subpath = '', extraQuery = '') {
    const fb = getFirebaseConfig();
    const base = `https://firestore.googleapis.com/v1/${firestoreBaseDocRoot()}${subpath}`;
    const sep = extraQuery ? `?${extraQuery}&key=${encodeURIComponent(fb.apiKey)}` : `?key=${encodeURIComponent(fb.apiKey)}`;
    return `${base}${sep}`;
  }

  function vehicleToFirestoreFields(v) {
    const fields = {};
    for (const k of VEHICLE_FIELDS) {
      fields[k] = { stringValue: String(v[k] ?? '').trim() };
    }
    return fields;
  }

  function readFirestoreField(fieldObj) {
    if (!fieldObj || typeof fieldObj !== 'object') return '';
    if ('stringValue' in fieldObj) return String(fieldObj.stringValue);
    if ('integerValue' in fieldObj) return String(fieldObj.integerValue);
    if ('doubleValue' in fieldObj) return String(fieldObj.doubleValue);
    if ('timestampValue' in fieldObj) return String(fieldObj.timestampValue);
    if ('booleanValue' in fieldObj) return String(fieldObj.booleanValue);
    return '';
  }

  function firestoreDocToVehicle(doc) {
    const f = doc.fields || {};
    const nameParts = String(doc.name || '').split('/');
    const docId = decodeURIComponent(nameParts[nameParts.length - 1] || '') || readFirestoreField(f.id);
    const modelo = readFirestoreField(f.modelo).trim();
    const sitOp = normalizeOperationalStatus(
      readFirestoreField(f.situacao_operacional),
      readFirestoreField(f.em_manutencao)
    );
    return {
      id: docId,
      prefixo: sanitizePrefixo(readFirestoreField(f.prefixo)),
      placa: readFirestoreField(f.placa).trim(),
      modelo: modelo,
      tipo_veiculo: normalizeVehicleType(readFirestoreField(f.tipo_veiculo), modelo),
      unidade: readFirestoreField(f.unidade).trim(),
      situacao_operacional: sitOp,
      em_manutencao: sitOp !== 'pronto',
      desequipada: isTruthyFlag(readFirestoreField(f.desequipada)),
      reserva: isTruthyFlag(readFirestoreField(f.reserva)),
      dieletrico_vencimento: normalizeFlexibleDate(readFirestoreField(f.dieletrico_vencimento)),
      dieletrico_laudo: readFirestoreField(f.dieletrico_laudo).trim(),
      tacografo_vencimento: normalizeFlexibleDate(readFirestoreField(f.tacografo_vencimento)),
      tacografo_laudo: readFirestoreField(f.tacografo_laudo).trim(),
      acustico_vencimento: normalizeFlexibleDate(readFirestoreField(f.acustico_vencimento)),
      acustico_laudo: readFirestoreField(f.acustico_laudo).trim(),
      observacoes: readFirestoreField(f.observacoes).trim(),
      atualizado_em: readFirestoreField(f.atualizado_em).trim()
    };
  }

  async function parseFirestoreResponse(res) {
    const text = await res.text();
    let json = {};
    if (text) {
      try { json = JSON.parse(text); } catch (_) { json = { raw: text }; }
    }
    if (!res.ok) {
      const apiErr = (json && json.error) || {};
      const status = apiErr.status || `HTTP_${res.status}`;
      const detail = apiErr.message || text || `HTTP ${res.status}`;
      const err = new Error(detail);
      err.httpStatus = res.status;
      err.code = status;
      throw err;
    }
    return json;
  }

  function formatFirebaseError(err) {
    const status = err && err.httpStatus ? Number(err.httpStatus) : 0;
    const code = err && err.code ? String(err.code).toUpperCase() : '';
    const msg = err && err.message ? String(err.message) : String(err || '');

    if (status === 403 || code === 'PERMISSION_DENIED') {
      return 'Permissão negada no Firebase (403). No Console do Firebase > Firestore Database > Regras, publique "allow read, write: if true;".';
    }
    if (status === 404 || code === 'NOT_FOUND') {
      return 'Banco (default) do Firestore não encontrado (404). Verifique no Console do Firebase > Firestore Database.';
    }
    if (/failed to fetch|networkerror/i.test(msg)) {
      return 'Falha de rede ao acessar firestore.googleapis.com. Verifique sua internet ou se há bloqueador/proxy bloqueando Google APIs.';
    }
    return msg || 'Erro desconhecido no Firebase';
  }

  async function firestoreListVehicles() {
    const collection = encodeURIComponent(getCollectionName());
    const all = [];
    let pageToken = '';

    do {
      const query = pageToken
        ? `pageSize=300&pageToken=${encodeURIComponent(pageToken)}`
        : 'pageSize=300';
      const url = firestoreRestUrl(`/${collection}`, query);
      const res = await fetch(url, { method: 'GET', cache: 'no-store' });
      const data = await parseFirestoreResponse(res);
      if (Array.isArray(data.documents)) {
        for (const doc of data.documents) {
          all.push(firestoreDocToVehicle(doc));
        }
      }
      pageToken = data.nextPageToken || '';
    } while (pageToken);

    return all;
  }

  async function firestoreSaveVehicle(vehicle) {
    if (!hasFirebaseConfigured()) {
      const exists = state.vehicles.some((v) => v.id === vehicle.id);
      state.vehicles = exists
        ? state.vehicles.map((v) => (v.id === vehicle.id ? vehicle : v))
        : [...state.vehicles, vehicle];
      saveLocalVehicles(state.vehicles);
      return;
    }
    const collection = encodeURIComponent(getCollectionName());
    const docId = encodeURIComponent(vehicle.id);
    const url = firestoreRestUrl(`/${collection}/${docId}`);
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: vehicleToFirestoreFields(vehicle) })
    });
    const savedDoc = await parseFirestoreResponse(res);
    const saved = firestoreDocToVehicle(savedDoc);

    const exists = state.vehicles.some((v) => v.id === saved.id);
    state.vehicles = exists
      ? state.vehicles.map((v) => (v.id === saved.id ? saved : v))
      : [...state.vehicles, saved];
    saveLocalVehicles(state.vehicles);
  }

  async function firestoreDeleteVehicle(id) {
    if (!hasFirebaseConfigured()) {
      state.vehicles = state.vehicles.filter((v) => v.id !== id);
      saveLocalVehicles(state.vehicles);
      return;
    }
    const collection = encodeURIComponent(getCollectionName());
    const docId = encodeURIComponent(id);
    const url = firestoreRestUrl(`/${collection}/${docId}`);
    const res = await fetch(url, { method: 'DELETE' });
    await parseFirestoreResponse(res);

    state.vehicles = state.vehicles.filter((v) => v.id !== id);
    saveLocalVehicles(state.vehicles);
  }

  async function firestoreCommitWrites(writes) {
    const CHUNK = 400;
    const url = firestoreRestUrl(':commit');
    for (let i = 0; i < writes.length; i += CHUNK) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ writes: writes.slice(i, i + CHUNK) })
      });
      await parseFirestoreResponse(res);
    }
  }

  async function firestoreClearAll() {
    if (!hasFirebaseConfigured()) {
      state.vehicles = [];
      localStorage.removeItem(getLocalVehiclesStorageKey());
      return;
    }
    const current = await firestoreListVehicles();
    const docRoot = firestoreBaseDocRoot();
    const collection = getCollectionName();
    const writes = current.map((v) => ({
      delete: `${docRoot}/${collection}/${v.id}`
    }));
    if (writes.length > 0) {
      await firestoreCommitWrites(writes);
    }
    state.vehicles = [];
    localStorage.removeItem(getLocalVehiclesStorageKey());
  }

  async function firestoreBatchImport(vehicles) {
    if (!hasFirebaseConfigured()) {
      state.vehicles = [...state.vehicles, ...vehicles];
      saveLocalVehicles(state.vehicles);
      return;
    }
    const docRoot = firestoreBaseDocRoot();
    const collection = getCollectionName();
    const writes = vehicles.map((v) => ({
      update: {
        name: `${docRoot}/${collection}/${v.id}`,
        fields: vehicleToFirestoreFields(v)
      }
    }));
    await firestoreCommitWrites(writes);
    state.vehicles = await firestoreListVehicles();
    saveLocalVehicles(state.vehicles);
  }

  async function syncFromFirebase({ showLoading = false, showSuccessToast = false } = {}) {
    if (!hasFirebaseConfigured()) {
      state.firebaseReady = false;
      state.firebaseConnected = false;
      state.loading = false;
      state.vehicles = normalizeVehicleList(loadLocalVehicles());
      renderAll();
      return;
    }

    state.firebaseReady = true;
    if (showLoading) {
      state.loading = true;
      renderAll();
    }

    const refreshBtn = document.getElementById('btn-refresh');
    const animateRefresh = showLoading || showSuccessToast;
    if (animateRefresh) refreshBtn.classList.add('is-spinning');

    try {
      const list = await firestoreListVehicles();
      state.vehicles = list;
      state.firebaseConnected = true;
      state.connectionError = false;
      state.connectionErrorDetail = '';
      saveLocalVehicles(list);
      if (showSuccessToast) {
        showToast(`Sincronizado com Firebase (${list.length} viatura(s)).`, 'success');
      }
    } catch (err) {
      state.firebaseConnected = false;
      state.connectionError = true;
      state.connectionErrorDetail = formatFirebaseError(err);
      if (showLoading) {
        state.vehicles = normalizeVehicleList(loadLocalVehicles());
      }
      if (animateRefresh) {
        showToast(state.connectionErrorDetail, 'error');
      }
    } finally {
      state.loading = false;
      if (animateRefresh) refreshBtn.classList.remove('is-spinning');
      renderAll();
    }
  }

  function initFirebase() {
    syncFromFirebase({ showLoading: true, showSuccessToast: false });
    if (autoSyncTimer) clearInterval(autoSyncTimer);
    // Sincroniza automaticamente a cada 10s entre celular e computador
    autoSyncTimer = setInterval(() => {
      if (!state.saving && document.visibilityState === 'visible') {
        syncFromFirebase({ showLoading: false, showSuccessToast: false });
      }
    }, 10000);

    // Sincroniza na hora ao voltar para a aba do site ou reabrir o app no celular
    window.addEventListener('focus', () => {
      if (!state.saving) syncFromFirebase({ showLoading: false, showSuccessToast: false });
    });
    document.addEventListener('visibilitychange', () => {
      if (!state.saving && document.visibilityState === 'visible') {
        syncFromFirebase({ showLoading: false, showSuccessToast: false });
      }
    });
  }

  function manualRefresh() {
    syncFromFirebase({ showLoading: false, showSuccessToast: true });
  }

  // ---------- Importação Opcional de Google Sheets (CSV -> Firebase) ----------
  function resolveGoogleSheetsCsvUrls(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return [];

    if (/docs\.google\.com\/spreadsheets\/d\/e\//i.test(trimmed)) {
      let pubUrl = trimmed.replace(/\/pubhtml(\b|$)/i, '/pub');
      try {
        const u = new URL(pubUrl);
        u.searchParams.set('output', 'csv');
        return [u.toString()];
      } catch (_) {
        const sep = pubUrl.includes('?') ? '&' : '?';
        return [pubUrl.includes('output=csv') ? pubUrl : `${pubUrl}${sep}output=csv`];
      }
    }

    const idMatch = trimmed.match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/i);
    if (idMatch) {
      const sheetId = idMatch[1];
      const gidMatch = trimmed.match(/[?&#]gid=(\d+)/i);
      const gid = gidMatch ? gidMatch[1] : '';
      const gidParam = gid ? `&gid=${gid}` : '';
      return [
        `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv${gidParam}`,
        `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv${gidParam}`
      ];
    }

    return [trimmed];
  }

  function detectCSVDelimiter(firstLine) {
    let commas = 0;
    let semicolons = 0;
    let inQuotes = false;
    for (let i = 0; i < firstLine.length; i++) {
      const ch = firstLine[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (!inQuotes && ch === ',') commas++;
      else if (!inQuotes && ch === ';') semicolons++;
    }
    return semicolons > commas ? ';' : ',';
  }

  function parseCSV(text) {
    const clean = String(text || '').replace(/^\uFEFF/, '');
    const firstBreak = clean.search(/\r?\n/);
    const headerLine = firstBreak === -1 ? clean : clean.slice(0, firstBreak);
    const delimiter = detectCSVDelimiter(headerLine);

    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      const next = clean[i + 1];

      if (inQuotes) {
        if (ch === '"' && next === '"') {
          field += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(field.trim());
        field = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }

    if (field.length > 0 || row.length > 0) {
      row.push(field.trim());
      rows.push(row);
    }

    return rows.filter((r) => r.some((cell) => cell !== ''));
  }

  function normalizeHeader(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function mapColumnsFromHeaders(headers) {
    const map = {};
    headers.forEach((raw, idx) => {
      const h = normalizeHeader(raw);
      if (!h) return;

      if (map.id === undefined && h === 'id') {
        map.id = idx;
      } else if (map.prefixo === undefined && /(prefixo|viatura|codigo|frota|veiculo)/.test(h)) {
        map.prefixo = idx;
      } else if (map.placa === undefined && /placa/.test(h)) {
        map.placa = idx;
      } else if (map.tipo_veiculo === undefined && /^tipo(\s+de\s+veiculo)?$|^categoria$/.test(h)) {
        map.tipo_veiculo = idx;
      } else if (map.modelo === undefined && /(modelo|equipamento|tipo|descricao)/.test(h)) {
        map.modelo = idx;
      } else if (map.unidade === undefined && /(unidade|base|setor|local|regional)/.test(h)) {
        map.unidade = idx;
      } else if (/dieletric/.test(h)) {
        if (/(laudo|cert|num|numero)/.test(h)) {
          if (map.dieletrico_laudo === undefined) map.dieletrico_laudo = idx;
        } else if (!/(status|situacao)/.test(h)) {
          if (map.dieletrico_vencimento === undefined) map.dieletrico_vencimento = idx;
        }
      } else if (/tacograf/.test(h)) {
        if (/(laudo|cert|inmetro|num|numero)/.test(h)) {
          if (map.tacografo_laudo === undefined) map.tacografo_laudo = idx;
        } else if (!/(status|situacao)/.test(h)) {
          if (map.tacografo_vencimento === undefined) map.tacografo_vencimento = idx;
        }
      } else if (/acustic/.test(h)) {
        if (/(laudo|cert|num|numero)/.test(h)) {
          if (map.acustico_laudo === undefined) map.acustico_laudo = idx;
        } else if (!/(status|situacao)/.test(h)) {
          if (map.acustico_vencimento === undefined) map.acustico_vencimento = idx;
        }
      } else if (map.situacao_operacional === undefined && /situacao\s+operacional|recolhid/.test(h)) {
        map.situacao_operacional = idx;
      } else if (map.desequipada === undefined && /desequipad/.test(h)) {
        map.desequipada = idx;
      } else if (map.reserva === undefined && /reserv/.test(h)) {
        map.reserva = idx;
      } else if (map.em_manutencao === undefined && /manutenc/.test(h)) {
        map.em_manutencao = idx;
      } else if (map.observacoes === undefined && /(obs|observac)/.test(h)) {
        map.observacoes = idx;
      }
    });
    return map;
  }

  // ---------- Correção automática de prefixos que o Google Sheets converteu em data ----------
  function recoverPrefixFromDateParts(yearNum, monthNum, dayNum) {
    const currentYear = new Date().getFullYear();
    if (yearNum < 1930) {
      return `${String(yearNum).padStart(4, '0')}-${monthNum}`;
    }
    if (yearNum === currentYear && dayNum !== 1) {
      return `00${String(dayNum).padStart(2, '0')}-${monthNum}`;
    }
    const yy = String(yearNum).slice(-2).padStart(2, '0');
    return `00${yy}-${monthNum}`;
  }

  function sanitizePrefixo(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';

    const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
    if (isoMatch) {
      return recoverPrefixFromDateParts(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    }

    const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s.*)?$/);
    if (slashMatch) {
      const a = Number(slashMatch[1]);
      const b = Number(slashMatch[2]);
      let y = Number(slashMatch[3]);
      if (y < 100) y += y >= 30 ? 1900 : 2000;
      let dayNum = a;
      let monthNum = b;
      if (b === 1 && a >= 1 && a <= 12) {
        monthNum = a;
        dayNum = 1;
      } else if (a > 12 && b <= 12) {
        dayNum = a;
        monthNum = b;
      }
      return recoverPrefixFromDateParts(y, monthNum, dayNum);
    }

    const monthNames = {
      jan: 1, fev: 2, feb: 2, mar: 3, abr: 4, apr: 4, mai: 5, may: 5,
      jun: 6, jul: 7, ago: 8, aug: 8, set: 9, sep: 9, out: 10, oct: 10,
      nov: 11, dez: 12, dec: 12
    };

    const jsDateMatch = str.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})\b/);
    if (jsDateMatch) {
      const m = monthNames[jsDateMatch[1].toLowerCase()];
      if (m) return recoverPrefixFromDateParts(Number(jsDateMatch[3]), m, Number(jsDateMatch[2]));
    }

    const ptMonthMatch = str.match(/^([A-Za-zç]{3})[a-z.]*(?:\s+de\s+|\s*[/\-\s]\s*)(\d{2,4})$/i);
    if (ptMonthMatch) {
      const m = monthNames[ptMonthMatch[1].toLowerCase().slice(0, 3)];
      if (m) {
        let y = Number(ptMonthMatch[2]);
        if (y < 100) y += y >= 30 ? 1900 : 2000;
        return recoverPrefixFromDateParts(y, m, 1);
      }
    }

    return str;
  }

  function normalizeVehicleList(list) {
    return (Array.isArray(list) ? list : []).map((v) => ({
      ...v,
      prefixo: sanitizePrefixo(v.prefixo)
    }));
  }

  function parseVehiclesFromCSV(csvText) {
    const trimmed = String(csvText || '').trim();
    if (!trimmed) return [];
    if (/^<!doctype html|^<html/i.test(trimmed)) {
      throw new Error('A planilha não está pública. Em Compartilhar, marque "Qualquer pessoa com o link pode ver" ou publique como CSV.');
    }

    const matrix = parseCSV(trimmed);
    if (matrix.length < 2) return [];

    const headers = matrix[0];
    const colMap = mapColumnsFromHeaders(headers);

    if (colMap.prefixo === undefined && colMap.placa === undefined) {
      throw new Error('Cabeçalhos não reconhecidos. Use colunas como Prefixo, Placa, Dielétrico, Tacógrafo e Acústico na linha 1.');
    }

    const now = new Date().toISOString();
    const vehicles = [];

    for (let i = 1; i < matrix.length; i++) {
      const r = matrix[i];
      const get = (key) => (colMap[key] !== undefined ? String(r[colMap[key]] || '').trim() : '');

      const prefixo = sanitizePrefixo(get('prefixo'));
      const placaRaw = get('placa');
      if (!prefixo && !placaRaw) continue;

      const safeKey = `${prefixo || placaRaw}-${placaRaw || i}`.replace(/[^a-zA-Z0-9_-]/g, '');
      vehicles.push({
        id: get('id') || `vtr-imp-${i}-${safeKey || Date.now()}`,
        prefixo: prefixo || placaRaw,
        placa: placaRaw ? formatPlate(placaRaw) : '',
        modelo: get('modelo'),
        tipo_veiculo: normalizeVehicleType(get('tipo_veiculo'), get('modelo')),
        unidade: get('unidade'),
        situacao_operacional: normalizeOperationalStatus(get('situacao_operacional'), get('em_manutencao')),
        em_manutencao: normalizeOperationalStatus(get('situacao_operacional'), get('em_manutencao')) !== 'pronto',
        desequipada: isTruthyFlag(get('desequipada')),
        reserva: isTruthyFlag(get('reserva')),
        dieletrico_vencimento: normalizeFlexibleDate(get('dieletrico_vencimento')),
        dieletrico_laudo: get('dieletrico_laudo'),
        tacografo_vencimento: normalizeFlexibleDate(get('tacografo_vencimento')),
        tacografo_laudo: get('tacografo_laudo'),
        acustico_vencimento: normalizeFlexibleDate(get('acustico_vencimento')),
        acustico_laudo: get('acustico_laudo'),
        observacoes: get('observacoes'),
        atualizado_em: now
      });
    }

    return vehicles;
  }

  async function fetchGoogleSheetCSV(rawUrl) {
    const candidates = resolveGoogleSheetsCsvUrls(rawUrl);
    let lastError = null;

    for (const candidate of candidates) {
      try {
        const sep = candidate.includes('?') ? '&' : '?';
        const res = await fetch(`${candidate}${sep}_t=${Date.now()}`, {
          method: 'GET',
          redirect: 'follow'
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        return parseVehiclesFromCSV(text);
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError || new Error('Não foi possível ler a planilha.');
  }

  // ---------- Escape de HTML ----------
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatPlate(raw) {
    const cleaned = String(raw || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
    if (cleaned.length === 7 && !cleaned.includes('-')) {
      return `${cleaned.slice(0, 3)}-${cleaned.slice(3)}`;
    }
    return cleaned || 'SEM PLACA';
  }

  // ---------- Toasts ----------
  function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, 3800);
  }

  // ---------- Renderização ----------
  function renderSyncStatus() {
    const pill = document.getElementById('btn-sheets-status');
    const label = document.getElementById('sync-status-label');
    const days = getAlertDays();

    document.getElementById('alert-days-display').textContent = days;
    document.querySelectorAll('.js-alert-days').forEach((el) => {
      el.textContent = days;
    });

    pill.classList.remove('is-local', 'is-connected', 'is-error');

    if (state.connectionError) {
      pill.classList.add('is-error');
      label.textContent = 'Erro no Firebase';
    } else if (state.firebaseConnected) {
      pill.classList.add('is-connected');
      label.textContent = 'Firebase online';
    } else if (state.firebaseReady && state.loading) {
      label.textContent = 'Conectando...';
    } else {
      label.textContent = 'Armazenamento local';
    }
  }

  function renderSemaphore() {
    let vExpired = 0;
    let vWarning = 0;
    let vOk = 0;

    let itemExpired = 0;
    let itemWarning = 0;
    let itemOk = 0;
    let itemNone = 0;

    const perSystem = {
      dieletrico: { expired: 0, warning: 0, ok: 0 },
      tacografo: { expired: 0, warning: 0, ok: 0 },
      acustico: { expired: 0, warning: 0, ok: 0 }
    };

    for (const v of state.vehicles) {
      const { evals, overallStatus } = evaluateVehicle(v);
      if (overallStatus === 'expired') vExpired++;
      else if (overallStatus === 'warning') vWarning++;
      else if (overallStatus === 'ok') vOk++;

      for (const sys of SYSTEMS) {
        const st = evals[sys.key].status;
        if (st === 'expired') { itemExpired++; perSystem[sys.key].expired++; }
        else if (st === 'warning') { itemWarning++; perSystem[sys.key].warning++; }
        else if (st === 'ok') { itemOk++; perSystem[sys.key].ok++; }
        else { itemNone++; }
      }
    }

    document.getElementById('count-expired').textContent = vExpired;
    document.getElementById('count-warning').textContent = vWarning;
    document.getElementById('count-ok').textContent = vOk;
    document.getElementById('count-total').textContent = state.vehicles.length;

    document.querySelectorAll('.signal-card').forEach((btn) => {
      const active = btn.dataset.statusFilter === state.statusFilter;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    const totalItems = itemExpired + itemWarning + itemOk + itemNone;
    const datedItems = itemExpired + itemWarning + itemOk;
    const pct = (n) => (totalItems > 0 ? `${(n / totalItems) * 100}%` : '0%');

    document.getElementById('bar-red').style.width = pct(itemExpired);
    document.getElementById('bar-amber').style.width = pct(itemWarning);
    document.getElementById('bar-green').style.width = pct(itemOk);
    document.getElementById('bar-neutral').style.width = pct(itemNone);

    const maintCount = state.vehicles.filter((v) => isUnavailableVehicle(v)).length;
    const maintSuffix = maintCount > 0 ? ` · ${maintCount} indisponível(is)` : '';
    const summaryEl = document.getElementById('readiness-summary');
    if (datedItems === 0) {
      summaryEl.textContent = maintCount > 0
        ? `Nenhum vencimento cadastrado ainda${maintSuffix}`
        : 'Nenhum vencimento cadastrado ainda';
    } else {
      const okPct = Math.round((itemOk / datedItems) * 100);
      summaryEl.textContent = `${okPct}% dos laudos em dia · ${itemExpired} vencido(s) · ${itemWarning} a vencer${maintSuffix}`;
    }

    for (const sys of SYSTEMS) {
      const m = perSystem[sys.key];
      const el = document.getElementById(`metrics-${sys.key}`);
      const parts = [];
      if (m.expired > 0) parts.push(`<span class="metric-dot-red">${m.expired} venc.</span>`);
      if (m.warning > 0) parts.push(`<span class="metric-dot-amber">${m.warning} alerta</span>`);
      if (parts.length === 0) {
        parts.push(m.ok > 0
          ? `<span class="metric-dot-green">Tudo em dia</span>`
          : `<span>Sem datas</span>`);
      }
      el.innerHTML = parts.join('<span>·</span>');

      const chip = document.querySelector(`.system-chip[data-system-quick="${sys.key}"]`);
      if (chip) {
        chip.classList.toggle('is-active', state.systemFilter === sys.key);
      }
    }
  }

  function renderCharts() {
    let available = 0;
    let unavailable = 0;
    let prontoCount = 0;
    let desequipadasCount = 0;
    let manutencaoCount = 0;
    let recolhidoCount = 0;

    const buckets = {
      'Caminhão': { pronto: 0, manutencao: 0, recolhido: 0, items: [] },
      'Picape': { pronto: 0, manutencao: 0, recolhido: 0, items: [] }
    };

    for (const v of state.vehicles) {
      // Veículos Mobi e Fiorino ficam fora da contagem do painel operacional
      if (isExcludedFromOperationalCapacity(v)) continue;

      const opStatus = getVehicleOperationalStatus(v);
      const tipo = normalizeVehicleType(v.tipo_veiculo, v.modelo);

      if (!buckets[tipo]) {
        buckets[tipo] = { pronto: 0, manutencao: 0, recolhido: 0, items: [] };
      }

      if (opStatus === 'recolhido') {
        recolhidoCount++;
        unavailable++;
        buckets[tipo].recolhido++;
        buckets[tipo].items.push({ prefixo: v.prefixo || v.placa || 'Viatura', status: 'recolhido', label: 'Recolhido (Oficina externa)' });
      } else if (opStatus === 'manutencao') {
        manutencaoCount++;
        unavailable++;
        buckets[tipo].manutencao++;
        buckets[tipo].items.push({ prefixo: v.prefixo || v.placa || 'Viatura', status: 'manutencao', label: 'Em Manutenção (Oficina móvel)' });
      } else {
        prontoCount++;
        if (isTruthyFlag(v.desequipada)) desequipadasCount++;
        available++;
        buckets[tipo].pronto++;
        buckets[tipo].items.push({ prefixo: v.prefixo || v.placa || 'Viatura', status: 'pronto', label: 'Pronto para Uso' });
      }
    }

    const total = available + unavailable;
    const availPct = total > 0 ? (available / total) * 100 : 0;
    const unavailPct = total > 0 ? (unavailable / total) * 100 : 0;

    // 1. Cockpit Escuro: Indicadores Operacionais
    document.getElementById('cockpit-total-tag').textContent = `${total} ${total === 1 ? 'viatura' : 'viaturas'}`;
    document.getElementById('ops-count-pronto').textContent = prontoCount;
    document.getElementById('ops-count-manutencao').textContent = manutencaoCount;
    document.getElementById('ops-count-recolhido').textContent = recolhidoCount;

    const deseqEl = document.getElementById('ops-count-desequipadas');
    if (desequipadasCount > 0) {
      deseqEl.hidden = false;
      deseqEl.textContent = `↳ ${desequipadasCount} ${desequipadasCount === 1 ? 'desequipada' : 'desequipadas'}`;
    } else {
      deseqEl.hidden = true;
    }

    document.querySelectorAll('[data-ops-filter]').forEach((card) => {
      const active = state.availabilityFilter === card.dataset.opsFilter;
      card.classList.toggle('is-active', active);
      card.setAttribute('aria-pressed', String(active));
    });

    const pctEl = document.getElementById('gauge-pct-value');
    pctEl.textContent = total > 0 ? `${availPct.toFixed(1)}%` : '0%';
    pctEl.classList.toggle('is-low', total > 0 && availPct < 50);

    document.getElementById('legend-available-text').textContent =
      `Disponíveis: ${available} (${availPct.toFixed(1)}%)`;
    document.getElementById('legend-unavailable-text').textContent =
      `Indisponíveis: ${unavailable} (${unavailPct.toFixed(1)}%)`;

    document.getElementById('legend-available').classList.toggle('is-active', state.availabilityFilter === 'available');
    document.getElementById('legend-unavailable').classList.toggle('is-active', state.availabilityFilter === 'maintenance');

    // 2. Medidor Semicircular estilo Tacômetro (180°)
    const gaugeSvg = document.getElementById('gauge-chart-svg');
    const cx = 130;
    const cy = 130;
    const r = 94;
    const arcLen = Math.PI * r;
    const availArc = total > 0 ? (available / total) * arcLen : 0;
    const unavailArc = total > 0 ? (unavailable / total) * arcLen : 0;

    let ticksHTML = '';
    [0, 25, 50, 75, 100].forEach((mark) => {
      const rad = Math.PI * (1 - mark / 100);
      const x1 = cx + (r + 14) * Math.cos(rad);
      const y1 = cy - (r + 14) * Math.sin(rad);
      const x2 = cx + (r + 20) * Math.cos(rad);
      const y2 = cy - (r + 20) * Math.sin(rad);
      ticksHTML += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="rgba(148,163,184,0.45)" stroke-width="1.5" stroke-linecap="round" />`;
    });

    let pointerHTML = '';
    if (total > 0) {
      const pRad = Math.PI * (1 - availPct / 100);
      const px = cx + r * Math.cos(pRad);
      const py = cy - r * Math.sin(pRad);
      pointerHTML = `
        <circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="7" fill="#0F1D2E" stroke="#FFFFFF" stroke-width="3" />
      `;
    }

    gaugeSvg.innerHTML = `
      ${ticksHTML}
      <path d="M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}" fill="none" stroke="#22364E" stroke-width="20" stroke-linecap="round" />
      ${unavailArc > 0 ? `
        <path d="M ${cx + r} ${cy} A ${r} ${r} 0 0 0 ${cx - r} ${cy}" fill="none" stroke="#EF4444" stroke-width="20" stroke-linecap="butt"
          stroke-dasharray="${unavailArc.toFixed(2)} ${arcLen.toFixed(2)}" />
      ` : ''}
      ${availArc > 0 ? `
        <path d="M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}" fill="none" stroke="#10B981" stroke-width="20" stroke-linecap="round"
          stroke-dasharray="${availArc.toFixed(2)} ${arcLen.toFixed(2)}" />
      ` : ''}
      ${pointerHTML}
      <text x="20" y="148" fill="#64748B" font-size="10" font-family="JetBrains Mono, monospace">0%</text>
      <text x="220" y="148" fill="#64748B" font-size="10" font-family="JetBrains Mono, monospace">100%</text>
    `;

    // 3. Barras Horizontais + Matriz Visual de Unidades por Categoria
    const categories = [
      {
        key: 'Caminhão',
        title: 'Caminhão · Cesto Aéreo',
        sub: 'Cesto aéreo, simples e 4x4',
        icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="3" width="15" height="13" rx="2"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>'
      },
      {
        key: 'Picape',
        title: 'Picape',
        sub: 'Hilux, S10 e Ranger',
        icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h10l2-4h4l2 4v5h-2"/><path d="M3 12v5h2"/><circle cx="7" cy="17.5" r="2"/><circle cx="17" cy="17.5" r="2"/><path d="M9 17.5h6"/></svg>'
      }
    ];

    const tracksEl = document.getElementById('capacity-tracks');
    tracksEl.innerHTML = categories.map((cat) => {
      const b = buckets[cat.key] || { pronto: 0, manutencao: 0, recolhido: 0, items: [] };
      const sum = b.pronto + b.manutencao + b.recolhido;
      const pctAvail = sum > 0 ? Math.round((b.pronto / sum) * 100) : 0;

      const wPronto = sum > 0 ? (b.pronto / sum) * 100 : 0;
      const wManut = sum > 0 ? (b.manutencao / sum) * 100 : 0;
      const wRecolh = sum > 0 ? (b.recolhido / sum) * 100 : 0;

      const isSelected = state.vehicleTypeFilter === cat.key;
      const isDimmed = state.vehicleTypeFilter !== 'all' && state.vehicleTypeFilter !== 'operacional' && !isSelected;

      // Ordena quadradinhos: verdes (prontos), amarelos (oficina móvel), vermelhos (recolhidos)
      const orderRank = { pronto: 0, manutencao: 1, recolhido: 2 };
      const sortedUnits = [...b.items].sort((a, c) => orderRank[a.status] - orderRank[c.status]);
      const unitsHTML = sortedUnits.length > 0
        ? sortedUnits.map((u) => `<span class="unit-tile unit-${u.status}" title="${esc(u.prefixo)} · ${esc(u.label)}"></span>`).join('')
        : `<span class="cat-sub">Nenhuma viatura cadastrada nesta categoria</span>`;

      const indisponiveis = b.manutencao + b.recolhido;
      return `
        <button type="button" class="cat-track-card${isSelected ? ' is-selected' : ''}${isDimmed ? ' is-dimmed' : ''}" data-bar-type="${esc(cat.key)}" aria-pressed="${String(isSelected)}">
          <div class="cat-track-top">
            <div class="cat-track-id">
              <span class="cat-icon-box" aria-hidden="true">${cat.icon}</span>
              <div>
                <span class="cat-name">${esc(cat.title)}</span>
                <span class="cat-sub">${esc(cat.sub)}</span>
              </div>
            </div>
            <div class="cat-track-pct-wrap">
              <span class="cat-pct${sum > 0 && pctAvail < 50 ? ' is-low' : ''}">${sum > 0 ? `${pctAvail}%` : '0%'}</span>
              <span class="cat-frac">${b.pronto} / ${sum} prontos</span>
            </div>
          </div>

          <div class="cat-meter" aria-hidden="true">
            ${wPronto > 0 ? `<div class="cat-meter-seg cat-meter-pronto" style="width:${wPronto.toFixed(1)}%"></div>` : ''}
            ${wManut > 0 ? `<div class="cat-meter-seg cat-meter-manutencao" style="width:${wManut.toFixed(1)}%"></div>` : ''}
            ${wRecolh > 0 ? `<div class="cat-meter-seg cat-meter-recolhido" style="width:${wRecolh.toFixed(1)}%"></div>` : ''}
          </div>

          <div class="cat-units-grid" aria-label="Mapa de unidades ${esc(cat.title)}">${unitsHTML}</div>

          <div class="cat-breakdown-line">
            <span>${b.pronto} disponível(is)</span>
            <span>·</span>
            <span>${indisponiveis} indisponível(is)${indisponiveis > 0 ? ` (${b.manutencao} móvel, ${b.recolhido} externa)` : ''}</span>
          </div>
        </button>
      `;
    }).join('');

    const hintEl = document.getElementById('capacity-chart-hint');
    if (state.vehicleTypeFilter === 'operacional') {
      hintEl.textContent = 'Filtrando: Caminhões (Cesto aéreo) e Picapes (sem Mobi/Fiorino)';
    } else if (state.vehicleTypeFilter !== 'all') {
      hintEl.textContent = `Filtrando: ${state.vehicleTypeFilter} (clique novamente no bloco para mostrar todos)`;
    } else {
      hintEl.textContent = 'Clique em uma categoria para filtrar as viaturas abaixo';
    }
  }

  function getFilteredVehicles() {
    const q = state.search.trim().toLowerCase();

    const enriched = state.vehicles.map((v) => {
      const meta = evaluateVehicle(v);
      return { vehicle: v, ...meta };
    });

    const filtered = enriched.filter(({ vehicle, evals, overallStatus }) => {
      if (state.availabilityFilter !== 'all' && isExcludedFromOperationalCapacity(vehicle)) return false;
      const opStatus = getVehicleOperationalStatus(vehicle);
      if (state.availabilityFilter === 'available' && opStatus !== 'pronto') return false;
      if (state.availabilityFilter === 'maintenance' && opStatus === 'pronto') return false;
      if (state.availabilityFilter === 'pronto' && opStatus !== 'pronto') return false;
      if (state.availabilityFilter === 'manutencao' && opStatus !== 'manutencao') return false;
      if (state.availabilityFilter === 'recolhido' && opStatus !== 'recolhido') return false;

      if (state.vehicleTypeFilter === 'operacional') {
        const tipo = normalizeVehicleType(vehicle.tipo_veiculo, vehicle.modelo);
        if (tipo !== 'Caminhão' && tipo !== 'Picape') return false;
      } else if (state.vehicleTypeFilter !== 'all') {
        const tipo = normalizeVehicleType(vehicle.tipo_veiculo, vehicle.modelo);
        if (tipo !== state.vehicleTypeFilter) return false;
      }

      if (q) {
        const opSearchText = opStatus === 'recolhido'
          ? 'recolhido recolhidos oficina externa indisponivel indisponível'
          : opStatus === 'manutencao'
            ? 'em manutenção manutencao oficina movel móvel indisponivel indisponível'
            : `pronto disponivel disponível${isTruthyFlag(vehicle.desequipada) ? ' desequipada desequipadas' : ''}`;
        const hay = [
          vehicle.prefixo,
          vehicle.placa,
          vehicle.modelo,
          normalizeVehicleType(vehicle.tipo_veiculo, vehicle.modelo),
          vehicle.unidade,
          vehicle.dieletrico_laudo,
          vehicle.tacografo_laudo,
          vehicle.acustico_laudo,
          vehicle.observacoes,
          opSearchText,
          isTruthyFlag(vehicle.reserva) ? 'reserva viatura reserva' : ''
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }

      if (state.systemFilter !== 'all') {
        const sysEval = evals[state.systemFilter];
        if (state.statusFilter !== 'all') {
          return sysEval.status === state.statusFilter;
        }
        return true;
      }

      if (state.statusFilter !== 'all') {
        return overallStatus === state.statusFilter;
      }

      return true;
    });

    filtered.sort((a, b) => {
      if (state.sortBy === 'urgency' || state.sortBy.startsWith('only-')) {
        const rankA = state.systemFilter !== 'all' ? a.evals[state.systemFilter].rank : a.minRank;
        const rankB = state.systemFilter !== 'all' ? b.evals[state.systemFilter].rank : b.minRank;
        if (rankA !== rankB) return rankA - rankB;
        return (a.vehicle.prefixo || '').localeCompare(b.vehicle.prefixo || '', 'pt-BR', { numeric: true });
      }
      if (state.sortBy === 'prefixo') {
        return (a.vehicle.prefixo || '').localeCompare(b.vehicle.prefixo || '', 'pt-BR', { numeric: true });
      }
      if (state.sortBy === 'placa') {
        return (a.vehicle.placa || '').localeCompare(b.vehicle.placa || '', 'pt-BR');
      }
      if (state.sortBy === 'unidade') {
        return (a.vehicle.unidade || '').localeCompare(b.vehicle.unidade || '', 'pt-BR');
      }
      return 0;
    });

    return filtered;
  }

  function renderSystemCellHTML(vehicle, sys, ev) {
    const laudo = vehicle[`${sys.key}_laudo`];
    const dimmed = state.systemFilter !== 'all' && state.systemFilter !== sys.key;
    return `
      <div class="sys-cell" style="${dimmed ? 'opacity:0.45' : ''}">
        <div class="sys-cell-top">
          <span class="status-pill status-${ev.status}">${esc(ev.pillText)}</span>
          <button type="button" class="quick-renew-btn" data-action="renew" data-id="${esc(vehicle.id)}" data-sys="${sys.key}" title="Renovar ${sys.label}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
            Renovar
          </button>
        </div>
        <span class="sys-date-line">${esc(ev.dateFormatted)}</span>
        ${laudo ? `<span class="sys-laudo">${sys.docLabel}: ${esc(laudo)}</span>` : ''}
      </div>
    `;
  }

  function renderBoard() {
    const loadingEl = document.getElementById('loading-state');
    const emptyEl = document.getElementById('empty-state');
    const tableWrap = document.getElementById('table-wrapper');
    const cardsWrap = document.getElementById('cards-wrapper');
    const tbody = document.getElementById('fleet-tbody');
    const resultsCount = document.getElementById('results-count');
    const clearBtn = document.getElementById('btn-clear-filters');
    const clearAllBtn = document.getElementById('btn-clear-all');

    const hasActiveFilter =
      state.statusFilter !== 'all' ||
      state.systemFilter !== 'all' ||
      state.availabilityFilter !== 'all' ||
      state.vehicleTypeFilter !== 'all' ||
      state.search.trim() !== '';
    clearBtn.hidden = !hasActiveFilter;
    clearAllBtn.hidden = state.loading || state.vehicles.length === 0;

    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.systemFilter === state.systemFilter);
    });

    if (state.loading) {
      loadingEl.hidden = false;
      emptyEl.hidden = true;
      tableWrap.hidden = true;
      cardsWrap.hidden = true;
      resultsCount.textContent = 'Conectando ao Firebase...';
      return;
    }

    loadingEl.hidden = true;
    const rows = getFilteredVehicles();

    if (state.vehicles.length === 0) {
      resultsCount.textContent = '0 viaturas cadastradas';
      tableWrap.hidden = true;
      cardsWrap.hidden = true;
      emptyEl.hidden = false;
      document.getElementById('empty-title').textContent = 'Nenhuma viatura cadastrada';
      document.getElementById('empty-desc').textContent = 'Cadastre a primeira viatura abaixo — tudo fica salvo automaticamente no Firebase em tempo real.';
      const emptyBtn = document.getElementById('btn-empty-action');
      emptyBtn.textContent = 'Cadastrar primeira viatura';
      emptyBtn.dataset.emptyAction = 'new';
      return;
    }

    if (rows.length === 0) {
      resultsCount.textContent = `0 de ${state.vehicles.length} viaturas exibidas`;
      tableWrap.hidden = true;
      cardsWrap.hidden = true;
      emptyEl.hidden = false;
      document.getElementById('empty-title').textContent = 'Nenhuma viatura corresponde ao filtro';
      document.getElementById('empty-desc').textContent = 'Limpe os filtros ou ajuste o termo de busca para visualizar toda a frota.';
      const emptyBtn = document.getElementById('btn-empty-action');
      emptyBtn.textContent = 'Limpar filtros';
      emptyBtn.dataset.emptyAction = 'clear';
      return;
    }

    emptyEl.hidden = true;
    tableWrap.hidden = false;
    cardsWrap.hidden = false;
    resultsCount.textContent = rows.length === state.vehicles.length
      ? `${rows.length} viatura(s) monitorada(s)`
      : `Exibindo ${rows.length} de ${state.vehicles.length} viaturas`;

    // Render Desktop Table
    const renderOpBadge = (opStatus, isDesequipada, isReserva) => {
      const badges = [];
      if (isReserva) {
        badges.push(`
          <span class="reserva-badge">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
            </svg>
            Viatura reserva
          </span>`);
      }
      if (opStatus === 'recolhido') {
        badges.push(`
          <span class="maintenance-badge">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="1" y="3" width="15" height="13" rx="2"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/>
            </svg>
            Recolhido · Oficina externa
          </span>`);
      } else if (opStatus === 'manutencao') {
        badges.push(`
          <span class="maintenance-badge">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
            </svg>
            Em manutenção · Oficina móvel
          </span>`);
      } else if (isDesequipada) {
        badges.push(`
          <span class="desequipada-badge">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
            </svg>
            Viatura desequipada
          </span>`);
      }
      return badges.length > 0 ? `<div class="op-badges-row">${badges.join('')}</div>` : '';
    };

    tbody.innerHTML = rows.map(({ vehicle, evals, overallStatus }) => {
      const plateFormatted = formatPlate(vehicle.placa);
      const opStatus = getVehicleOperationalStatus(vehicle);
      const isDesequipada = isTruthyFlag(vehicle.desequipada);
      const isReserva = isTruthyFlag(vehicle.reserva);
      const inMaint = opStatus !== 'pronto';
      const rowHighlightClass = inMaint ? ' row-maintenance' : (isReserva ? ' row-reserva' : '');
      return `
        <tr class="row-${overallStatus}${rowHighlightClass}">
          <td>
            <div class="vehicle-id-top">
              <span class="vehicle-prefixo">${esc(vehicle.prefixo || 'Sem prefixo')}</span>
              <span class="mercosul-plate" aria-label="Placa ${esc(plateFormatted)}">
                <span class="mercosul-plate-bar">BRASIL</span>
                <span class="mercosul-plate-code">${esc(plateFormatted)}</span>
              </span>
            </div>
            ${renderOpBadge(opStatus, isDesequipada, isReserva)}
            <div class="vehicle-meta">
              ${vehicle.modelo ? `<span>${esc(vehicle.modelo)}</span>` : ''}
              ${vehicle.unidade ? `<span class="vehicle-unidade">${esc(vehicle.unidade)}</span>` : ''}
            </div>
            ${vehicle.observacoes ? `<div class="vehicle-obs-badge" title="${esc(vehicle.observacoes)}">${esc(vehicle.observacoes)}</div>` : ''}
          </td>
          <td>${renderSystemCellHTML(vehicle, SYSTEMS[0], evals.dieletrico)}</td>
          <td>${renderSystemCellHTML(vehicle, SYSTEMS[1], evals.tacografo)}</td>
          <td>${renderSystemCellHTML(vehicle, SYSTEMS[2], evals.acustico)}</td>
          <td>
            <div class="row-actions">
              <button type="button" class="btn btn-ghost btn-icon" data-action="edit" data-id="${esc(vehicle.id)}" title="Editar viatura" aria-label="Editar ${esc(vehicle.prefixo)}">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
              </button>
              <button type="button" class="btn btn-ghost-danger btn-icon" data-action="delete" data-id="${esc(vehicle.id)}" title="Excluir viatura" aria-label="Excluir ${esc(vehicle.prefixo)}">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    // Render Mobile Cards
    cardsWrap.innerHTML = rows.map(({ vehicle, evals, overallStatus }) => {
      const plateFormatted = formatPlate(vehicle.placa);
      const opStatus = getVehicleOperationalStatus(vehicle);
      const isDesequipada = isTruthyFlag(vehicle.desequipada);
      const isReserva = isTruthyFlag(vehicle.reserva);
      const inMaint = opStatus !== 'pronto';
      const cardHighlightClass = inMaint ? ' row-maintenance' : (isReserva ? ' row-reserva' : '');
      const sysRows = SYSTEMS.map((sys) => {
        const ev = evals[sys.key];
        const laudo = vehicle[`${sys.key}_laudo`];
        return `
          <div class="card-sys-row">
            <div class="card-sys-left">
              <span class="card-sys-label">${sys.label}</span>
              <span class="sys-date-line">${esc(ev.dateFormatted)}${laudo ? ` · ${esc(laudo)}` : ''}</span>
            </div>
            <div class="card-sys-right">
              <span class="status-pill status-${ev.status}">${esc(ev.pillText)}</span>
              <button type="button" class="btn btn-xs btn-secondary" data-action="renew" data-id="${esc(vehicle.id)}" data-sys="${sys.key}">Renovar</button>
            </div>
          </div>
        `;
      }).join('');

      return `
        <article class="vehicle-card row-${overallStatus}${cardHighlightClass}">
          <div class="card-head">
            <div>
              <div class="vehicle-prefixo">${esc(vehicle.prefixo || 'Sem prefixo')}</div>
              ${renderOpBadge(opStatus, isDesequipada, isReserva)}
              <div class="vehicle-meta">
                ${vehicle.modelo ? `<span>${esc(vehicle.modelo)}</span>` : ''}
                ${vehicle.unidade ? `<span class="vehicle-unidade">${esc(vehicle.unidade)}</span>` : ''}
              </div>
            </div>
            <span class="mercosul-plate">
              <span class="mercosul-plate-bar">BRASIL</span>
              <span class="mercosul-plate-code">${esc(plateFormatted)}</span>
            </span>
          </div>
          ${vehicle.observacoes ? `<div class="vehicle-obs-badge">${esc(vehicle.observacoes)}</div>` : ''}
          <div class="card-systems">${sysRows}</div>
          <div class="card-foot">
            <button type="button" class="btn btn-sm btn-secondary" data-action="edit" data-id="${esc(vehicle.id)}">Editar</button>
            <button type="button" class="btn btn-sm btn-ghost-danger" data-action="delete" data-id="${esc(vehicle.id)}">Excluir</button>
          </div>
        </article>
      `;
    }).join('');
  }

  function renderAll() {
    renderSyncStatus();
    renderSemaphore();
    renderCharts();
    renderBoard();
  }

  // ---------- Drawer: Cadastrar / Editar Viatura ----------
  function updateFormPreview(sysKey) {
    const input = document.getElementById(`field-${sysKey}-venc`);
    const badge = document.getElementById(`preview-${sysKey}`);
    const ev = evaluateSystem(input.value);
    badge.className = `preview-badge status-${ev.status}`;
    badge.textContent = ev.pillText;
  }

  function updateMaintenanceToggleUI() {
    const sel = document.getElementById('field-situacao-operacional');
    const reservaChk = document.getElementById('field-reserva');
    const card = document.getElementById('maintenance-toggle-card');
    const deseqWrap = document.getElementById('desequipada-wrap');
    if (sel && card) {
      const isUnavailable = sel.value !== 'pronto';
      const isReserva = Boolean(reservaChk && reservaChk.checked);
      card.classList.toggle('is-active', isUnavailable);
      card.classList.toggle('is-reserva', !isUnavailable && isReserva);
      if (deseqWrap) deseqWrap.hidden = isUnavailable;
    }
  }

  function openVehicleDrawer(vehicle = null) {
    const drawer = document.getElementById('vehicle-drawer');
    const isEdit = Boolean(vehicle);

    document.getElementById('drawer-title').textContent = isEdit
      ? `Editar ${vehicle.prefixo}`
      : 'Cadastrar viatura';
    document.getElementById('btn-save-vehicle').textContent = isEdit
      ? 'Salvar alterações'
      : 'Salvar viatura';

    document.getElementById('field-id').value = isEdit ? vehicle.id : '';
    document.getElementById('field-prefixo').value = isEdit ? (vehicle.prefixo || '') : '';
    document.getElementById('field-placa').value = isEdit ? (vehicle.placa || '') : '';
    document.getElementById('field-modelo').value = isEdit ? (vehicle.modelo || '') : '';
    document.getElementById('field-tipo-veiculo').value = isEdit
      ? normalizeVehicleType(vehicle.tipo_veiculo, vehicle.modelo)
      : 'Caminhão';
    document.getElementById('field-unidade').value = isEdit ? (vehicle.unidade || '') : '';
    document.getElementById('field-situacao-operacional').value = isEdit
      ? getVehicleOperationalStatus(vehicle)
      : 'pronto';
    document.getElementById('field-desequipada').checked = isEdit ? isTruthyFlag(vehicle.desequipada) : false;
    document.getElementById('field-reserva').checked = isEdit ? isTruthyFlag(vehicle.reserva) : false;
    updateMaintenanceToggleUI();
    document.getElementById('field-dieletrico-realizacao').value = '';
    document.getElementById('field-dieletrico-venc').value = isEdit ? (vehicle.dieletrico_vencimento || '') : '';
    document.getElementById('field-dieletrico-laudo').value = isEdit ? (vehicle.dieletrico_laudo || '') : '';
    document.getElementById('field-tacografo-realizacao').value = '';
    document.getElementById('field-tacografo-venc').value = isEdit ? (vehicle.tacografo_vencimento || '') : '';
    document.getElementById('field-tacografo-laudo').value = isEdit ? (vehicle.tacografo_laudo || '') : '';
    document.getElementById('field-acustico-realizacao').value = '';
    document.getElementById('field-acustico-venc').value = isEdit ? (vehicle.acustico_vencimento || '') : '';
    document.getElementById('field-acustico-laudo').value = isEdit ? (vehicle.acustico_laudo || '') : '';
    document.getElementById('field-observacoes').value = isEdit ? (vehicle.observacoes || '') : '';

    SYSTEMS.forEach((s) => updateFormPreview(s.key));

    drawer.hidden = false;
    drawer.setAttribute('aria-hidden', 'false');
    setTimeout(() => document.getElementById('field-prefixo').focus(), 40);
  }

  function closeVehicleDrawer() {
    const drawer = document.getElementById('vehicle-drawer');
    drawer.hidden = true;
    drawer.setAttribute('aria-hidden', 'true');
  }

  async function handleSaveVehicle(e) {
    e.preventDefault();
    if (state.saving) return;

    const existingId = document.getElementById('field-id').value.trim();
    const isEdit = Boolean(existingId);

    const sitOp = document.getElementById('field-situacao-operacional').value || 'pronto';
    const payload = {
      id: existingId || `vtr-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      prefixo: document.getElementById('field-prefixo').value.trim(),
      placa: formatPlate(document.getElementById('field-placa').value.trim()),
      modelo: document.getElementById('field-modelo').value.trim(),
      tipo_veiculo: document.getElementById('field-tipo-veiculo').value || 'Caminhão',
      unidade: document.getElementById('field-unidade').value.trim(),
      situacao_operacional: sitOp,
      em_manutencao: sitOp !== 'pronto',
      desequipada: sitOp === 'pronto' ? document.getElementById('field-desequipada').checked : false,
      reserva: document.getElementById('field-reserva').checked,
      dieletrico_vencimento: document.getElementById('field-dieletrico-venc').value.trim(),
      dieletrico_laudo: document.getElementById('field-dieletrico-laudo').value.trim(),
      tacografo_vencimento: document.getElementById('field-tacografo-venc').value.trim(),
      tacografo_laudo: document.getElementById('field-tacografo-laudo').value.trim(),
      acustico_vencimento: document.getElementById('field-acustico-venc').value.trim(),
      acustico_laudo: document.getElementById('field-acustico-laudo').value.trim(),
      observacoes: document.getElementById('field-observacoes').value.trim(),
      atualizado_em: new Date().toISOString()
    };

    if (!payload.prefixo || !payload.placa || payload.placa === 'SEM PLACA') {
      showToast('Preencha o prefixo e a placa da viatura.', 'warning');
      return;
    }

    const saveBtn = document.getElementById('btn-save-vehicle');
    const originalText = saveBtn.textContent;
    state.saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = 'Salvando...';

    try {
      await firestoreSaveVehicle(payload);
      closeVehicleDrawer();
      renderAll();
      showToast(
        hasFirebaseConfigured()
          ? (isEdit ? 'Viatura atualizada no Firebase.' : 'Viatura salva no Firebase.')
          : (isEdit ? 'Viatura atualizada localmente.' : 'Viatura cadastrada localmente.'),
        'success'
      );
    } catch (err) {
      showToast(`Erro ao salvar: ${formatFirebaseError(err)}`, 'error');
    } finally {
      state.saving = false;
      saveBtn.disabled = false;
      saveBtn.textContent = originalText;
    }
  }

  // ---------- Modal: Renovação Rápida ----------
  function highlightRenewPreset(months) {
    document.querySelectorAll('[data-renew-months]').forEach((btn) => {
      btn.classList.toggle('btn-preset-default', Number(btn.dataset.renewMonths) === months);
    });
  }

  function openRenewModal(vehicleId, sysKey) {
    const vehicle = state.vehicles.find((v) => v.id === vehicleId);
    const sys = SYSTEMS.find((s) => s.key === sysKey);
    if (!vehicle || !sys) return;

    const defaultMonths = getValidityMonths(sysKey);
    const todayISO = toISODate(getTodayStart());

    state.renewTarget = { vehicleId, sysKey, activeMonths: defaultMonths };
    document.getElementById('renew-title').textContent = `Renovar ${sys.label}`;
    const currentVal = vehicle[`${sysKey}_vencimento`];
    document.getElementById('renew-subtitle').textContent =
      `${vehicle.prefixo} (${formatPlate(vehicle.placa)}) · Atual: ${currentVal ? formatDateBR(currentVal) : 'Sem data'}`;

    document.getElementById('renew-rule-help').textContent =
      `Validade padrão de ${sys.label}: ${sys.validityLabel} a partir da data de realização.`;
    document.getElementById('renew-realizacao').value = todayISO;
    document.getElementById('renew-date').value = addMonthsToISO(todayISO, defaultMonths);
    document.getElementById('renew-laudo').value = vehicle[`${sysKey}_laudo`] || '';
    highlightRenewPreset(defaultMonths);

    openModal('renew-modal');
  }

  async function handleConfirmRenew(e) {
    e.preventDefault();
    if (!state.renewTarget || state.saving) return;

    const { vehicleId, sysKey } = state.renewTarget;
    const vehicle = state.vehicles.find((v) => v.id === vehicleId);
    if (!vehicle) return;

    const newDate = document.getElementById('renew-date').value.trim();
    const newLaudo = document.getElementById('renew-laudo').value.trim();
    if (!newDate) return;

    const updated = {
      ...vehicle,
      [`${sysKey}_vencimento`]: newDate,
      [`${sysKey}_laudo`]: newLaudo,
      atualizado_em: new Date().toISOString()
    };

    const btn = document.getElementById('btn-confirm-renew');
    state.saving = true;
    btn.disabled = true;
    btn.textContent = 'Salvando...';

    try {
      await firestoreSaveVehicle(updated);
      const sysLabel = SYSTEMS.find((s) => s.key === sysKey)?.label || '';
      closeModal('renew-modal');
      renderAll();
      showToast(`${sysLabel} de ${vehicle.prefixo} renovado até ${formatDateBR(newDate)}.`, 'success');
    } catch (err) {
      showToast(`Erro ao renovar: ${formatFirebaseError(err)}`, 'error');
    } finally {
      state.saving = false;
      btn.disabled = false;
      btn.textContent = 'Confirmar renovação';
    }
  }

  // ---------- Modal: Excluir Viatura ----------
  function openDeleteModal(vehicleId) {
    const vehicle = state.vehicles.find((v) => v.id === vehicleId);
    if (!vehicle) return;
    state.pendingDeleteId = vehicleId;
    document.getElementById('delete-message').textContent =
      `Excluir a viatura ${vehicle.prefixo} (${formatPlate(vehicle.placa)})? Esta ação remove o registro do Firebase e não pode ser desfeita.`;
    openModal('delete-modal');
  }

  async function handleConfirmDelete() {
    if (!state.pendingDeleteId || state.saving) return;
    const id = state.pendingDeleteId;
    const btn = document.getElementById('btn-confirm-delete');

    state.saving = true;
    btn.disabled = true;
    btn.textContent = 'Excluindo...';

    try {
      await firestoreDeleteVehicle(id);
      closeModal('delete-modal');
      renderAll();
      showToast('Viatura excluída.', 'success');
    } catch (err) {
      showToast(`Erro ao excluir: ${formatFirebaseError(err)}`, 'error');
    } finally {
      state.saving = false;
      btn.disabled = false;
      btn.textContent = 'Excluir viatura';
      state.pendingDeleteId = null;
    }
  }

  // ---------- Modal: Limpar Tudo ----------
  function openClearAllModal() {
    const count = state.vehicles.length;
    if (count === 0) return;

    document.getElementById('clear-all-message').textContent = hasFirebaseConfigured()
      ? `Apagar todas as ${count} viatura(s) salvas no Firebase para começar a digitar do zero?`
      : `Apagar todas as ${count} viatura(s) cadastradas para começar a digitar do zero?`;

    document.getElementById('clear-all-disconnect-wrap').hidden = true;
    openModal('clear-all-modal');
  }

  async function handleConfirmClearAll() {
    if (state.saving) return;
    const btn = document.getElementById('btn-confirm-clear-all');

    state.saving = true;
    btn.disabled = true;
    btn.textContent = 'Limpando...';

    try {
      await firestoreClearAll();
      state.statusFilter = 'all';
      state.systemFilter = 'all';
      state.availabilityFilter = 'all';
      state.vehicleTypeFilter = 'all';
      state.search = '';
      document.getElementById('search-input').value = '';
      closeModal('clear-all-modal');
      renderAll();
      showToast('Tudo limpo! Pronto para cadastrar do zero.', 'success');
    } catch (err) {
      showToast(`Erro ao limpar tudo: ${formatFirebaseError(err)}`, 'error');
    } finally {
      state.saving = false;
      btn.disabled = false;
      btn.textContent = 'Limpar tudo';
    }
  }

  // ---------- Modal: Status do Firebase & Importação ----------
  function openDatabaseModal() {
    const fbCfg = getFirebaseConfig();
    const base = getActiveBase();
    const badge = document.getElementById('modal-conn-badge');
    const desc = document.getElementById('modal-conn-desc');

    document.getElementById('alert-days-input').value = getAlertDays();

    badge.classList.remove('is-connected');
    if (state.connectionError) {
      badge.textContent = 'Erro de conexão';
      desc.textContent = state.connectionErrorDetail || 'Não foi possível conectar ao Firebase Firestore.';
    } else if (state.firebaseConnected && fbCfg) {
      badge.textContent = `Firebase online · ${base.code}`;
      badge.classList.add('is-connected');
      desc.textContent = `Base ${base.code} conectada à coleção isolada "${getCollectionName()}" no projeto ${fbCfg.projectId}. Todos os cadastros, renovações e observações ficam salvos automaticamente.`;
    } else {
      badge.textContent = 'Armazenamento local';
      desc.textContent = 'Firebase não configurado ou sem conexão com a internet.';
    }

    openModal('sheets-modal');
  }

  function handleSaveSettings(e) {
    e.preventDefault();
    const daysVal = parseInt(document.getElementById('alert-days-input').value, 10);
    if (!Number.isNaN(daysVal) && daysVal >= 1 && daysVal <= 180) {
      localStorage.setItem(getAlertDaysStorageKey(), String(daysVal));
    }
    closeModal('sheets-modal');
    renderAll();
    showToast(`Alerta amarelo configurado para ${getAlertDays()} dias.`, 'success');
  }

  async function handleImportSheetToFirebase() {
    const urlInput = document.getElementById('sheets-url-input').value.trim();
    if (!urlInput) {
      showToast('Cole o link da planilha do Google Sheets acima antes de importar.', 'warning');
      return;
    }

    const btn = document.getElementById('btn-import-sheet-to-firebase');
    btn.disabled = true;
    btn.textContent = 'Importando...';

    try {
      const vehicles = await fetchGoogleSheetCSV(urlInput);
      if (vehicles.length === 0) {
        showToast('Nenhuma viatura encontrada na planilha informada.', 'warning');
        return;
      }
      await firestoreBatchImport(vehicles);
      document.getElementById('sheets-url-input').value = '';
      closeModal('sheets-modal');
      renderAll();
      showToast(`${vehicles.length} viatura(s) importada(s) e salva(s) no Firebase!`, 'success');
    } catch (err) {
      showToast(`Erro ao importar planilha: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Importar para o Firebase';
    }
  }

  // ---------- Helpers de Modal ----------
  function openModal(id) {
    const el = document.getElementById(id);
    el.hidden = false;
    el.setAttribute('aria-hidden', 'false');
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    el.hidden = true;
    el.setAttribute('aria-hidden', 'true');
  }

  // ---------- Exportar Planilha (Excel / CSV / PDF / Backup JSON) ----------
  function csvCell(val) {
    const str = String(val ?? '').replace(/\r?\n/g, ' ').trim();
    if (/[;"\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  function statusLabelBR(status) {
    if (status === 'expired') return 'Vencido';
    if (status === 'warning') return 'A vencer';
    if (status === 'ok') return 'Em dia';
    return 'Sem data';
  }

  function exportSpreadsheetCSV() {
    const rows = getFilteredVehicles();
    if (rows.length === 0) {
      showToast('Não há viaturas na lista atual para exportar.', 'warning');
      return;
    }

    const headers = [
      'Prefixo',
      'Placa',
      'Modelo / Equipamento',
      'Tipo de Veículo',
      'Base / Unidade',
      'Situação Operacional',
      'Viatura Reserva',
      'Status Geral',
      'Dielétrico - Vencimento',
      'Dielétrico - Situação',
      'Dielétrico - Laudo',
      'Tacógrafo - Vencimento',
      'Tacógrafo - Situação',
      'Tacógrafo - Certificado',
      'Acústico - Vencimento',
      'Acústico - Situação',
      'Acústico - Laudo',
      'Observações'
    ];

    const lines = [headers.map(csvCell).join(';')];

    for (const { vehicle, evals, overallStatus } of rows) {
      const cols = [
        vehicle.prefixo || '',
        formatPlate(vehicle.placa),
        vehicle.modelo || '',
        normalizeVehicleType(vehicle.tipo_veiculo, vehicle.modelo),
        vehicle.unidade || '',
        getVehicleOperationalStatus(vehicle) === 'recolhido'
          ? 'Recolhido (Oficina externa)'
          : getVehicleOperationalStatus(vehicle) === 'manutencao'
            ? 'Em Manutenção (Oficina móvel)'
            : (isTruthyFlag(vehicle.desequipada) ? 'Pronto para Uso (Desequipada)' : 'Pronto para Uso'),
        isTruthyFlag(vehicle.reserva) ? 'Sim' : 'Não',
        statusLabelBR(overallStatus),
        vehicle.dieletrico_vencimento ? formatDateBR(vehicle.dieletrico_vencimento) : '',
        evals.dieletrico.pillText,
        vehicle.dieletrico_laudo || '',
        vehicle.tacografo_vencimento ? formatDateBR(vehicle.tacografo_vencimento) : '',
        evals.tacografo.pillText,
        vehicle.tacografo_laudo || '',
        vehicle.acustico_vencimento ? formatDateBR(vehicle.acustico_vencimento) : '',
        evals.acustico.pillText,
        vehicle.acustico_laudo || '',
        vehicle.observacoes || ''
      ];
      lines.push(cols.map(csvCell).join(';'));
    }

    const csvContent = '\uFEFF' + lines.join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);

    const todayStr = toISODate(getTodayStart());
    const baseSlug = getActiveBase().key;
    const link = document.createElement('a');
    link.href = url;
    link.download = `controle-viaturas-${baseSlug}-${todayStr}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    const isFiltered = rows.length !== state.vehicles.length;
    showToast(
      isFiltered
        ? `Planilha exportada com ${rows.length} viatura(s) filtrada(s).`
        : `Planilha exportada com ${rows.length} viatura(s).`,
      'success'
    );
  }

  function exportBackupJSON() {
    if (state.vehicles.length === 0) {
      showToast('Não há viaturas cadastradas para exportar backup.', 'warning');
      return;
    }

    const payload = {
      exportado_em: new Date().toISOString(),
      alerta_dias: getAlertDays(),
      total_viaturas: state.vehicles.length,
      viaturas: state.vehicles
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const todayStr = toISODate(getTodayStart());
    const baseSlug = getActiveBase().key;
    const link = document.createElement('a');
    link.href = url;
    link.download = `backup-viaturas-${baseSlug}-${todayStr}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    showToast(`Backup JSON exportado (${state.vehicles.length} viaturas).`, 'success');
  }

  function setExportMenuOpen(open) {
    const wrap = document.getElementById('export-menu-wrap');
    const menu = document.getElementById('export-menu');
    const toggle = document.getElementById('btn-export-toggle');
    if (!wrap || !menu || !toggle) return;
    wrap.classList.toggle('is-open', open);
    menu.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  }

  // ---------- Eventos ----------
  function bindEvents() {
    document.getElementById('btn-export-toggle').addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = document.getElementById('export-menu');
      setExportMenuOpen(menu.hidden);
    });

    document.getElementById('btn-export-csv').addEventListener('click', () => {
      setExportMenuOpen(false);
      exportSpreadsheetCSV();
    });

    document.getElementById('btn-export-print').addEventListener('click', () => {
      setExportMenuOpen(false);
      window.print();
    });

    document.getElementById('btn-export-json').addEventListener('click', () => {
      setExportMenuOpen(false);
      exportBackupJSON();
    });

    document.addEventListener('click', (e) => {
      const wrap = document.getElementById('export-menu-wrap');
      if (wrap && !wrap.contains(e.target)) {
        setExportMenuOpen(false);
      }
    });

    document.getElementById('btn-new-vehicle').addEventListener('click', () => openVehicleDrawer(null));
    document.getElementById('btn-refresh').addEventListener('click', manualRefresh);
    document.getElementById('btn-sheets-status').addEventListener('click', openDatabaseModal);

    // Filtros do Semáforo
    document.querySelectorAll('.signal-card').forEach((card) => {
      card.addEventListener('click', () => {
        state.statusFilter = card.dataset.statusFilter;
        renderSemaphore();
        renderBoard();
      });
    });

    // Chips rápidos por sistema
    document.querySelectorAll('.system-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const sys = chip.dataset.systemQuick;
        state.systemFilter = state.systemFilter === sys ? 'all' : sys;
        renderSemaphore();
        renderBoard();
      });
    });

    // Filtro segmentado por sistema
    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.systemFilter = btn.dataset.systemFilter;
        renderSemaphore();
        renderBoard();
      });
    });

    // Busca e Ordenação
    document.getElementById('search-input').addEventListener('input', (e) => {
      state.search = e.target.value;
      renderBoard();
    });

    document.getElementById('sort-select').addEventListener('change', (e) => {
      const val = e.target.value;
      state.sortBy = val;
      if (val === 'only-caminhao') {
        state.vehicleTypeFilter = 'Caminhão';
      } else if (val === 'only-picape') {
        state.vehicleTypeFilter = 'Picape';
      } else if (val === 'only-operacional') {
        state.vehicleTypeFilter = 'operacional';
      } else {
        state.vehicleTypeFilter = 'all';
      }
      renderCharts();
      renderBoard();
    });

    document.getElementById('btn-clear-filters').addEventListener('click', () => {
      state.statusFilter = 'all';
      state.systemFilter = 'all';
      state.availabilityFilter = 'all';
      state.vehicleTypeFilter = 'all';
      state.sortBy = 'urgency';
      state.search = '';
      document.getElementById('search-input').value = '';
      document.getElementById('sort-select').value = 'urgency';
      renderAll();
    });

    document.getElementById('btn-empty-action').addEventListener('click', (e) => {
      if (e.currentTarget.dataset.emptyAction === 'clear') {
        state.statusFilter = 'all';
        state.systemFilter = 'all';
        state.availabilityFilter = 'all';
        state.vehicleTypeFilter = 'all';
        state.sortBy = 'urgency';
        state.search = '';
        document.getElementById('search-input').value = '';
        document.getElementById('sort-select').value = 'urgency';
        renderAll();
      } else {
        openVehicleDrawer(null);
      }
    });

    // Interação dos Cards Operacionais + Gráficos (Legenda da Rosca + Clique nas Barras)
    document.querySelectorAll('[data-ops-filter]').forEach((card) => {
      card.addEventListener('click', () => {
        const target = card.dataset.opsFilter;
        state.availabilityFilter = state.availabilityFilter === target ? 'all' : target;
        renderCharts();
        renderBoard();
      });
    });

    document.querySelectorAll('[data-avail-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.availFilter;
        state.availabilityFilter = state.availabilityFilter === target ? 'all' : target;
        renderCharts();
        renderBoard();
      });
    });

    const tracksContainer = document.getElementById('capacity-tracks');
    const toggleBarType = (barEl) => {
      if (!barEl) return;
      const tipo = barEl.dataset.barType;
      state.vehicleTypeFilter = state.vehicleTypeFilter === tipo ? 'all' : tipo;
      const sortSel = document.getElementById('sort-select');
      if (sortSel) {
        if (state.vehicleTypeFilter === 'Caminhão') {
          sortSel.value = 'only-caminhao';
          state.sortBy = 'only-caminhao';
        } else if (state.vehicleTypeFilter === 'Picape') {
          sortSel.value = 'only-picape';
          state.sortBy = 'only-picape';
        } else {
          sortSel.value = 'urgency';
          state.sortBy = 'urgency';
        }
      }
      renderCharts();
      renderBoard();
    };
    tracksContainer.addEventListener('click', (e) => toggleBarType(e.target.closest('[data-bar-type]')));

    // Delegação de ações na tabela e cards mobile
    document.querySelector('.fleet-board').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;

      if (action === 'edit') {
        const vehicle = state.vehicles.find((v) => v.id === id);
        if (vehicle) openVehicleDrawer(vehicle);
      } else if (action === 'delete') {
        openDeleteModal(id);
      } else if (action === 'renew') {
        openRenewModal(id, btn.dataset.sys);
      }
    });

    // Drawer: fechar & formulário
    document.querySelectorAll('[data-close-drawer]').forEach((btn) => {
      btn.addEventListener('click', closeVehicleDrawer);
    });
    document.getElementById('vehicle-drawer').addEventListener('click', (e) => {
      if (e.target.id === 'vehicle-drawer') closeVehicleDrawer();
    });
    document.getElementById('vehicle-form').addEventListener('submit', handleSaveVehicle);
    document.getElementById('field-situacao-operacional').addEventListener('change', updateMaintenanceToggleUI);
    document.getElementById('field-reserva').addEventListener('change', updateMaintenanceToggleUI);

    // Previews ao vivo e cálculo automático a partir da data de realização
    SYSTEMS.forEach((sys) => {
      document.getElementById(`field-${sys.key}-realizacao`).addEventListener('input', (e) => {
        const val = e.target.value;
        if (!val) return;
        const vencInput = document.getElementById(`field-${sys.key}-venc`);
        vencInput.value = addMonthsToISO(val, getValidityMonths(sys.key));
        updateFormPreview(sys.key);
      });

      document.getElementById(`field-${sys.key}-venc`).addEventListener('input', () => {
        updateFormPreview(sys.key);
      });
    });

    // Modal Renovação Rápida
    document.getElementById('renew-realizacao').addEventListener('input', (e) => {
      if (!state.renewTarget || !e.target.value) return;
      const months = state.renewTarget.activeMonths || getValidityMonths(state.renewTarget.sysKey);
      document.getElementById('renew-date').value = addMonthsToISO(e.target.value, months);
    });

    document.querySelectorAll('[data-renew-months]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const months = Number(btn.dataset.renewMonths);
        const baseISO = document.getElementById('renew-realizacao').value || toISODate(getTodayStart());
        if (state.renewTarget) state.renewTarget.activeMonths = months;
        document.getElementById('renew-date').value = addMonthsToISO(baseISO, months);
        highlightRenewPreset(months);
      });
    });
    document.getElementById('renew-form').addEventListener('submit', handleConfirmRenew);

    // Modal Excluir e Limpar Tudo
    document.getElementById('btn-confirm-delete').addEventListener('click', handleConfirmDelete);
    document.getElementById('btn-clear-all').addEventListener('click', openClearAllModal);
    document.getElementById('btn-confirm-clear-all').addEventListener('click', handleConfirmClearAll);

    // Modal Firebase & Importação
    document.getElementById('sheets-form').addEventListener('submit', handleSaveSettings);
    document.getElementById('btn-import-sheet-to-firebase').addEventListener('click', handleImportSheetToFirebase);

    // Fechar modais via botão ou clique no backdrop
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal(backdrop.id);
      });
    });

    // ESC fecha drawer/modais e menu Exportar
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      setExportMenuOpen(false);
      closeVehicleDrawer();
      ['renew-modal', 'sheets-modal', 'delete-modal', 'clear-all-modal'].forEach(closeModal);
    });
  }

  // ---------- Inicialização ----------
  function init() {
    const base = getActiveBase();
    document.title = base.pageTitle;
    document.getElementById('fleet-title').textContent = base.title;
    const cockpitEyebrow = document.getElementById('cockpit-eyebrow');
    if (cockpitEyebrow) {
      cockpitEyebrow.textContent = `Disponibilidade · ${base.code}`;
    }
    bindEvents();
    initFirebase();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
