/**
 * Flujo conversacional del bot de Inspección (Hesego).
 * Máquina de estados por teléfono (paso guardado en inspeccion_bot_sesiones.datos.step),
 * reutilizando la misma sesión de WhatsApp dedicada a GPSwox.
 *
 * Este módulo NO decide cuándo interceptar un mensaje — eso lo hace el gancho en
 * lib/session/core.js (trigger explícito INSPECCION/INSPECCIONAR o conversación en curso).
 */

const config = require('../../config');
const inspApi = require('./inspeccion-api');
const inspSession = require('./inspeccion-session');
const { sendMessageWithRetry } = require('./messaging');

// Fotos generales del vehículo, pedidas en vivo ANTES de reportar daños
// (evita fotos viejas de la galería). Solo para textos — el checklist real
// de este link lo define el backend (insp-backend), no se manda desde aquí.
const ITEMS_FOTOS_VEHICULO = ['Delantera', 'Trasera', 'Izquierda', 'Derecha'];

// Checklists fijos (carro y moto) — copiados literal del backend y del frontend web de inspecciones: si cambian allá,
// cambiar aquí (los nombres deben ser idénticos o el backend los rechaza)
const ITEMS_CARRO = [
    'Parrilla delantera',
    'Faros delanteros',
    'Rines de las llantas',
    'Defensas (parachoques)',
    'Cofre (capó)',
    'Estribos laterales (escalones)',
    'Luces de atrás',
    'Espejos laterales',
    'Barras del techo',
    'Alerón trasero, baúl',
    'Manijas de las puertas',
    'Molduras de las salpicaderas',
    'Tablero principal',
    'Asientos',
    'Volante',
    'Pantalla central',
    'Consola del medio (donde va la palanca)',
    'Luces ambientales interiores',
    'Paneles de las puertas',
    'Aire acondicionado',
];

const ITEMS_MOTO = [
    'Guardabarro delantero',
    'Farola',
    'Direccionales',
    'Espejos retrovisores',
    'Manubrio y manijas',
    'Tablero',
    'Tanque de combustible',
    'Carenaje y tapas laterales',
    'Sillín',
    'Motor',
    'Exhosto',
    'Stop y luz trasera',
    'Guardabarro trasero',
    'Parrilla o maletero trasero',
    'Rin y llanta delantera',
    'Rin y llanta trasera',
    'Suspensión delantera',
    'Reposapiés',
    'Pata lateral y gato central',
    'Cadena y guardacadena',
    'Batería',
];

const NOMBRE_TIPO = { moto: '🏍️ Moto', carro: '🚗 Carro' };

/** Tipo según el formato de la placa colombiana: moto ABC12D (o ABC12), carro ABC123; null si no es ninguno. */
function tipoPorPlaca(placa) {
    if (/^[A-Z]{3}[0-9]{2}[A-Z]?$/.test(placa)) return 'moto';
    if (/^[A-Z]{3}[0-9]{3}$/.test(placa)) return 'carro';
    return null;
}

/** Checklist de la conversación. Sin tipo (conversaciones anteriores a la separación) se mostró el de carro. */
function itemsDe(datos) {
    return datos.tipoVehiculo === 'moto' ? ITEMS_MOTO : ITEMS_CARRO;
}

function listaItems(datos) {
    return itemsDe(datos).map((n, i) => `${i + 1}. ${n}`).join('\n');
}

const PREGUNTA_TIPO = '¿Qué vehículo vas a inspeccionar?\n\n*1* - Moto 🏍️\n*2* - Carro 🚗\n\nResponde con el número.';

function pedirPlaca(tipo) {
    const ejemplo = tipo === 'moto' ? 'ABC12D' : 'ABC123';
    return `Por favor escribe la *placa* ${tipo === 'moto' ? 'de la moto' : 'del carro'} (sin espacios ni guiones, ej. *${ejemplo}*).`;
}

async function hasActiveSession(telefono) {
    const sesion = await inspSession.obtenerSesionActiva(telefono);
    return !!sesion;
}

// Mientras se esperan las fotos del link, el chat solo acepta CANCELAR
const PASOS_FOTOS = new Set(['ESPERANDO_FOTOS_VEHICULO', 'ESPERANDO_FOTOS_DANOS']);

