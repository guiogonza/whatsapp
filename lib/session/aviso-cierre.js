/**
 * Aviso de "conversación cerrada por tiempo" para todos los bots de chat (dic. 2026).
 *
 * Antes las conversaciones vencidas se borraban en silencio: la persona veía el último mensaje del bot ("envía otra placa"),
 * contestaba horas después y recibía una respuesta que no tenía sentido. Ahora se le avisa en el momento del cierre.
 *
 * Reglas comunes:
 *  - Solo se avisa si venció HACE POCO (hasta 10 min después del plazo). Las sesiones viejas que quedaron en la base (por un
 *    reinicio o un despliegue) se borran sin mensaje, para no escribirle de golpe a mucha gente.
 *  - Como mucho un aviso por persona por minuto (si dos bots vencen a la vez, solo llega uno).
 *  - Nunca lanza: si no se puede enviar, queda en el log y todo sigue igual.
 */
const config = require('../../config');

const MARGEN_SEG = 10 * 60;
const SIN_REPETIR_MS = 60 * 1000;
const BARRIDO_MS = 30 * 1000;

const sesionDe = new Map();      // jid -> nombre de la sesión Baileys por donde escribió
const ultimoAviso = new Map();   // destino -> cuándo se le avisó

/** Se llama con cada mensaje atendido por Baileys, para avisar por la misma sesión. */
function recordar(jid, sessionName) {
    if (jid && sessionName) sesionDe.set(jid, sessionName);
}

/** ¿El vencimiento es reciente? (segundos sin actividad frente al plazo en minutos) */
function esReciente(segundosInactiva, minutos) {
    return Number(segundosInactiva) <= minutos * 60 + MARGEN_SEG;
}

/** Texto estándar. `palabra` = cómo vuelve a empezar. */
function textoCierre(minutos, palabra) {
    const cola = palabra ? `\n\nEscribe *${palabra}* para empezar de nuevo.` : '';
    return `⏱️ Cerré la conversación porque pasaron *${minutos} minutos* sin respuesta.${cola}`;
}

function tomarTurno(destino) {
    const ahora = Date.now();
    for (const [d, t] of ultimoAviso) if (ahora - t > SIN_REPETIR_MS) ultimoAviso.delete(d);
    if (ultimoAviso.has(destino)) return false;
    ultimoAviso.set(destino, ahora);
    return true;
}

/** Envía por la sesión Baileys por donde escribió la persona (o la dedicada de GPSwox). */
async function porBaileys(jid, texto) {
    try {
        if (!tomarTurno(jid)) return false;
        const sessionManager = require('./index');   // aquí y no arriba: evita la dependencia circular al arrancar
        const nombre = sesionDe.get(jid) || config.GPSWOX_SESSION_NAME;
        const session = sessionManager.getSession(nombre) || sessionManager.getSession(config.GPSWOX_SESSION_NAME);
        if (!session || !session.socket || session.state !== config.SESSION_STATES.READY) {
            console.warn(`⚠️ [aviso-cierre] Sesión ${nombre} no disponible: no se avisó el cierre a ${jid}`);
            return false;
        }
        await session.socket.sendMessage(jid, { text: texto });
        console.log(`⏱️ [aviso-cierre] Cierre por tiempo avisado a ${jid}`);
        return true;
    } catch (error) {
        console.warn(`⚠️ [aviso-cierre] No se pudo avisar a ${jid}: ${error.message}`);
        return false;
    }
}

/** Envía por la Cloud API (flujos que llegan por el webhook de Meta: PUERTO y encuesta; dentro de la ventana de 24 h). */
async function porCloud(destino, texto) {
    try {
        if (!tomarTurno(destino)) return false;
        const r = await require('./whatsapp-cloud-api').sendTextMessage(destino, texto);
        if (r && r.success === false) {
            console.warn(`⚠️ [aviso-cierre] Meta no aceptó el aviso a ${destino}: ${r.error?.message || r.error}`);
            return false;
        }
        return true;
    } catch (error) {
        console.warn(`⚠️ [aviso-cierre] No se pudo avisar a ${destino}: ${error.message}`);
        return false;
    }
}

/** Revisa cada 30 s las conversaciones que viven en la base o en memoria y avisa las que acaban de vencer. */
function iniciarBarrido() {
    const tareas = [
        () => require('./preop-session').cerrarVencidas(),
        () => require('./inspeccion-session').cerrarVencidas(),
        () => require('./encuesta-bot/sesiones').cerrarVencidas(),
        () => require('./puerto-flow').limpiarVencidas()
    ];
    let enCurso = false;
    const barrer = async () => {
        if (enCurso) return;
        enCurso = true;
        for (const tarea of tareas) {
            try { await tarea(); } catch (error) { console.warn(`⚠️ [aviso-cierre] Barrido: ${error.message}`); }
        }
        enCurso = false;
    };
    const reloj = setInterval(barrer, BARRIDO_MS);
    if (reloj.unref) reloj.unref();
    console.log('⏱️ Aviso de cierre por inactividad activo (Preoperacional, Inspección, PUERTO y encuesta)');
    return barrer;
}

module.exports = { recordar, esReciente, textoCierre, porBaileys, porCloud, iniciarBarrido };
