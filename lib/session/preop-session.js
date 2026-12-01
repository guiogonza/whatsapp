/**
 * CRUD de sesiones conversacionales del bot de Preoperacional (Hesego).
 * Una fila por teléfono en preop_bot_sesiones (creada en database-postgres.js/initDatabase).
 * Todo el estado de la máquina de estados (paso actual, empresa, vehículo, token,
 * items del checklist, fotos subidas, etc.) vive en la columna JSONB `datos`.
 */

const database = require('../../database-postgres');
const config = require('../../config');
const avisoCierre = require('./aviso-cierre');

// Pasos que esperan algo FUERA del chat (minutos propios en vez de BOT_INACTIVIDAD_MIN)
const MINUTOS_PASO_EXTERNO = {};

/**
 * Retorna la sesión activa (si existe) para un teléfono dado.
 * @returns {Promise<{telefono: string, datos: object}|null>}
 */
async function obtenerSesionActiva(telefono) {
    const { rows } = await database.query(
        `SELECT telefono, datos, EXTRACT(EPOCH FROM (NOW() - updated_at)) AS inactiva_seg FROM preop_bot_sesiones WHERE telefono = $1 AND activa = TRUE`,
        [telefono]
    );
    const fila = rows[0];
    if (!fila) return null;
    // Sin respuesta durante BOT_INACTIVIDAD_MIN minutos: se borra y la conversacion arranca de cero
    const paso = (fila.datos || {}).step;
    const minutos = MINUTOS_PASO_EXTERNO[paso] || config.BOT_INACTIVIDAD_MIN;
    if (Number(fila.inactiva_seg) > minutos * 60) {
        await cerrarVencidas(telefono);
        return null;
    }
    return { telefono: fila.telefono, datos: fila.datos };
}

/**
 * Borra las conversaciones vencidas (todas, o solo la de `telefono`) y avisa a quienes acaban de vencer. El DELETE con
 * RETURNING garantiza que cada una se avise una sola vez, venga del barrido periódico o de un mensaje nuevo.
 */
async function cerrarVencidas(telefono = null) {
    const { rows } = await database.query(
        `DELETE FROM preop_bot_sesiones
          WHERE activa = TRUE AND updated_at < NOW() - ($1::int * INTERVAL '1 minute') AND ($2::text IS NULL OR telefono = $2::text)
          RETURNING telefono, datos, EXTRACT(EPOCH FROM (NOW() - updated_at)) AS inactiva_seg`,
        [config.BOT_INACTIVIDAD_MIN, telefono]
    );
    for (const fila of rows) {
        if (!avisoCierre.esReciente(fila.inactiva_seg, config.BOT_INACTIVIDAD_MIN)) continue;
        const datos = fila.datos || {};
        const palabra = datos.jornada ? 'COINTRA' : datos.tenant === 'rastrear' ? 'RASTREAR' : 'PREOP';
        await avisoCierre.porBaileys(fila.telefono, avisoCierre.textoCierre(config.BOT_INACTIVIDAD_MIN, palabra));
    }
    return rows.length;
}

/**
 * Abre (o reinicia, si ya existía) una conversación de preoperacional para un teléfono.
 */
async function abrirSesion(telefono, datosIniciales = {}) {
    await database.query(
        `INSERT INTO preop_bot_sesiones (telefono, datos, activa, updated_at)
         VALUES ($1, $2, TRUE, NOW())
         ON CONFLICT (telefono) DO UPDATE
           SET datos = EXCLUDED.datos, activa = TRUE, updated_at = NOW()`,
        [telefono, JSON.stringify(datosIniciales)]
    );
}

/**
 * Reemplaza el JSONB de estado temporal de la conversación en curso.
 */
async function actualizarDatos(telefono, datos) {
    await database.query(
        `UPDATE preop_bot_sesiones SET datos = $2, updated_at = NOW() WHERE telefono = $1`,
        [telefono, JSON.stringify(datos)]
    );
}

/**
 * Cierra (borra) la conversación en curso, ya sea por éxito, cancelación o error terminal.
 */
async function cerrarSesion(telefono) {
    await database.query(
        `DELETE FROM preop_bot_sesiones WHERE telefono = $1`,
        [telefono]
    );
}

/**
 * Cada mensaje de la persona reinicia la cuenta de inactividad (cuenta desde su ULTIMA interaccion, no desde que
 * empezo la conversacion). Pasa primero por obtenerSesionActiva: una sesion ya vencida se borra y NO se revive.
 */
async function registrarActividad(telefono) {
    const sesion = await obtenerSesionActiva(telefono);
    if (!sesion) return null;
    await database.query(`UPDATE preop_bot_sesiones SET updated_at = NOW() WHERE telefono = $1 AND activa = TRUE`, [telefono]);
    return sesion;
}

module.exports = { cerrarVencidas, registrarActividad, obtenerSesionActiva, abrirSesion, actualizarDatos, cerrarSesion };