async function esperaFotos(telefono) {
    const sesion = await inspSession.obtenerSesionActiva(telefono);
    return !!sesion && PASOS_FOTOS.has((sesion.datos || {}).step);
}

async function atenderEsperaFotos(session, telefono, datos, texto) {
    if (texto.toUpperCase() === 'CANCELAR') {
        if (datos.linkToken) {
            try {
                await inspApi.cancelarUploadToken(datos.linkToken);
            } catch (error) {
                console.error('❌ [inspeccion-flow] Error anulando link de fotos:', error.message);
                await enviar(session, telefono, '⚠️ No pude cancelar en este momento. Escribe *CANCELAR* de nuevo en un minuto.');
                return;
            }
        }
        await inspSession.cerrarSesion(telefono);
        await enviar(session, telefono, '❌ Proceso de inspección cancelado. Escribe *INSPECCION* cuando quieras iniciar de nuevo.');
        return;
    }
    if (/^https?:\/\/\S+$/i.test(texto)) return;   // reenvío del propio link: no se contesta
    const fotos = datos.step === 'ESPERANDO_FOTOS_DANOS' ? 'las fotos de los daños' : 'las 4 fotos del vehículo';
    await enviar(session, telefono,
        `📸 Tu inspección${datos.vehiculo?.placa ? ` de la placa *${datos.vehiculo.placa}*` : ''} sigue pendiente: faltan ${fotos}.\n\n` +
        (datos.linkUrl ? `Tómalas en este link:\n${datos.linkUrl}` : 'Tómalas en el link que te envié arriba.') +
        `\n\nSi no vas a continuar, escribe *CANCELAR*.`
    );
}

async function enviar(session, telefono, texto) {
    await sendMessageWithRetry(session, telefono, texto, 3);
}

/**
 * Punto de entrada del flujo. Llamado desde core.js/handleIncomingMessage.
 */
