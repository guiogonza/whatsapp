// Conversación de Inspección con elección de moto/carro. Uso: node scripts/pruebas/inspeccion-tipo.test.js <raíz del repo con />
// No toca WhatsApp, base de datos ni el backend de inspecciones: todo va simulado.
const Module = require('module');
const base = process.argv[2];

const mensajes = [];
const sesiones = new Map();
const creadas = [];          // inspecciones creadas sin daños
const tokens = [];           // links de fotos pedidos
let sedes = [{ id: 's1', nombre: 'Jamundí' }];
const copia = (o) => JSON.parse(JSON.stringify(o));
const api = {
    getSedes: async () => sedes,
    loginInspeccion: async (placa) => ({ token: 't', vehiculo: { placa } }),
    getInspeccionHoy: async () => ({ exists: false }),
    crearInspeccion: async (t, body) => { creadas.push(copia(body)); return { id: 'i1', porcentaje: 100 }; },
    getUploadToken: async (d) => { tokens.push(copia(d)); return { uploadUrl: 'https://x/insp-fotos?token=abc' }; },
    extractErrorMessage: (e, f) => f
};
const ses = {
    obtenerSesionActiva: async (t) => (sesiones.has(t) ? { telefono: t, datos: copia(sesiones.get(t)) } : null),
    registrarActividad: async () => null,
    abrirSesion: async (t, d) => { sesiones.set(t, copia(d)); },
    actualizarDatos: async (t, d) => { sesiones.set(t, copia(d)); },
    cerrarSesion: async (t) => { sesiones.delete(t); }
};
const orig = Module._load;
Module._load = function (r, ...a) {
    if (/inspeccion-api$/.test(r)) return api;
    if (/inspeccion-session$/.test(r)) return ses;
    if (/messaging$/.test(r)) return { sendMessageWithRetry: async (s, t, m) => { mensajes.push(m); } };
    if (/(^|\/)config$/.test(r)) return { INSP_TRIGGER_KEYWORDS: ['INSPECCION'], INSP_API_URL: 'https://insp', GPSWOX_WEBHOOK_URL: '' };
    return orig.call(this, r, ...a);
};
const flow = require(base + 'lib/session/inspeccion-flow.js');

let fallas = 0;
const ok = (n, c, x = '') => { if (!c) fallas++; console.log((c ? 'OK    ' : 'FALLA ') + n + (x ? '  | ' + String(x).replace(/\n+/g, ' ').slice(0, 120) : '')); };
let n = 0;
function persona() {
    const t = `57300777${String(++n).padStart(4, '0')}@s.whatsapp.net`;
    const di = async (texto) => { mensajes.length = 0; await flow.handleMessage({}, 'gpswox-session', t, texto, null, {}); return mensajes.join(' | '); };
    return { t, di, datos: () => sesiones.get(t), fotos: async () => { mensajes.length = 0; await flow.continuarDespuesDeFotosVehiculo({}, 'gpswox-session', t, { delantera: 'a' }, {}); return mensajes.join(' | '); } };
}
const itemsEn = (texto) => (texto.match(/(?:^|\n)\d+\. [^\n|]+/g) || []).map(s => s.replace(/^\n?\d+\. /, '').trim());

