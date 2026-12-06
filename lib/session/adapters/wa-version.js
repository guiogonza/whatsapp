/**
 * Versión de WhatsApp Web con la que se conectan las sesiones Baileys (dic. 2026).
 *
 * Incidente 2026-12-05: `fetchLatestBaileysVersion()` lee un archivo del repositorio de Baileys en GitHub que dejó de
 * existir (404). Ante el error la librería devuelve, SIN lanzar, la versión vieja que trae incluida (isLatest: false), y
 * WhatsApp rechaza esa versión con 405 en cada reconexión: todas las sesiones quedaron caídas ~2 h.
 *
 * Orden de fuentes (la primera que responda bien gana):
 *  1. WA_VERSION en el .env (ej. "2,3000,1057574009"): escape manual, por si todo lo demás falla.
 *  2. fetchLatestWaWebVersion(): la lee directo de web.whatsapp.com (no depende de GitHub).
 *  3. fetchLatestBaileysVersion(): la de siempre (GitHub).
 *  4. La última versión buena guardada en whatsapp-sessions/wa-version.json (volumen persistente: sobrevive a reinicios y despliegues).
 *  5. La incluida en la librería (último recurso; se avisa en el log porque probablemente falle con 405).
 * Se guarda en memoria 1 h para no consultar en cada reconexión; un 405 la invalida (ver invalidar()).
 */
const fs = require('fs');
const path = require('path');
const baileys = require('@whiskeysockets/baileys');

// En la carpeta de sesiones (volumen persistente donde el bot sí puede escribir; /app/data es de solo lectura para él)
const ARCHIVO = path.join(require('../../../config').SESSION_DATA_PATH, 'wa-version.json');
const MEMORIA_MS = 60 * 60 * 1000;
const ESPERA_MS = 10000;

let enMemoria = null;   // { version, fuente, at }

const esVersion = (v) => Array.isArray(v) && v.length === 3 && v.every(n => Number.isInteger(n) && n >= 0) && v[0] >= 2;

const conLimite = (promesa) => Promise.race([
    promesa,
    new Promise((_, rechazar) => setTimeout(() => rechazar(new Error('tiempo agotado')), ESPERA_MS))
]);

function leerGuardada() {
    try {
        const d = JSON.parse(fs.readFileSync(ARCHIVO, 'utf8'));
        return esVersion(d.version) ? d.version : null;
    } catch (e) { return null; }
}

function guardar(version, fuente) {
    try {
        fs.mkdirSync(path.dirname(ARCHIVO), { recursive: true });
        fs.writeFileSync(ARCHIVO, JSON.stringify({ version, fuente, guardada: new Date().toISOString() }));
    } catch (e) {
        console.warn(`⚠️ [wa-version] No se pudo guardar la versión: ${e.message}`);
    }
}

async function desdeFuente(nombre, fn) {
    try {
        if (typeof fn !== 'function') return null;
        const r = await conLimite(fn());
        if (r && r.isLatest && esVersion(r.version)) return r.version;
        console.warn(`⚠️ [wa-version] ${nombre} no dio una versión vigente${r && r.error ? ' (' + (r.error.message || r.error.output?.payload?.message || 'error') + ')' : ''}`);
    } catch (e) {
        console.warn(`⚠️ [wa-version] ${nombre} falló: ${e.message}`);
    }
    return null;
}

/** @returns {Promise<{version: number[], isLatest: boolean, fuente: string}>} */
async function obtenerVersion() {
    if (enMemoria && Date.now() - enMemoria.at < MEMORIA_MS) return { version: enMemoria.version, isLatest: true, fuente: enMemoria.fuente + ' (memoria)' };

    const manual = (process.env.WA_VERSION || '').split(/[.,]/).map(s => parseInt(s.trim(), 10));
    if (esVersion(manual)) return { version: manual, isLatest: true, fuente: 'WA_VERSION' };

    for (const [nombre, fn] of [['web.whatsapp.com', baileys.fetchLatestWaWebVersion], ['GitHub de Baileys', baileys.fetchLatestBaileysVersion]]) {
        const v = await desdeFuente(nombre, fn ? () => fn({}) : null);
        if (v) {
            enMemoria = { version: v, fuente: nombre, at: Date.now() };
            guardar(v, nombre);
            return { version: v, isLatest: true, fuente: nombre };
        }
    }

    const guardada = leerGuardada();
    if (guardada) {
        console.warn(`⚠️ [wa-version] Sin fuente en línea: se usa la última versión buena guardada (${guardada.join('.')})`);
        return { version: guardada, isLatest: false, fuente: 'guardada' };
    }

    const incluida = (await baileys.fetchLatestBaileysVersion().catch(() => null))?.version || [2, 3000, 0];
    console.error(`❌ [wa-version] Sin ninguna versión vigente: se usa la incluida en la librería (${incluida.join('.')}); WhatsApp probablemente la rechace (405). Defina WA_VERSION en el .env.`);
    return { version: incluida, isLatest: false, fuente: 'incluida' };
}

/** Un 405 indica que WhatsApp rechazó la versión: se olvida la de memoria para consultarla de nuevo. */
function invalidar() {
    enMemoria = null;
}

module.exports = { obtenerVersion, invalidar, esVersion };