async function handleMessage(session, sessionName, senderPhone, textoRaw, mediaMessage, socket) {
    const texto = (textoRaw || '').trim();
    const textoUpper = texto.toUpperCase();

    // Cada mensaje de la persona reinicia los minutos de inactividad (ver inspeccion-session.registrarActividad)
    await inspSession.registrarActividad(senderPhone);

    const enCurso = await inspSession.obtenerSesionActiva(senderPhone);
    if (enCurso && PASOS_FOTOS.has((enCurso.datos || {}).step)) {
        await atenderEsperaFotos(session, senderPhone, enCurso.datos, texto);
        return;
    }

    if (textoUpper === 'CANCELAR') {
        const sesionActiva = await inspSession.obtenerSesionActiva(senderPhone);
        if (sesionActiva) {
            await inspSession.cerrarSesion(senderPhone);
            await enviar(session, senderPhone, '❌ Proceso de inspección cancelado. Escribe *INSPECCION* cuando quieras iniciar de nuevo.');
        }
        return;
    }

    // SALIR en cualquier paso: sale de la inspección sin abrir ningún menú --
    // útil viniendo de Rastrear, que no tiene un menú propio al que volver.
    if (textoUpper === 'SALIR') {
        const sesionActiva = await inspSession.obtenerSesionActiva(senderPhone);
        if (sesionActiva) await inspSession.cerrarSesion(senderPhone);

        if (config.GPSWOX_WEBHOOK_URL) {
            try {
                const axios = require('axios');
                await axios.post(`${config.GPSWOX_WEBHOOK_URL}/webhook/incoming`, {
                    phoneNumber: senderPhone,
                    message: 'salir',
                    sessionName
                }, {
                    timeout: 10000,
                    headers: config.GPSWOX_WEBHOOK_SHARED_SECRET
                        ? { 'X-Internal-Secret': config.GPSWOX_WEBHOOK_SHARED_SECRET }
                        : {}
                });
            } catch (webhookError) {
                console.error(`❌ Error reenviando "salir" a hesego-operatividad: ${webhookError.message}`);
                await enviar(session, senderPhone, 'El sistema no está disponible en este momento, intenta más tarde.');
            }
            return;
        }

        const { endConversation } = require('./gpswox-session');
        endConversation(senderPhone);
        await enviar(session, senderPhone, 'Listo 👋 Escribe el nombre de tu empresa o la palabra de acceso cuando quieras continuar.');
        return;
    }

    if (textoUpper === 'MENU' || textoUpper === 'MENÚ') {
        const sesionActiva = await inspSession.obtenerSesionActiva(senderPhone);
        if (sesionActiva) await inspSession.cerrarSesion(senderPhone);

        // El menu principal de plataformagps ahora vive en hesego-operatividad
        // (proyecto extraido de este monolito). Si esta desplegado, reenviarle
        // "menu" para que sea EL quien cree el estado de conversacion y responda
        // - de lo contrario, dos copias de gpswox-session (esta local, inerte, y
        // la del proyecto nuevo) quedan desincronizadas: esta enviaria el menu
        // pero hesego-operatividad nunca se enteraria de que la conversacion
        // arranco, y el siguiente mensaje del usuario volveria a mostrar el
        // menu en vez de avanzar.
        if (config.GPSWOX_WEBHOOK_URL) {
            try {
                const axios = require('axios');
                await axios.post(`${config.GPSWOX_WEBHOOK_URL}/webhook/incoming`, {
                    phoneNumber: senderPhone,
                    message: 'menu',
                    sessionName
                }, {
                    timeout: 10000,
                    headers: config.GPSWOX_WEBHOOK_SHARED_SECRET
                        ? { 'X-Internal-Secret': config.GPSWOX_WEBHOOK_SHARED_SECRET }
                        : {}
                });
            } catch (webhookError) {
                console.error(`❌ Error reenviando "menu" a hesego-operatividad: ${webhookError.message}`);
                await enviar(session, senderPhone, 'El sistema no está disponible en este momento, intenta más tarde.');
            }
            return;
        }

        // Fallback: sin GPSWOX_WEBHOOK_URL configurado, comportamiento anterior
        const { showMenu, startConversation, endConversation } = require('./gpswox-session');
        endConversation(senderPhone);
        startConversation(senderPhone);
        await showMenu(socket, senderPhone);
        return;
    }

    const esTrigger = config.INSP_TRIGGER_KEYWORDS.includes(textoUpper);
    const sesion = await inspSession.obtenerSesionActiva(senderPhone);

    if (esTrigger) {
        await iniciarConversacion(session, senderPhone);
        return;
    }

    if (!sesion) return;

    const datos = sesion.datos || {};
    const step = datos.step;

    try {
        switch (step) {
            case 'ELEGIR_SEDE':
                await pasoElegirSede(session, senderPhone, datos, texto);
                break;
            case 'ELEGIR_TIPO':
                await pasoElegirTipo(session, senderPhone, datos, texto);
                break;
            case 'ESPERANDO_PLACA':
                await pasoPlaca(session, senderPhone, datos, texto);
                break;
            case 'ESPERANDO_AUDITOR':
                await pasoAuditor(session, senderPhone, datos, texto);
                break;
            case 'ESPERANDO_ITEM_DANADO':
                await pasoItemDanado(session, senderPhone, datos, texto);
                break;
            case 'ESPERANDO_DESCRIPCION_ITEM':
                await pasoDescripcionItem(session, senderPhone, datos, texto);
                break;
            default:
                console.warn(`⚠️ [inspeccion-flow] Paso desconocido "${step}" para ${senderPhone}, reiniciando sesión`);
                await inspSession.cerrarSesion(senderPhone);
                await enviar(session, senderPhone, 'Hubo un problema con tu proceso anterior. Escribe *INSPECCION* para iniciar de nuevo.');
        }
    } catch (error) {
        console.error(`❌ [inspeccion-flow] Error procesando paso "${step}" para ${senderPhone}:`, error.message);
        await enviar(session, senderPhone, '⚠️ Ocurrió un error inesperado procesando tu solicitud. Intenta de nuevo, escribe *CANCELAR* para reiniciar, o *MENU* para volver al menú principal.');
    }
}

