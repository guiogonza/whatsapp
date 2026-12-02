// Seguimiento de Torre por Cloud API. Uso: node scripts/pruebas/torre-seguimiento.test.js <raíz del repo con />
// Base de datos, Torre y Meta simulados; el reloj de la "base" lo controla la prueba.
const Module = require('module');
const base = process.argv[2];

process.env.COINTRA_WEBHOOK_URL = 'https://torre.test/api/v1/whatsapp/incoming';
process.env.COINTRA_WEBHOOK_SECRET = 'secreto-torre';
process.env.PUERTO_BOT_SECRET = 'x';

// ── base de datos simulada (solo las consultas de torre-seguimiento) ─────────────────────────────────────────
const reloj = { t: Date.UTC(2026, 11, 1, 15, 0, 0) };           // ms
const MIN = 60000, HORA = 60 * MIN;
let destinatarios = new Map();                                  // telefono -> { plantilla, t }
let reenvios = new Map();                                       // message_id -> fila
let insertsOtros = 0;
const db = {
    logGPSwoxMessage: async () => {},
    query: async (sql, p = []) => {
        if (/CREATE TABLE/.test(sql)) return { rows: [] };
        if (/INSERT INTO torre_destinatarios/.test(sql)) { destinatarios.set(p[0], { plantilla: p[1], t: reloj.t }); return { rows: [] }; }
        if (/SELECT 1 FROM torre_destinatarios/.test(sql)) { const d = destinatarios.get(p[0]); return { rows: d && reloj.t - d.t < p[1] * HORA ? [{ '?column?': 1 }] : [] }; }
        if (/INSERT INTO torre_reenvios/.test(sql)) { if (!reenvios.has(p[0])) reenvios.set(p[0], { message_id: p[0], telefono: p[1], cuerpo: JSON.parse(p[2]), intentos: 0, estado: 'pendiente', creado: reloj.t, proximo: reloj.t + p[3] * MIN }); return { rows: [] }; }
        if (/SELECT message_id, cuerpo, intentos FROM torre_reenvios/.test(sql)) return { rows: [...reenvios.values()].filter(r => r.estado === 'pendiente' && r.proximo <= reloj.t).sort((a, b) => a.proximo - b.proximo) };
        if (/DELETE FROM torre_reenvios WHERE message_id/.test(sql)) { reenvios.delete(p[0]); return { rows: [] }; }
        if (/UPDATE torre_reenvios SET estado = 'fallido', intentos/.test(sql)) { const r = reenvios.get(p[0]); r.estado = 'fallido'; r.intentos = p[1]; return { rows: [] }; }
        if (/UPDATE torre_reenvios SET estado = 'fallido'/.test(sql)) { reenvios.get(p[0]).estado = 'fallido'; return { rows: [] }; }
        if (/UPDATE torre_reenvios SET intentos/.test(sql)) { const r = reenvios.get(p[0]); r.intentos = p[1]; r.proximo = r.creado + p[2] * MIN; return { rows: [] }; }
        if (/DELETE FROM torre_reenvios WHERE creado_at/.test(sql)) { for (const [k, r] of reenvios) if (reloj.t - r.creado > 24 * HORA) reenvios.delete(k); return { rows: [] }; }
        if (/DELETE FROM torre_destinatarios WHERE enviado_at/.test(sql)) { for (const [k, d] of destinatarios) if (reloj.t - d.t > 7 * 24 * HORA) destinatarios.delete(k); return { rows: [] }; }
        insertsOtros++;                                          // webhook_messages u otras escrituras del flujo normal
        return { rows: [] };
    }
};

