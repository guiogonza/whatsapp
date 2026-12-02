/**
 * Seguimiento de conductores desde Torre (COINTRA) por WhatsApp Cloud API (dic. 2026).
 *
 * Torre manda plantillas `torre_*` por POST /api/cloud/send y el conductor contesta con texto libre. Aquí:
 *  1. se REGISTRA, de forma persistente, a qué celulares se les escribió una plantilla `torre_*` (ventana de 24 h);
 *  2. los textos de ESOS celulares (con o sin números, sin recortar) se reenvían a Torre
 *     (POST COINTRA_WEBHOOK_URL con X-Internal-Secret), con `messageId` y `receivedAt`; lo de otras personas NO se reenvía
 *     por esta vía (datos personales, Ley 1581);
 *  3. si Torre no responde o devuelve 5xx se reintenta a 1, 5 y 15 minutos (contados desde que llegó el mensaje) con el mismo
 *     `messageId`; la cola vive en la base, así que sobrevive a un reinicio.
 *
 * Privacidad: nada de lo que se escribe en los logs incluye el celular completo ni el texto de la respuesta.
 * La regla anterior (texto de hasta 200 caracteres con 4 o más dígitos, de cualquier remitente) sigue en webhook.js.
 */
const axios = require('axios');
const database = require('../../database-postgres');

const VENTANA_HORAS = parseInt(process.env.TORRE_VENTANA_HORAS || '24', 10);
const REINTENTOS_MIN = [1, 5, 15];     // minutos desde que llegó el mensaje
const POR_PASADA = 20;
const REVISAR_CADA_MS = 30 * 1000;

let tablasListas = false;

/** Celular enmascarado para los logs: solo los últimos 4 dígitos. */
const mascara = (telefono) => '***' + String(telefono || '').slice(-4);

const esPlantillaTorre = (nombre) => /^torre_/i.test(String(nombre || ''));