async function iniciarConversacion(session, telefono) {
    let sedes;
    try {
        sedes = await inspApi.getSedes();
    } catch (error) {
        console.error('❌ [inspeccion-flow] Error obteniendo sedes:', error.message);
        await enviar(session, telefono, '⚠️ No pudimos conectar con el sistema de inspección en este momento. Intenta nuevamente en unos minutos escribiendo *INSPECCION*.');
        return;
    }

    if (!Array.isArray(sedes) || sedes.length === 0) {
        await enviar(session, telefono, '⚠️ No hay sedes configuradas en el sistema de inspección. Por favor contacta al administrador.');
        return;
    }

    const saludo = '👋 Bienvenido a *Inspección Hesego*.\n\nVamos a registrar la inspección de tu vehículo. En cualquier momento puedes escribir *CANCELAR* para salir, o *MENU* para volver al menú principal.';

    if (sedes.length === 1) {
        const sede = sedes[0];
        await inspSession.abrirSesion(telefono, { step: 'ELEGIR_TIPO', sedeId: sede.id, sedeNombre: sede.nombre });
        await enviar(session, telefono, `${saludo}\n\nSede: *${sede.nombre}*\n\n${PREGUNTA_TIPO}`);
        return;
    }

    const lista = sedes.map((s, i) => `${i + 1}. ${s.nombre}`).join('\n');
    await inspSession.abrirSesion(telefono, { step: 'ELEGIR_SEDE', sedesDisponibles: sedes });
    await enviar(session, telefono, `${saludo}\n\n¿En qué sede estás?\n\n${lista}\n\nResponde con el número de la opción.`);
}

async function pasoElegirSede(session, telefono, datos, texto) {
    const opciones = datos.sedesDisponibles || [];
    const numero = parseInt(texto, 10);
    if (!Number.isInteger(numero) || numero < 1 || numero > opciones.length) {
        const lista = opciones.map((s, i) => `${i + 1}. ${s.nombre}`).join('\n');
        await enviar(session, telefono, `No entendí tu respuesta. Por favor responde solo con el número de la sede:\n\n${lista}`);
        return;
    }

    const sede = opciones[numero - 1];
    datos.step = 'ELEGIR_TIPO';
    datos.sedeId = sede.id;
    datos.sedeNombre = sede.nombre;
    delete datos.sedesDisponibles;
    await inspSession.actualizarDatos(telefono, datos);
    await enviar(session, telefono, `Sede seleccionada: *${sede.nombre}*\n\n${PREGUNTA_TIPO}`);
}

async function pasoElegirTipo(session, telefono, datos, texto) {
    const respuesta = texto.trim().toUpperCase();
    const tipo = respuesta === '1' || respuesta === 'MOTO' ? 'moto' : respuesta === '2' || respuesta === 'CARRO' ? 'carro' : null;
    if (!tipo) {
        await enviar(session, telefono, `No entendí tu respuesta.\n\n${PREGUNTA_TIPO}`);
        return;
    }
    datos.tipoVehiculo = tipo;
    datos.step = 'ESPERANDO_PLACA';
    await inspSession.actualizarDatos(telefono, datos);
    await enviar(session, telefono, `Vehículo: *${NOMBRE_TIPO[tipo]}*\n\n${pedirPlaca(tipo)}`);
}

/**
 * Valida la placa (GPSWOX/local) y si ya tiene inspección de hoy ANTES de
 * pedir el nombre del auditor — no tiene sentido preguntarlo si de todos
 * modos ya no hay nada que registrar hoy para ese vehículo.
 */