// ── Torre y Meta simulados ──────────────────────────────────────────────────────────────────────────────────
const llamadasTorre = [];       // { t, body, secreto }
let respuestasTorre = [];       // cola de respuestas: { data } | { status } | { red: true }; vacía = {resultado:'ok'}
const axios = {
    post: async (url, body, opts = {}) => {
        if (url.includes('graph.facebook.com')) return { data: { messages: [{ id: 'wamid.SALIDA' }] } };
        if (url.includes('torre.test')) {
            llamadasTorre.push({ t: reloj.t, body: JSON.parse(JSON.stringify(body)), secreto: opts.headers && opts.headers['X-Internal-Secret'] });
            const r = respuestasTorre.length ? respuestasTorre.shift() : { data: { resultado: 'ok' } };
            if (r.red) { const e = new Error('timeout of 8000ms exceeded'); e.code = 'ECONNABORTED'; throw e; }
            if (r.status) { const e = new Error('Request failed with status code ' + r.status); e.response = { status: r.status }; throw e; }
            return { data: r.data };
        }
        return { data: {} };
    },
    get: async () => ({ data: {} }),
    create: () => ({ get: async () => ({ data: {} }), post: async () => ({ data: {} }) })
};
const flujos = { puerto: 0, encuesta: 0 };
const orig = Module._load;
Module._load = function (r, ...a) {
    if (r === 'axios') return axios;
    if (/database-postgres$/.test(r)) return db;
    if (/puerto-flow$/.test(r)) return { manejar: async () => { flujos.puerto++; return false; } };
    if (/encuesta-bot\/flow$/.test(r)) return { procesarMensajeEntrante: async () => { flujos.encuesta++; return false; } };
    return orig.call(this, r, ...a);
};

// registro de TODO lo que se escribe en logs durante la prueba
const salida = [];
const log0 = console.log, err0 = console.error, warn0 = console.warn;
const capturar = (...x) => salida.push(x.map(String).join(' '));
console.log = console.error = console.warn = capturar;
const webhook = require(base + 'lib/session/webhook.js');
const torre = require(base + 'lib/session/torre-seguimiento.js');
console.log = log0; console.error = err0; console.warn = warn0;

let fallas = 0;
const ok = (n, c, x = '') => { if (!c) fallas++; log0((c ? 'OK    ' : 'FALLA ') + n + (x !== '' ? '  | ' + String(x).replace(/\n+/g, ' ').slice(0, 140) : '')); };
let wamid = 0;
const ENTRANTE = (from, texto, extra = {}) => ({ id: 'wamid.ENT' + (++wamid), from, timestamp: String(Math.floor(reloj.t / 1000)), type: 'text', text: { body: texto }, ...extra });
async function llega(from, texto, extra) {
    const antes = { puerto: flujos.puerto, inserts: insertsOtros, torre: llamadasTorre.length };
    console.log = console.error = console.warn = capturar;
    try {
        await webhook.handleWebhook({ body: { object: 'whatsapp_business_account', entry: [{ id: 'e', changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'pid', display_phone_number: '57315' }, contacts: [{ wa_id: from, profile: { name: 'Conductor' } }], messages: [ENTRANTE(from, texto, extra)] } }] }] } }, { sendStatus() {} });
    } finally { console.log = log0; console.error = err0; console.warn = warn0; }
    return { siguio: flujos.puerto > antes.puerto, guardado: insertsOtros > antes.inserts, llamadas: llamadasTorre.length - antes.torre };
}
const mudo = async f => { console.log = console.error = console.warn = capturar; try { return await f(); } finally { console.log = log0; console.error = err0; console.warn = warn0; } };

