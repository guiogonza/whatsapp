// Pruebas del aviso de cierre por inactividad. Uso: node scripts/pruebas/aviso-cierre.test.js <raíz del repo con />
// No toca base de datos, WhatsApp ni GPSwox: todo va simulado.
const Module = require('module');
const base = process.argv[2];

const porBaileys = [];            // [jid, texto, sesion]
const porCloud = [];              // [destino, texto]
const filas = { preop: [], insp: [], encuesta: [] };   // lo que "devuelve" la base en el siguiente DELETE/UPDATE
const consultas = [];
let preopActiva = false;
let sesionListaOk = true;

const db = {
    logGPSwoxMessage: async () => {},
    query: async (sql, params) => {
        consultas.push({ sql, params });
        const tabla = /preop_bot_sesiones/.test(sql) ? 'preop' : /inspeccion_bot_sesiones/.test(sql) ? 'insp' : /encuesta_bot_sesiones/.test(sql) ? 'encuesta' : null;
        if (/^\s*SELECT telefono, datos/.test(sql) && tabla === 'preop') return { rows: preopActiva ? [{ telefono: params[0], datos: {}, inactiva_seg: 1 }] : [] };
        if (/^\s*(DELETE|WITH)/.test(sql) && /RETURNING/.test(sql)) { const r = filas[tabla]; filas[tabla] = []; return { rows: r }; }
        return { rows: [] };
    }
};
const sesionBaileys = (nombre) => ({ state: 'READY', socket: { sendMessage: async (jid, c) => { porBaileys.push([jid, c.text, nombre]); } } });
const orig = Module._load;
Module._load = function (r, ...a) {
    if (/database-postgres$/.test(r)) return db;
    if (/(^|\/)config$/.test(r)) return { BOT_INACTIVIDAD_MIN: 5, BOT_ENCUESTA_INACTIVIDAD_MIN: 30, GPSWOX_SESSION_NAME: 'gpswox-session', GPSWOX_SESSION_NAMES: ['gpswox-session'], SESSION_STATES: { READY: 'READY' }, PUERTO_TRIGGER_KEYWORDS: ['PUERTO'], TURNOS_API_URL: 'http://x', PUERTO_BOT_SECRET: 's', GPSWOX_API_BASE_PRD: 'http://127.0.0.1:1/api', GPSWOX_API_HASH_PRD: 'x' };
    if (/\/index$/.test(r) || r === './index') return { getSession: (n) => (sesionListaOk ? sesionBaileys(n) : null) };
    if (/whatsapp-cloud-api$/.test(r)) return { sendTextMessage: async (t, m) => { porCloud.push([t, m]); return { success: true }; }, sendInteractiveMessage: async () => ({ success: true }) };
    if (/gpswox-operational$/.test(r)) return { processOperationalMessage: async () => false };
    if (/empresa-pref$/.test(r)) return { esEmpresa: e => ['hesego', 'rastrear', 'cointra'].includes(String(e).toLowerCase()), obtener: async () => 'hesego', obtenerOPorDefecto: async () => 'hesego', guardar: async () => {} };
    if (/(^|\/)utils$/.test(r)) return { getCountryFromIP: async () => 'x', getSocketIP: () => null };
    if (r === 'axios') return { create: () => ({ get: async () => ({ data: { transportadoras: [{ id: 1, nombre: 'BGP' }] } }), post: async () => ({ data: {} }) }) };
    return orig.call(this, r, ...a);
};
const log = console.log, warn = console.warn;
console.log = console.warn = () => {};
const aviso = require(base + 'lib/session/aviso-cierre.js');
const gpswox = require(base + 'lib/session/gpswox-session.js');
const preop = require(base + 'lib/session/preop-session.js');
const insp = require(base + 'lib/session/inspeccion-session.js');
const encuesta = require(base + 'lib/session/encuesta-bot/sesiones.js');
const puerto = require(base + 'lib/session/puerto-flow.js');
console.log = log; console.warn = warn;

let fallas = 0;
const ok = (n, c, x = '') => { if (!c) fallas++; log((c ? 'OK    ' : 'FALLA ') + n + (x ? '  | ' + String(x).replace(/\n+/g, ' ').slice(0, 130) : '')); };
const esperar = () => new Promise(r => setTimeout(r, 40));
const mudo = async f => { console.log = console.warn = () => {}; try { return await f(); } finally { console.log = log; console.warn = warn; } };
const MIN = 60000;
let n = 0; const tel = () => `57300555${String(++n).padStart(4, '0')}@s.whatsapp.net`;
const socket = { sendMessage: async () => {}, user: {} };

async function conversacion(palabra) {
    const t = tel();
    await mudo(() => gpswox.processGPSwoxMessage({}, 'gpswox-session', socket, t, palabra, true));
    return t;
}
const envejecer = (t, minutos) => { const c = gpswox.getConversationState(t); c.lastActivity = Date.now() - minutos * MIN; };
const avisosDe = (t) => porBaileys.filter(x => x[0] === t);