async function pasoPlaca(session, telefono, datos, texto) {
    // En este paso *1* / *2* cambian el tipo de vehículo (por si se equivocó al elegir)
    if (texto.trim() === '1' || texto.trim() === '2') {
        await pasoElegirTipo(session, telefono, datos, texto);
        return;
    }
    const placa = texto.toUpperCase().replace(/[\s-]/g, '');
    if (!/^[A-Z0-9]{5,6}$/.test(placa)) {
        await enviar(session, telefono, 'La placa no parece válida. Escríbela sin espacios ni guiones, por ejemplo *ABC123* (5 a 6 caracteres).\n\nIntenta con otra placa, o escribe *MENU* para volver al menú principal.');
        return;
    }

    const tipoPlaca = tipoPorPlaca(placa);
    if (datos.tipoVehiculo && tipoPlaca && tipoPlaca !== datos.tipoVehiculo) {
        const otro = tipoPlaca === 'moto' ? '1' : '2';
        await enviar(session, telefono, `⚠️ La placa *${placa}* es de *${tipoPlaca}*, pero elegiste *${datos.tipoVehiculo}*.\n\nEscribe otra placa, o responde *${otro}* para cambiar a ${tipoPlaca}.`);
        return;
    }

    let loginData;
    try {
        // Nombre de auditor aún no lo tenemos — se usa un valor temporal solo
        // para validar la placa; el nombre real se pide después y se envía
        // en el paso final (no queda guardado en ningún lado con este valor).
        loginData = await inspApi.loginInspeccion(placa, datos.sedeId, 'Pendiente');
    } catch (error) {
        const mensaje = inspApi.extractErrorMessage(error, 'No pudimos validar la placa. Verifica que sea correcta o contacta al administrador.');
        await enviar(session, telefono, `⚠️ ${mensaje}\n\nIntenta con otra placa, o escribe *MENU* para volver al menú principal.`);
        return;
    }

    const { token, vehiculo } = loginData;

    let hoy;
    try {
        hoy = await inspApi.getInspeccionHoy(token, vehiculo.placa);
    } catch (error) {
        console.error('❌ [inspeccion-flow] Error consultando inspecciones/hoy:', error.message);
        await enviar(session, telefono, '⚠️ No pudimos verificar el historial de hoy para este vehículo.\n\nIntenta con otra placa, o escribe *MENU* para volver al menú principal.');
        return;
    }

    if (hoy && hoy.exists) {
        await enviar(session, telefono, `✅ El vehículo *${vehiculo.placa}* ya tiene registrada la inspección de hoy. ¡Buen viaje!\n\nEscribe otra *placa* para inspeccionar otro vehículo, o escribe *MENU* para volver al menú principal.`);
        return;
    }

    datos.token = token;
    datos.vehiculo = vehiculo;
    datos.tipoVehiculo = datos.tipoVehiculo || tipoPlaca || 'carro';
    datos.step = 'ESPERANDO_AUDITOR';
    await inspSession.actualizarDatos(telefono, datos);
    await enviar(session, telefono, `Vehículo encontrado: *${vehiculo.placa}* (${NOMBRE_TIPO[datos.tipoVehiculo]})\n\nPor favor escribe el *nombre completo* del auditor.`);
}

function mensajeListaItems(datos) {
    return `Estos son los ${itemsDe(datos).length} puntos a revisar${datos.tipoVehiculo === 'moto' ? ' de la moto' : ''}:\n\n${listaItems(datos)}\n\n` +
        `Escribe el/los *número(s)* de los ítems dañados, separados por coma si hay varios (ej: *2, 5, 7*), o escribe *NINGUNO* si el vehículo está en buen estado.`;
}

/**
 * Antes de pedir los ítems dañados, se piden 4 fotos generales del vehículo
 * (delantera/trasera/izquierda/derecha) por el mismo mecanismo de link único
 * con cámara obligatoria que las fotos de daños — así se evita que suban
 * fotos viejas de la galería. El bot NO sigue la conversación aquí: queda a
 * la espera de que el backend avise (ver continuarDespuesDeFotosVehiculo)
 * cuando el auditor termine de subirlas.
 */
async function pasoAuditor(session, telefono, datos, texto) {
    if (!texto || texto.length < 3) {
        await enviar(session, telefono, 'Por favor escribe el nombre completo del auditor.');
        return;
    }
    datos.auditorNombre = texto;

    let linkData;
    try {
        linkData = await inspApi.getUploadToken({
            placa: datos.vehiculo.placa,
            sedeId: datos.sedeId,
            sedeNombre: datos.sedeNombre,
            auditorNombre: datos.auditorNombre,
            tipo: 'vehiculo',
            telefono,
        });
    } catch (error) {
        console.error('❌ [inspeccion-flow] Error generando link de fotos del vehículo:', error.message);
        const mensaje = inspApi.extractErrorMessage(error, 'No pudimos generar el link para las fotos del vehículo.');
        await enviar(session, telefono, `⚠️ ${mensaje}\n\nIntenta de nuevo escribiendo *INSPECCION*, o escribe *MENU* para volver al menú principal.`);
        await inspSession.cerrarSesion(telefono);
        return;
    }

    datos.step = 'ESPERANDO_FOTOS_VEHICULO';
    datos.linkToken = linkData.token;
    datos.linkUrl = linkData.uploadUrl;
    await inspSession.actualizarDatos(telefono, datos);
    await enviar(session, telefono,
        `📸 *Antes de revisar el vehículo: 4 fotos generales (${ITEMS_FOTOS_VEHICULO.join(', ')})*\n\n` +
        `Abre este link y toma una foto con la *cámara* de tu celular por cada lado (no puedes elegir fotos de la galería):\n\n` +
        `${linkData.uploadUrl}\n\n` +
        `⏱️ El link vence en 30 minutos. Cuando termines, seguimos aquí mismo con la revisión.\n` +
        `Si no vas a continuar, escribe *CANCELAR*.`
    );
}

