// Qué mensajes de Baileys se atienden. Uso: node scripts/pruebas/entrantes.test.js <raíz del repo con />
const { aProcesar } = require(process.argv[2] + 'lib/session/entrantes.js');

let fallas = 0;
const ok = (n, c, x = '') => { if (!c) fallas++; console.log((c ? 'OK    ' : 'FALLA ') + n + (x !== '' ? '  | ' + x : '')); };
const AHORA = Date.UTC(2026, 11, 6, 1, 10, 0);
const seg = (s) => Math.floor(AHORA / 1000) - s;           // timestamp de hace `s` segundos
let n = 0;
const msg = (haceSeg, extra = {}) => ({ key: { id: 'ID' + (++n), remoteJid: '573001112233@s.whatsapp.net', fromMe: false, ...(extra.key || {}) }, messageTimestamp: seg(haceSeg), ...extra.campos });

// En vivo
let r = aProcesar('s', { type: 'notify', messages: [msg(1)] }, AHORA);
ok('un mensaje en vivo se atiende', r.length === 1 && r[0].pendienteSeg === undefined);
r = aProcesar('s', { type: 'notify', messages: [msg(1), msg(1), msg(1)] }, AHORA);
ok('un lote de 3 en vivo: se atienden los 3 (antes solo el primero)', r.length === 3);
const propio = msg(1, { key: { fromMe: true } });
ok('lo que envía el propio celular (fromMe) sigue llegando como antes', aProcesar('s', { type: 'notify', messages: [propio] }, AHORA).length === 1);

// Pendientes (llegaron mientras el bot estaba desconectado)
const d = [];
r = aProcesar('s', { type: 'append', messages: [msg(30), msg(119), msg(121), msg(7200)] }, AHORA, d);
ok('pendientes de hace 30 s y 119 s se atienden', r.length === 2 && r[0].pendienteSeg === 30 && r[1].pendienteSeg === 119, r.map(x => x.pendienteSeg).join(','));
ok('los de hace 121 s y 2 h NO (no se responde de golpe tras una caída larga)', d.length === 2 && d.every(x => x.motivo === 'viejo'), JSON.stringify(d));
ok('se atienden como "notify" (el resto del bot no cambia)', r.every(x => x.tipo === 'notify'));
ok('un pendiente propio (fromMe) se ignora', aProcesar('s', { type: 'append', messages: [msg(5, { key: { fromMe: true } })] }, AHORA).length === 0);
const sinHora = { key: { id: 'X1', remoteJid: 'a', fromMe: false } };
const d2 = [];
ok('un pendiente sin hora se descarta (por seguridad)', aProcesar('s', { type: 'append', messages: [sinHora] }, AHORA, d2).length === 0 && d2[0].motivo === 'sin hora');

// Formatos de hora de Baileys
const conLong = msg(10); conLong.messageTimestamp = { toNumber: () => seg(10) };
const conTexto = msg(10); conTexto.messageTimestamp = String(seg(10));
ok('acepta la hora como Long y como texto', aProcesar('s', { type: 'append', messages: [conLong, conTexto] }, AHORA).length === 2);

// Duplicados
const unico = msg(5);
aProcesar('s', { type: 'append', messages: [unico] }, AHORA);
ok('el mismo mensaje como pendiente y luego en vivo se atiende una sola vez', aProcesar('s', { type: 'notify', messages: [unico] }, AHORA).length === 0);
ok('el mismo id en OTRA sesión sí se atiende', aProcesar('otra', { type: 'notify', messages: [unico] }, AHORA).length === 1);
ok('pasados 10 min el id se olvida', aProcesar('s', { type: 'notify', messages: [unico] }, AHORA + 11 * 60 * 1000).length === 1);

// Otros tipos y entradas raras
ok('otros tipos de upsert se ignoran', aProcesar('s', { type: 'last', messages: [msg(1)] }, AHORA).length === 0);
ok('entradas vacías no fallan', aProcesar('s', null, AHORA).length === 0 && aProcesar('s', { type: 'notify', messages: [null, {}] }, AHORA).length === 0);

console.log(fallas ? `\n${fallas} FALLAS` : '\nTODO OK');
process.exit(fallas ? 1 : 0);