async function asegurarTablas() {
    if (tablasListas) return;
    await database.query(`
        CREATE TABLE IF NOT EXISTS torre_destinatarios (
            telefono VARCHAR(40) PRIMARY KEY,
            plantilla VARCHAR(100),
            enviado_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await database.query(`
        CREATE TABLE IF NOT EXISTS torre_reenvios (
            message_id VARCHAR(160) PRIMARY KEY,
            telefono VARCHAR(40) NOT NULL,
            cuerpo JSONB NOT NULL,
            intentos SMALLINT NOT NULL DEFAULT 0,
            estado VARCHAR(12) NOT NULL DEFAULT 'pendiente',
            creado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            proximo_intento TIMESTAMPTZ NOT NULL
        )`);
    tablasListas = true;
}

/** Se llama tras enviar una plantilla con éxito. Solo guarda las `torre_*`. Nunca lanza. */
async function registrarEnvio(telefono, plantilla) {
    try {
        if (!esPlantillaTorre(plantilla) || !telefono) return;
        await asegurarTablas();
        await database.query(
            `INSERT INTO torre_destinatarios (telefono, plantilla, enviado_at) VALUES ($1, $2, NOW())
             ON CONFLICT (telefono) DO UPDATE SET plantilla = EXCLUDED.plantilla, enviado_at = NOW()`,
            [String(telefono), String(plantilla).slice(0, 100)]
        );
    } catch (error) {
        console.error(`[TORRE] ⚠️ No se pudo registrar el envío a ${mascara(telefono)}: ${error.message}`);
    }
}

/** ¿A este celular se le envió una plantilla `torre_*` en las últimas 24 h? Ante un fallo responde false (rige la regla anterior). */
async function esDestinatario(telefono) {
    try {
        if (!telefono) return false;
        await asegurarTablas();
        const { rows } = await database.query(
            `SELECT 1 FROM torre_destinatarios WHERE telefono = $1 AND enviado_at > NOW() - ($2::int * INTERVAL '1 hour')`,
            [String(telefono), VENTANA_HORAS]
        );
        return rows.length > 0;
    } catch (error) {
        console.error(`[TORRE] ⚠️ No se pudo consultar el registro de ${mascara(telefono)}: ${error.message}`);
        return false;
    }
}

/** Cuerpo que recibe Torre. `message` va completo, tal cual lo escribió la persona. */
function armarCuerpo(mensaje) {
    const recibido = mensaje.timestamp instanceof Date && !isNaN(mensaje.timestamp) ? mensaje.timestamp : new Date();
    return {
        phoneNumber: String(mensaje.from),
        message: mensaje.text,
        sessionName: 'cloud-api',
        messageId: mensaje.id,
        receivedAt: recibido.toISOString().replace(/\.\d{3}Z$/, 'Z')
    };
}

/**
 * Un intento de entrega. estado: 'atendido' (Torre lo tomó), 'ignorado' (no es de Torre: sigue su flujo normal),
 * 'reintentar' (sin respuesta, 5xx, 429 o 408) o 'error' (4xx: no se reintenta).
 */
async function entregar(cuerpo) {
    const url = process.env.COINTRA_WEBHOOK_URL;
    const secreto = process.env.COINTRA_WEBHOOK_SECRET;
    try {
        const r = await axios.post(url, cuerpo, { timeout: 8000, headers: { 'X-Internal-Secret': secreto } });
        const resultado = r.data && r.data.resultado;
        return { estado: resultado && resultado !== 'ignorado' ? 'atendido' : 'ignorado' };
    } catch (error) {
        const status = error.response && error.response.status;
        const reintentable = !status || status >= 500 || status === 429 || status === 408;
        return { estado: reintentable ? 'reintentar' : 'error', status: status || null, motivo: error.code || error.message };
    }
}

async function encolar(cuerpo) {
    if (!cuerpo.messageId) return false;
    try {
        await asegurarTablas();
        await database.query(
            `INSERT INTO torre_reenvios (message_id, telefono, cuerpo, proximo_intento)
             VALUES ($1, $2, $3, NOW() + ($4::int * INTERVAL '1 minute')) ON CONFLICT (message_id) DO NOTHING`,
            [cuerpo.messageId, cuerpo.phoneNumber, JSON.stringify(cuerpo), REINTENTOS_MIN[0]]
        );
        return true;
    } catch (error) {
        console.error(`[TORRE] ⚠️ No se pudo guardar el reintento de ${mascara(cuerpo.phoneNumber)}: ${error.message}`);
        return false;
    }
}

/**
 * Reenvía a Torre el texto de un conductor. Devuelve true si Torre se hizo cargo (el mensaje no debe seguir por otros flujos).
 * `seguimiento` = el celular está en el registro de `torre_*`: aunque Torre no responda, el mensaje se da por atendido (se
 * reintenta) para que ningún otro flujo le conteste algo que no corresponde. Con la regla anterior (sin registro) un fallo
 * deja el mensaje seguir su camino normal, como siempre.
 */
async function reenviar(mensaje, { seguimiento }) {
    const cuerpo = armarCuerpo(mensaje);
    const r = await entregar(cuerpo);
    if (r.estado === 'atendido') return true;
    if (r.estado === 'reintentar') {
        const guardado = await encolar(cuerpo);
        console.error(`[TORRE] ❌ Torre no respondió (${r.status || r.motivo}) para ${mascara(cuerpo.phoneNumber)}; ${guardado ? 'se reintentará' : 'no se pudo guardar el reintento'}`);
        return !!seguimiento && guardado;
    }
    if (r.estado === 'error') console.error(`[TORRE] ❌ Torre rechazó el mensaje de ${mascara(cuerpo.phoneNumber)} (HTTP ${r.status}); no se reintenta`);
    return false;
}

/** Reintenta lo pendiente a 1, 5 y 15 minutos de haber llegado. Al terminar sin éxito queda 'fallido' (se borra a las 24 h). */
async function procesarPendientes() {
    await asegurarTablas();
    const { rows } = await database.query(
        `SELECT message_id, cuerpo, intentos FROM torre_reenvios WHERE estado = 'pendiente' AND proximo_intento <= NOW()
         ORDER BY proximo_intento LIMIT ${POR_PASADA}`
    );
    for (const fila of rows) {
        const cuerpo = typeof fila.cuerpo === 'string' ? JSON.parse(fila.cuerpo) : fila.cuerpo;
        const r = await entregar(cuerpo);
        if (r.estado === 'atendido' || r.estado === 'ignorado') {
            await database.query(`DELETE FROM torre_reenvios WHERE message_id = $1`, [fila.message_id]);
        } else if (r.estado === 'error') {
            await database.query(`UPDATE torre_reenvios SET estado = 'fallido' WHERE message_id = $1`, [fila.message_id]);
            console.error(`[TORRE] ❌ Reintento rechazado por Torre (HTTP ${r.status}) para ${mascara(cuerpo.phoneNumber)}`);
        } else {
            const hechos = Number(fila.intentos) + 1;
            if (hechos >= REINTENTOS_MIN.length) {
                await database.query(`UPDATE torre_reenvios SET estado = 'fallido', intentos = $2 WHERE message_id = $1`, [fila.message_id, hechos]);
                console.error(`[TORRE] ❌ Se agotaron los reintentos para ${mascara(cuerpo.phoneNumber)}`);
            } else {
                await database.query(
                    `UPDATE torre_reenvios SET intentos = $2, proximo_intento = creado_at + ($3::int * INTERVAL '1 minute') WHERE message_id = $1`,
                    [fila.message_id, hechos, REINTENTOS_MIN[hechos]]
                );
            }
        }
    }
    // Limpieza: nada de texto de conductores guardado más de 24 h, ni registros de envío de más de 7 días
    await database.query(`DELETE FROM torre_reenvios WHERE creado_at < NOW() - INTERVAL '24 hours'`);
    await database.query(`DELETE FROM torre_destinatarios WHERE enviado_at < NOW() - INTERVAL '7 days'`);
    return rows.length;
}

/** Arranca el reintento periódico (lo llama server-baileys.js). Nunca lanza. */
function iniciarReintentos() {
    let enCurso = false;
    const pasada = async () => {
        if (enCurso) return;
        enCurso = true;
        try { await procesarPendientes(); } catch (error) { console.error(`[TORRE] ⚠️ Reintentos: ${error.message}`); }
        enCurso = false;
    };
    const reloj = setInterval(pasada, REVISAR_CADA_MS);
    if (reloj.unref) reloj.unref();
    console.log('[TORRE] Reintentos de reenvío a Torre activos (1, 5 y 15 minutos)');
    return pasada;
}

module.exports = { registrarEnvio, esDestinatario, reenviar, procesarPendientes, iniciarReintentos, esPlantillaTorre, mascara, armarCuerpo };