(async () => {
    console.log('== pregunta del tipo ==');
    let p = persona(); let r = await p.di('INSPECCION');
    ok('con una sede pregunta 1 Moto / 2 Carro antes de la placa', r.includes('*1* - Moto') && r.includes('*2* - Carro') && !/escribe la \*placa\*/i.test(r) && p.datos().step === 'ELEGIR_TIPO', r);
    r = await p.di('abc123'); ok('si responde otra cosa vuelve a preguntar', r.includes('No entendí') && r.includes('*1* - Moto') && p.datos().step === 'ELEGIR_TIPO');
    r = await p.di('3'); ok('el 3 no es una opción', r.includes('No entendí'));
    sedes = [{ id: 's1', nombre: 'Jamundí' }, { id: 's2', nombre: 'Buga' }];
    p = persona(); r = await p.di('INSPECCION'); ok('con varias sedes pregunta primero la sede', r.includes('¿En qué sede'));
    r = await p.di('2'); ok('y luego el tipo de vehículo', r.includes('Buga') && r.includes('*1* - Moto') && p.datos().step === 'ELEGIR_TIPO', r);
    sedes = [{ id: 's1', nombre: 'Jamundí' }];

    console.log('== MOTO completa con daños ==');
    p = persona(); await p.di('INSPECCION'); r = await p.di('1');
    ok('moto: pide la placa de la moto', r.includes('placa* de la moto') && r.includes('ABC12D'), r);
    r = await p.di('WQN710'); ok('placa de carro habiendo elegido moto: la rechaza y ofrece cambiar', r.includes('es de *carro*') && r.includes('*2*') && p.datos().step === 'ESPERANDO_PLACA', r);
    r = await p.di('cqt-83f'); ok('placa de moto aceptada (con guion y minúsculas)', r.includes('CQT83F') && r.includes('Moto') && p.datos().step === 'ESPERANDO_AUDITOR', r);
    r = await p.di('Juan Perez'); ok('pide las 4 fotos', r.includes('4 fotos generales') && p.datos().step === 'ESPERANDO_FOTOS_VEHICULO');
    r = await p.fotos(); let items = itemsEn(r);
    ok('muestra los 21 puntos de la moto', r.includes('21 puntos') && r.includes('de la moto') && items.length === 21, items.length);
    ok('empieza en Guardabarro delantero y termina en Batería', items[0] === 'Guardabarro delantero' && items[20] === 'Batería', items[0] + ' ... ' + items[20]);
    ok('no aparecen cosas de carro', !/Asientos|Aire acondicionado|Barras del techo|Pantalla central/.test(r));
    r = await p.di('22'); ok('el 22 no existe en moto', r.includes('No entendí'));
    r = await p.di('2, 21'); ok('daños 2 y 21 = Farola y Batería', r.includes('*Farola*'), r);
    r = await p.di('Rota'); ok('pide la descripción de Batería', r.includes('*Batería*'));
    r = await p.di('Descargada'); const tk = tokens[tokens.length - 1];
    ok('genera el link de daños con los nombres de moto', tk.tipo === 'danos' && tk.danos.map(d => d.item_nombre).join('|') === 'Farola|Batería' && r.includes('insp-fotos'), JSON.stringify(tk.danos));
    ok('la conversación se cierra', !p.datos());

    console.log('== MOTO sin daños ==');
    p = persona(); await p.di('INSPECCION'); await p.di('moto'); await p.di('ABC12'); await p.di('Ana Ruiz'); await p.fotos();
    r = await p.di('ninguno'); let c = creadas[creadas.length - 1];
    ok('crea la inspección con los 21 puntos de moto en Bueno (placa moto antigua)', c.items.length === 21 && c.items.every(i => i.calificacion === 'Bueno') && c.items[20].item_nombre === 'Batería' && r.includes('Inspección registrada'), c.items.length);

    console.log('== CARRO ==');
    p = persona(); await p.di('INSPECCION'); r = await p.di('2'); ok('carro: pide la placa del carro', r.includes('placa* del carro') && r.includes('ABC123'));
    r = await p.di('CQT83F'); ok('placa de moto habiendo elegido carro: la rechaza', r.includes('es de *moto*') && r.includes('*1*'), r);
    r = await p.di('QNR114'); ok('placa de carro aceptada', r.includes('Carro') && p.datos().step === 'ESPERANDO_AUDITOR');
    await p.di('Luis Gomez'); r = await p.fotos(); items = itemsEn(r);
    ok('muestra los 20 puntos de carro de siempre', r.includes('20 puntos') && items.length === 20 && items[0] === 'Parrilla delantera' && items[19] === 'Aire acondicionado' && !r.includes('Batería'), items.length);
    r = await p.di('NINGUNO'); c = creadas[creadas.length - 1]; ok('crea la inspección de carro con 20 puntos', c.items.length === 20 && c.items[19].item_nombre === 'Aire acondicionado');

    console.log('== cambiar de tipo en el paso de la placa ==');
    p = persona(); await p.di('INSPECCION'); await p.di('2'); r = await p.di('1');
    ok('responder 1 en la placa cambia a moto', r.includes('Moto') && p.datos().tipoVehiculo === 'moto' && p.datos().step === 'ESPERANDO_PLACA', r);
    await p.di('CQT85F'); ok('y sigue con la placa de moto', p.datos().step === 'ESPERANDO_AUDITOR' && p.datos().tipoVehiculo === 'moto');

    console.log('== comandos y conversaciones anteriores al cambio ==');
    p = persona(); await p.di('INSPECCION'); r = await p.di('CANCELAR'); ok('CANCELAR en la pregunta del tipo cancela', r.includes('cancelado') && !p.datos());
    p = persona(); sesiones.set(p.t, { step: 'ESPERANDO_ITEM_DANADO', sedeId: 's1', vehiculo: { placa: 'CQT83F' }, token: 't', auditorNombre: 'X' });
    r = await p.di('20'); ok('quien ya veía la lista de carro sigue con la de carro', r.includes('*Aire acondicionado*'), r);
    p = persona(); sesiones.set(p.t, { step: 'ESPERANDO_FOTOS_VEHICULO', sedeId: 's1', vehiculo: { placa: 'CQT83F' }, token: 't', auditorNombre: 'X' });
    r = await p.fotos(); ok('quien aún no veía la lista recibe la que corresponde a su placa', r.includes('21 puntos'));

    console.log(fallas ? `\n${fallas} FALLAS` : '\nTODO OK');
    process.exit(fallas ? 1 : 0);
})().catch(e => { console.log('ERR', String(e.stack).split('\n').slice(0, 5).join(' | ')); process.exit(1); });