/**
 * Llamado por el backend (whatsapp-api HTTP endpoint) cuando el auditor
 * terminó de subir las 4 fotos generales del vehículo en /insp-fotos. Retoma
 * la conversación en el paso de ítems dañados.
 */
async function continuarDespuesDeFotosVehiculo(session, sessionName, telefono, fotos, socket) {
    const sesion = await inspSession.obtenerSesionActiva(telefono);
    if (!sesion || (sesion.datos || {}).step !== 'ESPERANDO_FOTOS_VEHICULO') {
        console.warn(`⚠️ [inspeccion-flow] continuarDespuesDeFotosVehiculo: no hay sesión en ESPERANDO_FOTOS_VEHICULO para ${telefono}`);
        return;
    }
    const datos = sesion.datos;
    datos.fotosVehiculo = fotos;
    datos.danos = []; // { item_nombre, foto_url, comentario }
    datos.tipoVehiculo = datos.tipoVehiculo || tipoPorPlaca(datos.vehiculo?.placa || '') || 'carro';
    datos.step = 'ESPERANDO_ITEM_DANADO';
    await inspSession.actualizarDatos(telefono, datos);
    await enviar(session, telefono, `✅ Fotos del vehículo recibidas.\n\n${mensajeListaItems(datos)}`);
}

/**
 * Acepta NINGUNO, o uno o varios números separados por coma (ej: "2, 5, 7")
 * en un solo mensaje — no se pregunta "¿hay otro daño?" iterativamente.
 */
async function pasoItemDanado(session, telefono, datos, texto) {
    const textoUpper = texto.trim().toUpperCase();

    if (textoUpper === 'NINGUNO') {
        datos.danos = [];
        await inspSession.actualizarDatos(telefono, datos);
        await finalizarSinDanos(session, telefono, datos);
        return;
    }

    const numeros = [...new Set(
        texto.split(',')
            .map(s => parseInt(s.trim(), 10))
            .filter(n => Number.isInteger(n) && n >= 1 && n <= itemsDe(datos).length)
    )];

    if (numeros.length === 0) {
        await enviar(session, telefono, `No entendí tu respuesta. Escribe el/los número(s) del ítem dañado, separados por coma si hay varios (ej: *2, 5, 7*), o *NINGUNO* si no hay daños:\n\n${listaItems(datos)}`);
        return;
    }

    datos.itemsDanados = numeros.map(n => itemsDe(datos)[n - 1]);
    datos.descripciones = {};
    datos.descIndex = 0;
    datos.step = 'ESPERANDO_DESCRIPCION_ITEM';
    await inspSession.actualizarDatos(telefono, datos);
    await enviar(session, telefono, `Cuéntanos qué está mal en *${datos.itemsDanados[0]}*:`);
}

async function pasoDescripcionItem(session, telefono, datos, texto) {
    const itemActual = datos.itemsDanados[datos.descIndex];

    if (!texto || !texto.trim()) {
        await enviar(session, telefono, `Por favor escribe una breve descripción del daño en *${itemActual}*.`);
        return;
    }

    datos.descripciones[itemActual] = texto.trim();
    datos.descIndex += 1;

    if (datos.descIndex < datos.itemsDanados.length) {
        const siguiente = datos.itemsDanados[datos.descIndex];
        await inspSession.actualizarDatos(telefono, datos);
        await enviar(session, telefono, `Cuéntanos qué está mal en *${siguiente}*:`);
        return;
    }

    datos.danos = datos.itemsDanados.map(nombre => ({ item_nombre: nombre, comentario: datos.descripciones[nombre] }));
    await inspSession.actualizarDatos(telefono, datos);
    await enviarLinkFotos(session, telefono, datos);
}