(async () => {
    const A = '573001112233', B = '573009998877', C = '573115550000';

    log0('== registro de a quién se le escribió ==');
    await mudo(async () => { await torre.registrarEnvio(A, 'torre_seg_checkin'); await torre.registrarEnvio(B, 'alerta_vehiculo'); await torre.registrarEnvio(C, 'conductor_confirma_salida'); });
    ok('una plantilla torre_* registra al celular', await torre.esDestinatario(A));
    ok('otras plantillas (alerta_vehiculo, etc.) NO registran', !(await torre.esDestinatario(B)) && !(await torre.esDestinatario(C)));
    ok('solo `torre_` al inicio cuenta', torre.esPlantillaTorre('torre_valida_salida_viaje') && !torre.esPlantillaTorre('mi_torre_x') && !torre.esPlantillaTorre(null));

    log0('== respuesta de seguimiento: se reenvía TODO ==');
    const largo = 'Estoy en la vía, llegando a Buenaventura. ' + 'Hay mucho tráfico por el paso. '.repeat(40);
    let r = await llega(A, largo);
    const l = llamadasTorre[llamadasTorre.length - 1];
    ok('texto largo (>1000 caracteres) y sin dígitos: se reenvía completo, sin recortar', r.llamadas === 1 && l.body.message === largo && largo.length > 1000, largo.length + ' caracteres');
    ok('con el secreto interno y los campos nuevos', l.secreto === 'secreto-torre' && /^wamid\.ENT\d+$/.test(l.body.messageId) && l.body.receivedAt === '2026-12-01T15:00:00Z' && l.body.phoneNumber === A && l.body.sessionName === 'cloud-api', JSON.stringify({ ...l.body, message: '…' }));
    ok('Torre lo atendió: no sigue por otros flujos ni se guarda aquí', !r.siguio && !r.guardado);
    r = await llega(A, 'Sí, ya salgo');
    ok('texto corto sin números también se reenvía', r.llamadas === 1 && llamadasTorre[llamadasTorre.length - 1].body.message === 'Sí, ya salgo');
    ok('el mismo texto de otra persona NO se reenvía (sin plantilla torre_*)', (await llega(B, 'Sí, ya salgo')).llamadas === 0);
    ok('ni un texto largo sin números de otra persona', (await llega(C, largo)).llamadas === 0);

    log0('== la regla anterior (manifiesto de 4 dígitos) sigue igual ==');
    r = await llega(B, '4821');
    ok('4 dígitos de cualquier remitente se reenvían', r.llamadas === 1 && llamadasTorre[llamadasTorre.length - 1].body.message === '4821');
    ok('y ahora también llevan messageId y receivedAt', !!llamadasTorre[llamadasTorre.length - 1].body.messageId && !!llamadasTorre[llamadasTorre.length - 1].body.receivedAt);
    r = await llega(B, 'el manifiesto termina en 4821 y ' + 'x'.repeat(200));
    ok('con más de 200 caracteres y sin ser de seguimiento no se reenvía', r.llamadas === 0);

    log0('== "ignorado" sigue su flujo normal ==');
    respuestasTorre = [{ data: { resultado: 'ignorado' } }];
    r = await llega(A, 'hola buenas');
    ok('si Torre responde ignorado, el mensaje sigue por el flujo normal', r.llamadas === 1 && r.siguio && r.guardado);
    respuestasTorre = [{ data: {} }];
    r = await llega(A, 'otra cosa');
    ok('respuesta sin "resultado" también se trata como no atendida', r.siguio);

    log0('== reintentos a 1, 5 y 15 minutos ==');
    llamadasTorre.length = 0; reenvios.clear();
    const t0 = reloj.t;
    respuestasTorre = [{ status: 503 }, { status: 502 }, { red: true }, { data: { resultado: 'ok' } }];
    r = await llega(A, 'paré a almorzar');
    const idMsg = llamadasTorre[0].body.messageId;
    ok('Torre responde 503: se da por atendido (no le contesta otro flujo) y queda en cola', r.llamadas === 1 && !r.siguio && reenvios.size === 1 && reenvios.get(idMsg).proximo === t0 + 1 * MIN);
    await mudo(() => torre.procesarPendientes());
    ok('antes del minuto 1 no reintenta', llamadasTorre.length === 1);
    reloj.t = t0 + 1 * MIN; await mudo(() => torre.procesarPendientes());
    ok('al minuto 1 reintenta (502) con el MISMO messageId y el mismo texto', llamadasTorre.length === 2 && llamadasTorre[1].body.messageId === idMsg && llamadasTorre[1].body.message === 'paré a almorzar' && reenvios.get(idMsg).proximo === t0 + 5 * MIN);
    reloj.t = t0 + 4 * MIN; await mudo(() => torre.procesarPendientes());
    ok('al minuto 4 todavía no', llamadasTorre.length === 2);
    reloj.t = t0 + 5 * MIN; await mudo(() => torre.procesarPendientes());
    ok('al minuto 5 reintenta (sin respuesta de red)', llamadasTorre.length === 3 && reenvios.get(idMsg).proximo === t0 + 15 * MIN);
    reloj.t = t0 + 15 * MIN; await mudo(() => torre.procesarPendientes());
    ok('al minuto 15 reintenta y Torre lo recibe: sale de la cola', llamadasTorre.length === 4 && !reenvios.has(idMsg) && llamadasTorre.every(x => x.body.messageId === idMsg));

    log0('== se agotan los reintentos ==');
    llamadasTorre.length = 0; reenvios.clear(); const t1 = reloj.t;
    respuestasTorre = [{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }];
    await llega(A, 'sin señal');
    for (const m of [1, 5, 15, 20, 30]) { reloj.t = t1 + m * MIN; await mudo(() => torre.procesarPendientes()); }
    const f = [...reenvios.values()][0];
    ok('3 reintentos (1, 5 y 15 min) y luego queda como fallido sin más intentos', llamadasTorre.length === 4 && f.estado === 'fallido' && f.intentos === 3, llamadasTorre.length + ' llamadas, ' + f.estado);
    reloj.t = t1 + 25 * HORA; await mudo(() => torre.procesarPendientes());
    ok('a las 24 h se borra el texto guardado para reintentos', reenvios.size === 0);

    await mudo(() => torre.registrarEnvio(A, 'torre_seg_checkin')); // el reloj avanzó más de 24 h: se le vuelve a escribir
    log0('== error 4xx no se reintenta ==');
    llamadasTorre.length = 0; reenvios.clear();
    respuestasTorre = [{ status: 401 }];
    r = await llega(A, 'no autorizado');
    ok('401: no se encola y el mensaje sigue su flujo', r.llamadas === 1 && reenvios.size === 0 && r.siguio);

    log0('== la regla anterior con Torre caído sigue como antes ==');
    llamadasTorre.length = 0; reenvios.clear();
    respuestasTorre = [{ red: true }];
    r = await llega(B, '9876');
    ok('manifiesto de alguien sin plantilla y Torre caído: sigue su flujo normal y además se reintenta', r.siguio && reenvios.size === 1);

    log0('== persistencia y ventana de 24 h ==');
    delete require.cache[require.resolve(base + 'lib/session/torre-seguimiento.js')];
    console.log = console.error = console.warn = capturar; const torre2 = require(base + 'lib/session/torre-seguimiento.js'); console.log = log0; console.error = err0; console.warn = warn0;
    await mudo(() => torre2.registrarEnvio('573102223344', 'torre_seg_viaje_asignado'));
    delete require.cache[require.resolve(base + 'lib/session/torre-seguimiento.js')];
    console.log = console.error = console.warn = capturar; const torre3 = require(base + 'lib/session/torre-seguimiento.js'); console.log = log0; console.error = err0; console.warn = warn0;
    ok('tras "reiniciar" (módulo nuevo) sigue sabiendo a quién se le escribió', await torre3.esDestinatario('573102223344'));
    reloj.t += 23 * HORA + 50 * MIN; ok('a las 23 h 50 min todavía cuenta', await torre3.esDestinatario('573102223344'));
    reloj.t += 20 * MIN; ok('pasadas las 24 h ya no cuenta', !(await torre3.esDestinatario('573102223344')));
    await mudo(() => torre3.registrarEnvio('573102223344', 'torre_seg_checkin'));
    ok('una plantilla nueva renueva la ventana', await torre3.esDestinatario('573102223344'));

    log0('== medios y otros tipos ==');
    llamadasTorre.length = 0; respuestasTorre = [];
    r = await llega(A, '', { type: 'location', text: undefined, location: { latitude: 1, longitude: 2 } });
    ok('un mensaje que no es texto no va por la vía de texto', r.llamadas === 0);
    delete process.env.COINTRA_WEBHOOK_URL;
    r = await llega(A, 'sin configurar');
    ok('sin COINTRA_WEBHOOK_URL no se reenvía nada', r.llamadas === 0 && r.siguio);
    process.env.COINTRA_WEBHOOK_URL = 'https://torre.test/api/v1/whatsapp/incoming';

    await mudo(() => torre.registrarEnvio(A, 'torre_seg_checkin'));
    log0('== privacidad en los logs ==');
    salida.length = 0; llamadasTorre.length = 0;
    const secreto = 'FRASE-MUY-PERSONAL-12345 vivo en la calle 5 número 38-20';
    respuestasTorre = [{ status: 503 }];
    await llega(A, secreto);
    await mudo(async () => { reloj.t += 2 * MIN; await torre.procesarPendientes(); });
    const todo = salida.join('\n');
    ok('el texto de la respuesta no aparece en ningún log', !todo.includes('FRASE-MUY-PERSONAL') && !todo.includes('calle 5'), salida.length + ' líneas');
    ok('el celular completo no aparece en ningún log del seguimiento', !todo.includes(A), '');
    ok('sí aparece enmascarado (…2233)', todo.includes('***2233'));
    ok('el log de un mensaje normal sigue como siempre (no se ocultó de más)', await (async () => { salida.length = 0; await llega('573004445566', 'hola'); return salida.join('\n').includes('573004445566'); })());

    log0(fallas ? `\n${fallas} FALLAS` : '\nTODO OK');
    process.exit(fallas ? 1 : 0);
})().catch(e => { console.log = log0; log0('ERR', String(e.stack).split('\n').slice(0, 6).join(' | ')); process.exit(1); });
