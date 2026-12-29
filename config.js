/**
 * Configuração do Painel de Controle de Viaturas (Multi-Base Isolada)
 * Banco de dados: Firebase Firestore (1 coleção exclusiva por base)
 *
 * Links de acesso por base:
 * - OTNB-CX (padrão): ./  ou  ./?base=otnb-cx
 * - OTNB-NI:          ./?base=otnb-ni
 * - OTNB-QM:          ./?base=otnb-qm
 */
window.FLEET_CONFIG = {
  // Configuração do seu projeto Firebase
  FIREBASE_CONFIG: {
    apiKey: 'AIzaSyA_ZvcW-Ru71JWQi43Cg9XkOyh2tIF9KC4',
    authDomain: 'controle-veiculos-64b30.firebaseapp.com',
    projectId: 'controle-veiculos-64b30',
    storageBucket: 'controle-veiculos-64b30.firebasestorage.app',
    messagingSenderId: '100543743955',
    appId: '1:100543743955:web:6e7f12c60c9104d2ec1126'
  },

  // Base padrão quando a URL não informa ?base=...
  DEFAULT_BASE: 'otnb-cx',

  // Bases cadastradas (cada uma com sua coleção totalmente isolada no Firestore)
  BASES: {
    'otnb-cx': {
      code: 'OTNB-CX',
      title: 'Controle de Vencimentos da Frota / OTNB-CX',
      pageTitle: 'Controle de Vencimentos da Frota OTNB-CX — Dielétrico, Tacógrafo e Acústico',
      collection: 'viaturas',
      manifest: 'manifest.json?v=20261229',
      aliases: ['cx', 'caxias', 'otnb-cx', 'otnb_cx']
    },
    'otnb-ni': {
      code: 'OTNB-NI',
      title: 'Controle de Vencimentos da Frota / OTNB-NI',
      pageTitle: 'Controle de Vencimentos da Frota OTNB-NI — Dielétrico, Tacógrafo e Acústico',
      collection: 'viaturas_otnb_ni',
      manifest: 'manifest-otnb-ni.json?v=20261229',
      aliases: ['ni', 'novaiguacu', 'nova-iguacu', 'otnb-ni', 'otnb_ni']
    },
    'otnb-qm': {
      code: 'OTNB-QM',
      title: 'Controle de Vencimentos da Frota / OTNB-QM',
      pageTitle: 'Controle de Vencimentos da Frota OTNB-QM — Dielétrico, Tacógrafo e Acústico',
      collection: 'viaturas_otnb_qm',
      manifest: 'manifest-otnb-qm.json?v=20261229',
      aliases: ['qm', 'queimados', 'otnb-qm', 'otnb_qm']
    }
  },

  // Compatibilidade padrão (usada caso BASES não seja encontrada)
  FIRESTORE_COLLECTION: 'viaturas',

  // Quantidade de dias antes do vencimento para acender o alerta amarelo
  ALERT_DAYS: 15,

  // Validade padrão de cada sistema (em meses) para cálculo automático do vencimento
  SYSTEM_VALIDITY_MONTHS: {
    dieletrico: 6,   // 6 meses
    tacografo: 24,   // 2 anos
    acustico: 12     // 1 ano
  },

  // Título padrão exibido no cabeçalho do painel
  FLEET_TITLE: 'Controle de Vencimentos da Frota / OTNB-CX'
};