/**
 * Caso "sin novedades": no requiere fotos, se crea la inspección directo.
 */
async function finalizarSinDanos(session, telefono, datos) {
    const items = itemsDe(datos).map(nombre => ({ item_nombre: nombre, calificacion: 'Bueno', foto_url: null, comentario: null }));
    try {
        const resultado = await inspApi.crearInspeccion(datos.token, {
            placa: datos.vehiculo.placa,
            sedeId: datos.sedeId,
            auditorNombre: datos.auditorNombre,
            items,
            fotosVehiculo: datos.fotosVehiculo,
        });
        await inspSession.cerrarSesion(telefono);
        const porcentaje = (resultado && resultado.porcentaje != null) ? resultado.porcentaje : 100;
        const verUrl = resultado && resultado.id ? `${config.INSP_API_URL}/ver/${resultado.id}` : null;
        await enviar(session, telefono,
            `✅ *Inspección registrada*\n\n` +
            `Placa: *${datos.vehiculo.placa}*\n` +
            `Sede: *${datos.sedeNombre}*\n` +
            `Auditor: *${datos.auditorNombre}*\n` +
            `Estado del vehículo: *${porcentaje}%*\n\n` +
            (verUrl ? `Ver inspección: ${verUrl}\n\n` : '') +
            `Gracias por completar la inspección.`
        );
    } catch (error) {
        const status = error.response?.status;
        if (status === 409) {
            await inspSession.cerrarSesion(telefono);
            await enviar(session, telefono, '✅ Este vehículo ya tenía registrada la inspección de hoy.');
            return;
        }
        console.error('❌ [inspeccion-flow] Error creando inspección:', error.message);
        const mensaje = inspApi.extractErrorMessage(error, 'No pudimos registrar la inspección.');
        await inspSession.cerrarSesion(telefono);
        await enviar(session, telefono, `⚠️ ${mensaje}\n\nPuedes intentar de nuevo escribiendo *INSPECCION*.`);
    }
}

/**
 * Caso "con daños": genera el link único de fotos (cámara obligatoria, una
 * por cada daño reportado) y lo envía. El backend crea la inspección cuando
 * el auditor termina de subir las fotos ahí — el bot no llama a crearInspeccion.
 */
async function enviarLinkFotos(session, telefono, datos) {
    let linkData;
    try {
        linkData = await inspApi.getUploadToken({
            placa: datos.vehiculo.placa,
            sedeId: datos.sedeId,
            sedeNombre: datos.sedeNombre,
            auditorNombre: datos.auditorNombre,
            tipo: 'danos',
            telefono,
            danos: datos.danos,
            fotosVehiculo: datos.fotosVehiculo,
        });
    } catch (error) {
        console.error('❌ [inspeccion-flow] Error generando link de fotos:', error.message);
        const mensaje = inspApi.extractErrorMessage(error, 'No pudimos generar el link para las fotos.');
        await enviar(session, telefono, `⚠️ ${mensaje}\n\nIntenta de nuevo escribiendo *INSPECCION*, o escribe *MENU* para volver al menú principal.`);
        await inspSession.cerrarSesion(telefono);
        return;
    }

    datos.step = 'ESPERANDO_FOTOS_DANOS';
    datos.linkToken = linkData.token;
    datos.linkUrl = linkData.uploadUrl;
    await inspSession.actualizarDatos(telefono, datos);
    await enviar(session, telefono,
        `📸 *Último paso: fotos de los daños reportados (${datos.danos.length})*\n\n` +
        `Abre este link y toma una foto con la *cámara* de tu celular por cada daño (no puedes elegir fotos de la galería):\n\n` +
        `${linkData.uploadUrl}\n\n` +
        `⏱️ El link vence en 30 minutos. Tu inspección queda registrada automáticamente al enviar las fotos ahí.\n` +
        `Si no vas a continuar, escribe *CANCELAR*.`
    );
}

module.exports = { esperaFotos, handleMessage, hasActiveSession, continuarDespuesDeFotosVehiculo };
