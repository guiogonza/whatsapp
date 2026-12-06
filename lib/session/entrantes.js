/**
 * Qué mensajes de un `messages.upsert` de Baileys se atienden (dic. 2026).
 *
 * Antes solo se leía `m.messages[0]` y solo si `m.type === 'notify'`. Dos problemas:
 *  - lo que alguien escribe mientras el bot está desconectado o reiniciando llega al reconectar como `append`
 *    (Baileys: `node.attrs.offline ? 'append' : 'notify'`) y se ignoraba: la persona nunca recibía respuesta;
 *  - si un `upsert` traía varios mensajes, solo se atendía el primero.
 * Ahora se atienden todos los del lote y los pendientes (`append`) recibidos de otra persona, pero solo si tienen
 * PENDIENTES_MAX_SEG segundos o menos (por defecto 120): tras una caída larga no se contesta de golpe a mensajes viejos.
 * Un mismo mensaje no se atiende dos veces (por si llega como pendiente y en vivo).
 */
const PENDIENTES_MAX_SEG = parseInt(process.env.BOT_PENDIENTES_MAX_SEG || '120', 10);
const RECORDAR_MS = 10 * 60 * 1000;

const vistos = new Map();   // `${sesion}:${id}` -> cuándo se atendió

function segundos(ts) {
    if (ts == null) return null;
    if (typeof ts === 'number') return ts;
    if (typeof ts.toNumber === 'function') return ts.toNumber();
    const n = Number(ts);
    return Number.isFinite(n) ? n : null;
}

function yaVisto(clave, ahora) {
    for (const [k, t] of vistos) if (ahora - t > RECORDAR_MS) vistos.delete(k);
    if (vistos.has(clave)) return true;
    vistos.set(clave, ahora);
    return false;
}

/**
 * @returns {Array<{mensaje: object, tipo: 'notify', pendienteSeg?: number}>} lo que hay que atender, en orden.
 * `descartados` (opcional) recibe [{ motivo, edadSeg }] para el log.
 */
function aProcesar(sessionName, m, ahoraMs = Date.now(), descartados = null) {
    const salida = [];
    if (!m || !Array.isArray(m.messages)) return salida;
    for (const mensaje of m.messages) {
        if (!mensaje || !mensaje.key) continue;
        if (m.type === 'notify') {
            if (mensaje.key.id && yaVisto(`${sessionName}:${mensaje.key.id}`, ahoraMs)) continue;
            salida.push({ mensaje, tipo: 'notify' });
            continue;
        }
        if (m.type !== 'append' || mensaje.key.fromMe) continue;
        const enviado = segundos(mensaje.messageTimestamp);
        const edadSeg = enviado == null ? null : Math.round(ahoraMs / 1000 - enviado);
        if (edadSeg == null || edadSeg > PENDIENTES_MAX_SEG) {
            if (descartados) descartados.push({ motivo: edadSeg == null ? 'sin hora' : 'viejo', edadSeg });
            continue;
        }
        if (mensaje.key.id && yaVisto(`${sessionName}:${mensaje.key.id}`, ahoraMs)) continue;
        salida.push({ mensaje, tipo: 'notify', pendienteSeg: edadSeg });
    }
    return salida;
}

module.exports = { aProcesar, PENDIENTES_MAX_SEG };
