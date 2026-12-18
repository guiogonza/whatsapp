/**
 * CRUD de sesiones conversacionales del bot de Inspección (Hesego).
 * Una fila por teléfono en inspeccion_bot_sesiones (creada en database-postgres.js/initDatabase).
 * Todo el estado de la máquina de estados vive en la columna JSONB `datos`.
 */

const database = require('../../database-postgres');
const config = require('../../config');
const avisoCierre = require('./aviso-cierre');

// Pasos que esperan algo FUERA del chat (minutos propios en vez de BOT_INACTIVIDAD_MIN)
const MINUTOS_PASO_EXTERNO = { ESPERANDO_FOTOS_VEHICULO: 30, ESPERANDO_FOTOS_DANOS: 30 };

async function obtenerSesionActiva(telefono) {
    const { rows } = await database.query(
        `SELECT telefono, datos, EXTRACT(EPOCH FROM (NOW() - updated_at)) AS inactiva_seg FROM inspeccion_bot_sesiones WHERE telefono = $1 AND activa = TRUE`,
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
 * Borra las conversaciones vencidas (todas, o solo la de `telefono`) y avisa a quienes acaban de vencer. El paso que espera
 * las fotos del vehículo tiene su propio plazo (MINUTOS_PASO_EXTERNO). El DELETE con RETURNING avisa una sola vez.
 */
async function cerrarVencidas(telefono = null) {
    const minutosFotos = MINUTOS_PASO_EXTERNO.ESPERANDO_FOTOS_VEHICULO;
    const { rows } = await database.query(
        `DELETE FROM inspeccion_bot_sesiones
          WHERE activa = TRUE
            AND updated_at < NOW() - ((CASE WHEN datos->>'step' IN ('ESPERANDO_FOTOS_VEHICULO', 'ESPERANDO_FOTOS_DANOS') THEN $2::int ELSE $1::int END) * INTERVAL '1 minute')
            AND ($3::text IS NULL OR telefono = $3::text)
          RETURNING telefono, datos, EXTRACT(EPOCH FROM (NOW() - updated_at)) AS inactiva_seg`,
        [config.BOT_INACTIVIDAD_MIN, minutosFotos, telefono]
    );
    for (const fila of rows) {
        const paso = (fila.datos || {}).step;
        const minutos = MINUTOS_PASO_EXTERNO[paso] || config.BOT_INACTIVIDAD_MIN;
        if (paso === 'ESPERANDO_FOTOS_DANOS') continue;   // el enlace de daños vencido lo avisa insp-backend
        if (!avisoCierre.esReciente(fila.inactiva_seg, minutos)) continue;
        const texto = paso === 'ESPERANDO_FOTOS_VEHICULO'
            ? `⏱️ Cerré la inspección porque pasaron *${minutos} minutos* sin que se subieran las fotos del vehículo.\n\nEscribe *INSPECCION* para empezar de nuevo.`
            : avisoCierre.textoCierre(minutos, 'INSPECCION');
        await avisoCierre.porBaileys(fila.telefono, texto);
    }
    return rows.length;
}

async function abrirSesion(telefono, datosIniciales = {}) {
    await database.query(
        `INSERT INTO inspeccion_bot_sesiones (telefono, datos, activa, updated_at)
         VALUES ($1, $2, TRUE, NOW())
         ON CONFLICT (telefono) DO UPDATE
           SET datos = EXCLUDED.datos, activa = TRUE, updated_at = NOW()`,
        [telefono, JSON.stringify(datosIniciales)]
    );
}

async function actualizarDatos(telefono, datos) {
    await database.query(
        `UPDATE inspeccion_bot_sesiones SET datos = $2, updated_at = NOW() WHERE telefono = $1`,
        [telefono, JSON.stringify(datos)]
    );
}

async function cerrarSesion(telefono) {
    await database.query(
        `DELETE FROM inspeccion_bot_sesiones WHERE telefono = $1`,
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
    // Esperando fotos: el plazo es el del enlace y escribir en el chat no lo alarga
    if (MINUTOS_PASO_EXTERNO[(sesion.datos || {}).step]) return sesion;
    await database.query(`UPDATE inspeccion_bot_sesiones SET updated_at = NOW() WHERE telefono = $1 AND activa = TRUE`, [telefono]);
    return sesion;
}

/** Cierra la espera de fotos de daños (inspección ya registrada o enlace vencido); no toca otros pasos. */
async function liberarFotosDanos(telefono) {
    await database.query(
        `DELETE FROM inspeccion_bot_sesiones WHERE telefono = $1 AND datos->>'step' = 'ESPERANDO_FOTOS_DANOS'`,
        [telefono]
    );
}

module.exports = { liberarFotosDanos, cerrarVencidas, registrarActividad, obtenerSesionActiva, abrirSesion, actualizarDatos, cerrarSesion };