(async () => {
    log('== chat de GPSwox ==');
    for (const [palabra, esperada] of [['hesego', 'HESEGO'], ['rastrear', 'RASTREAR'], ['cointra', 'COINTRA']]) {
        const t = await conversacion(palabra); envejecer(t, 6);
        await mudo(async () => { gpswox.hasActiveConversation(t); await esperar(); });
        const a = avisosDe(t);
        ok(`${palabra}: al vencer avisa y dice cómo volver (${esperada})`, a.length === 1 && a[0][1].includes('5 minutos') && a[0][1].includes(`*${esperada}*`), a[0] && a[0][1]);
        await mudo(async () => { gpswox.hasActiveConversation(t); await esperar(); });
        ok(`${palabra}: no avisa dos veces`, avisosDe(t).length === 1);
    }
    let t = await conversacion('hesego'); envejecer(t, 4);
    await mudo(async () => { gpswox.hasActiveConversation(t); await esperar(); });
    ok('a los 4 minutos sigue abierta y sin aviso', avisosDe(t).length === 0 && !!gpswox.getConversationState(t));
    t = await conversacion('hesego'); envejecer(t, 21 * 60);
    await mudo(async () => { gpswox.hasActiveConversation(t); await esperar(); });
    ok('una conversación vieja (21 h) se borra sin escribirle', avisosDe(t).length === 0 && !gpswox.getConversationState(t));
    t = await conversacion('hesego'); await mudo(() => gpswox.processGPSwoxMessage({}, 'gpswox-session', socket, t, 'salir', true));
    await mudo(esperar);
    ok('tras SALIR no hay conversación ni aviso', avisosDe(t).length === 0 && !gpswox.getConversationState(t));
    t = await conversacion('hesego'); envejecer(t, 6); preopActiva = true;
    await mudo(async () => { gpswox.hasActiveConversation(t); await esperar(); });
    ok('si la persona está en el Preoperacional, el menú viejo se cierra sin avisar', avisosDe(t).length === 0);
    preopActiva = false;
    t = await conversacion('hesego'); envejecer(t, 6); sesionListaOk = false;
    await mudo(async () => { gpswox.hasActiveConversation(t); await esperar(); });
    ok('sin sesión de WhatsApp no falla (solo queda en el log)', avisosDe(t).length === 0);
    sesionListaOk = true;

    log('== Preoperacional ==');
    const casos = [[{ jornada: true, tenant: 'rastrear' }, 'COINTRA'], [{ tenant: 'rastrear' }, 'RASTREAR'], [{ tenant: 'hesego' }, 'PREOP']];
    for (const [datos, palabra] of casos) {
        const p = tel(); filas.preop = [{ telefono: p, datos, inactiva_seg: 320 }];
        await mudo(() => preop.cerrarVencidas());
        ok(`preop ${palabra}: avisa con su palabra`, avisosDe(p).length === 1 && avisosDe(p)[0][1].includes(`*${palabra}*`), avisosDe(p)[0] && avisosDe(p)[0][1]);
    }
    let p = tel(); filas.preop = [{ telefono: p, datos: {}, inactiva_seg: 86400 }];
    await mudo(() => preop.cerrarVencidas());
    ok('preop viejo (1 día) se borra sin aviso', avisosDe(p).length === 0);
    p = tel(); aviso.recordar(p, 'otra-sesion'); filas.preop = [{ telefono: p, datos: {}, inactiva_seg: 310 }];
    await mudo(() => preop.cerrarVencidas());
    ok('avisa por la misma sesión por donde escribió', avisosDe(p)[0] && avisosDe(p)[0][2] === 'otra-sesion');

    log('== Inspección ==');
    let i = tel(); filas.insp = [{ telefono: i, datos: { step: 'ESPERANDO_PLACA' }, inactiva_seg: 330 }];
    await mudo(() => insp.cerrarVencidas());
    ok('inspección: avisa con INSPECCION', avisosDe(i)[0] && avisosDe(i)[0][1].includes('5 minutos') && avisosDe(i)[0][1].includes('*INSPECCION*'));
    i = tel(); filas.insp = [{ telefono: i, datos: { step: 'ESPERANDO_FOTOS_VEHICULO' }, inactiva_seg: 30 * 60 + 20 }];
    await mudo(() => insp.cerrarVencidas());
    ok('inspección esperando fotos: aviso propio de 30 minutos', avisosDe(i)[0] && avisosDe(i)[0][1].includes('30 minutos') && avisosDe(i)[0][1].includes('fotos'), avisosDe(i)[0] && avisosDe(i)[0][1]);

    log('== Encuesta ==');
    porCloud.length = 0; filas.encuesta = [{ telefono: '573001112233', inactiva_seg: 30 * 60 + 15 }];
    await mudo(() => encuesta.cerrarVencidas());
    ok('encuesta: avisa por la Cloud API sin ofrecer reiniciar solo', porCloud.length === 1 && porCloud[0][1].includes('30 minutos') && porCloud[0][1].includes('persona encargada'), porCloud[0] && porCloud[0][1]);

    log('== PUERTO ==');
    porCloud.length = 0;
    await mudo(() => puerto.manejar('573009990001', 'PUERTO'));
    porCloud.length = 0;
    const reloj = Date.now; Date.now = () => reloj() + 6 * MIN;
    await mudo(async () => { puerto.limpiarVencidas(); puerto.limpiarVencidas(); await esperar(); });
    Date.now = reloj;
    ok('PUERTO: al vencer avisa una sola vez', porCloud.length === 1 && porCloud[0][1].includes('*PUERTO*'), porCloud[0] && porCloud[0][1]);

    log('== antispam ==');
    const d = tel(); porBaileys.length = 0;
    await mudo(async () => { await aviso.porBaileys(d, 'uno'); await aviso.porBaileys(d, 'dos'); });
    ok('como mucho un aviso por persona por minuto', porBaileys.length === 1);

    log(fallas ? `\n${fallas} FALLAS` : '\nTODO OK');
    process.exit(fallas ? 1 : 0);
})().catch(e => { log('ERR', String(e.stack).split('\n').slice(0, 5).join(' | ')); process.exit(1); });
