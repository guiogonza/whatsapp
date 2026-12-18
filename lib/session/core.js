/**
 * Módulo Core de Sesiones
 * Maneja la creación, conexión y gestión de sesiones de WhatsApp con Baileys
 */

const { DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');
const adapterFactory = require('./adapters');
const fs = require('fs').promises;
const path = require('path');
const qrcode = require('qrcode');
const axios = require('axios');

const config = require('../../config');
const database = require('../../database-postgres');
const { getProxyAgentForSession, releaseProxyForSession, maskProxy } = require('./proxy');
const { logMessageSent, logMessageReceived } = require('./logging');
const { sendMessageWithRetry, sendNotificationToAdmin } = require('./messaging');
const { formatPhoneNumber, sleep } = require('./utils');
const rotation = require('./rotation');
const { processGPSwoxMessage, hasActiveConversation, isGPSwoxSession, isGPSwoxDedicatedMode } = require('./gpswox-session');
const fxSession = require('./fx-session');
const preopFlow = require('./preop-flow');
const empresaPref = require('./empresa-pref');
const inspFlow = require('./inspeccion-flow');

// Almacén de sesiones
const sessions = {};

// Mapeo LID ↔ PN (Phone Number) para resolver IDs de WhatsApp
const lidToPhoneMap = new Map();
const phoneToLidMap = new Map();

/**
 * Registra un mapeo LID ↔ PN
 */
function registerLidMapping(lid, phone) {
    if (lid && phone) {
        const cleanLid = lid.toString().split(':')[0].split('@')[0];
        const cleanPhone = phone.toString().split(':')[0].split('@')[0];
        lidToPhoneMap.set(cleanLid, cleanPhone);
        phoneToLidMap.set(cleanPhone, cleanLid);
        console.log(`🔗 Mapeo registrado: LID ${cleanLid} ↔ PN ${cleanPhone}`);
    }
}

/**
 * Resuelve un LID a número de teléfono
 */
function resolvePhoneFromLid(lid) {
    const cleanLid = lid.toString().split(':')[0].split('@')[0];
    return lidToPhoneMap.get(cleanLid) || null;
}

// Tracking de sesiones en uso manual
const manualUseSessions = new Map();
const MANUAL_USE_TIMEOUT = 5 * 60 * 1000;

// Tracking de respuestas automáticas por conversación
const autoResponseCounters = new Map();

// Cooldown para notificaciones de desconexión (30 minutos)
const DISCONNECT_NOTIFY_COOLDOWN_MS = 30 * 60 * 1000;
const lastDisconnectNotify = new Map();

// Tracking de errores 403 (Forbidden) por sesión
const forbiddenCounts = new Map();

// Tracking de contadores de 401 (loggedOut) persistente entre recreaciones
// IMPORTANTE: Este mapa NO se borra al recrear la sesión para detectar loops infinitos
const persistentLoggedOutCounts = new Map();
const persistentRetryCounts = new Map();
const MAX_PERSISTENT_401_COUNT = 10; // Máximo total de 401s antes de marcar para limpieza

// Tracking de sesiones estancadas (no conectan después de cierto tiempo)
const sessionStartingTimestamps = new Map();
const STALE_SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutos (dar tiempo para escanear QR)
const STALE_SESSION_CHECK_INTERVAL_MS = 5 * 60 * 1000; // Revisar cada 5 minutos
let staleSessionCleanerInterval = null;

// Conversación IA Anti-Ban
let activeConversationPhones = new Set();

// Sesiones que deben usar conexión directa (proxy falló múltiples veces)
const forceDirectConnectionSessions = new Set();

// Inyectar sesiones al módulo de rotación
rotation.injectSessions(sessions);

/**
 * Carga todas las sesiones existentes en el disco
 */
async function loadSessionsFromDisk() {
    try {
        await fs.mkdir(config.SESSION_DATA_PATH, { recursive: true });
        
        const files = await fs.readdir(config.SESSION_DATA_PATH);
        console.log(`📂 Buscando sesiones en ${config.SESSION_DATA_PATH}...`);
        
        let loadedCount = 0;
        
        for (const file of files) {
            if (file.startsWith('.')) continue;
            
            const fullPath = path.join(config.SESSION_DATA_PATH, file);
            try {
                const stat = await fs.stat(fullPath);
                
                if (stat.isDirectory()) {
                    // Detectar tipo de adaptador guardado
                    let savedAdapterType = null;
                    try {
                        savedAdapterType = (await fs.readFile(path.join(fullPath, '.adapter-type'), 'utf-8')).trim();
                        adapterFactory.setAdapterForSession(file, savedAdapterType);
                    } catch (e) {}
                    
                    // Verificar credenciales según el tipo de adaptador
                    const hasBaileysAuth = await fs.access(path.join(fullPath, 'creds.json')).then(() => true).catch(() => false);
                    const hasWWJSAuth = savedAdapterType === 'whatsapp-web-js';
                    const hasValidAuth = hasBaileysAuth || hasWWJSAuth;
                    
                    if (hasValidAuth) {
                        console.log(`📱 Cargando sesión: ${file} (adaptador: ${savedAdapterType || 'auto'})`);
                        await createSession(file);
                        loadedCount++;
                    } else {
                        console.log(`⚠️ Carpeta ${file} ignorada (sin credenciales válidas). Eliminando...`);
                        try {
                            await fs.rm(fullPath, { recursive: true, force: true });
                            console.log(`🗑️ Carpeta inválida ${file} eliminada`);
                        } catch (delErr) {
                            console.error(`❌ Error eliminando carpeta inválida ${file}:`, delErr.message);
                        }
                    }
                }
            } catch (err) {
                console.error(`Error procesando ${file}:`, err.message);
            }
        }
        
        console.log(`✅ Se cargaron ${loadedCount} sesiones del disco`);
        
        // Iniciar el limpiador de sesiones estancadas
        startStaleSessionCleaner();
        
        return loadedCount;
    } catch (error) {
        console.error('❌ Error cargando sesiones del disco:', error.message);
        return 0;
    }
}

/**
 * Ejecuta la limpieza de sesiones estancadas (puede llamarse manualmente)
 */
async function runStaleSessionCleaner() {
    console.log('🧹 Ejecutando limpiador de sesiones estancadas...');
    const now = Date.now();
    const staleSessions = [];
    
    // Primero: revisar sesiones en el mapa de timestamps
    for (const [sessionName, startTime] of sessionStartingTimestamps.entries()) {
        const session = sessions[sessionName];
        const elapsedMs = now - startTime;
        
        // Si la sesión no existe o ya está conectada, limpiar el tracking
        if (!session || session.state === config.SESSION_STATES.READY) {
            sessionStartingTimestamps.delete(sessionName);
            continue;
        }
        
        // EXCEPCIÓN: No eliminar sesiones WAITING_FOR_QR que tienen QR válido (usuario puede estar por escanear)
        if (session.state === config.SESSION_STATES.WAITING_FOR_QR && session.qr) {
            // Dar más tiempo si tiene QR (hasta el timeout)
            if (elapsedMs <= STALE_SESSION_TIMEOUT_MS) {
                continue;
            }
        }
        
        // Si lleva más del timeout sin conectarse
        if (elapsedMs > STALE_SESSION_TIMEOUT_MS) {
            staleSessions.push({
                name: sessionName,
                state: session?.state,
                elapsedMinutes: Math.floor(elapsedMs / 60000)
            });
        }
    }
    
    // Segundo: revisar TODAS las sesiones en estado ERROR que NO están en el mapa
    for (const [sessionName, session] of Object.entries(sessions)) {
        if (session.state === config.SESSION_STATES.ERROR && !sessionStartingTimestamps.has(sessionName)) {
            console.log(`⚠️ Sesión ${sessionName} en ERROR sin timestamp registrado. Agregando para limpieza...`);
            // Agregarla al mapa con timestamp actual para que se limpie en 5 minutos
            // O si ya tiene startTime antiguo, limpiar inmediatamente
            const sessionAge = session.startTime ? (now - new Date(session.startTime).getTime()) : 0;
            if (sessionAge > STALE_SESSION_TIMEOUT_MS) {
                staleSessions.push({
                    name: sessionName,
                    state: session.state,
                    elapsedMinutes: Math.floor(sessionAge / 60000)
                });
            } else {
                sessionStartingTimestamps.set(sessionName, Date.now());
            }
        }
    }
    
    // Eliminar sesiones estancadas
    for (const stale of staleSessions) {
        console.log(`⏰ Sesión ${stale.name} estancada por ${stale.elapsedMinutes}+ minutos (estado: ${stale.state}). Eliminando...`);
        
        try {
            await closeSession(stale.name);
            await deleteSessionData(stale.name);
            sessionStartingTimestamps.delete(stale.name);
            console.log(`🗑️ Sesión estancada ${stale.name} eliminada exitosamente`);
        } catch (err) {
            console.error(`❌ Error eliminando sesión estancada ${stale.name}:`, err.message);
        }
    }
    
    if (staleSessions.length > 0) {
        console.log(`🧹 Limpiador: ${staleSessions.length} sesiones estancadas eliminadas`);
    } else {
        console.log('🧹 Limpiador: No hay sesiones estancadas');
    }
    
    return staleSessions.length;
}

/**
 * Inicia el limpiador periódico de sesiones estancadas
 * Elimina sesiones que llevan más de 5 minutos sin conectarse
 */
function startStaleSessionCleaner() {
    if (staleSessionCleanerInterval) {
        clearInterval(staleSessionCleanerInterval);
    }
    
    console.log('🧹 Iniciando limpiador de sesiones estancadas (cada 5 minutos)');
    
    staleSessionCleanerInterval = setInterval(runStaleSessionCleaner, STALE_SESSION_CHECK_INTERVAL_MS);
}

/**
 * Crea un logger personalizado que captura mapeos LID↔PN
 */
function createLidCapturingLogger() {
    const baseLogger = pino({ level: 'debug' });
    return {
        level: 'debug',
        fatal: baseLogger.fatal.bind(baseLogger),
        error: baseLogger.error.bind(baseLogger),
        warn: baseLogger.warn.bind(baseLogger),
        info: (obj, msg) => {
            if (obj?.pnUser && obj?.lidUser) registerLidMapping(obj.lidUser, obj.pnUser);
            baseLogger.info(obj, msg);
        },
        debug: (obj, msg) => {
            if (obj?.pnUser && obj?.lidUser) registerLidMapping(obj.lidUser, obj.pnUser);
            baseLogger.debug(obj, msg);
        },
        trace: baseLogger.trace.bind(baseLogger),
        child: (bindings) => {
            if (bindings?.pnUser && bindings?.lidUser) registerLidMapping(bindings.lidUser, bindings.pnUser);
            return baseLogger.child(bindings);
        }
    };
}

/**
 * Crea una nueva sesión de WhatsApp con adaptadores multi-librería
 * Rota automáticamente entre Baileys Standard, Baileys Stealth y whatsapp-web.js
 */
async function createSession(sessionName) {
    console.log(`\n📱 Iniciando sesión ${sessionName}...`);
    
    if (sessions[sessionName]) {
        console.log(`⚠️ La sesión ${sessionName} ya existe`);
        return sessions[sessionName];
    }
    
    try {
        const authPath = path.join(config.SESSION_DATA_PATH, sessionName);
        await fs.mkdir(authPath, { recursive: true });
        
        // Seleccionar adaptador (round-robin entre librerías disponibles)
        const adapter = adapterFactory.getAdapterForSession(sessionName);
        console.log(`🔧 Adaptador seleccionado: ${adapter.getType()}`);
        
        // Logger personalizado que captura mapeos LID↔PN
        const logger = createLidCapturingLogger();
        
        // Obtener proxy único para esta sesión
        // Si la sesión falló múltiples veces con proxy, usar conexión directa
        let currentProxyAgent = null;
        if (forceDirectConnectionSessions.has(sessionName)) {
            console.log(`🌐 ${sessionName}: forzando conexión directa (proxy falló previamente)`);
            releaseProxyForSession(sessionName);
        } else {
            currentProxyAgent = await getProxyAgentForSession(sessionName);
        }
        if (currentProxyAgent) {
            console.log(`🌐 Proxy SOCKS5 asignado a sesión: ${sessionName} (IP única)`);
        } else if (!forceDirectConnectionSessions.has(sessionName)) {
            console.log('🌐 Usando conexión directa para sesión:', sessionName, '(IP VPS)');
        }
        
        // Conectar usando el adaptador seleccionado
        const { socket, saveCreds, adapterType } = await adapter.connect(authPath, {
            logger,
            agent: currentProxyAgent
        });
        
        // Guardar tipo de adaptador para reconexiones
        try {
            await fs.writeFile(path.join(authPath, '.adapter-type'), adapterType, 'utf-8');
        } catch (e) {}
        
        const session = {
            name: sessionName,
            socket,
            adapterType,
            state: config.SESSION_STATES.STARTING,
            qr: null,
            qrCount: 0,
            phoneNumber: null,
            info: null,
            startTime: new Date(),
            lastActivity: new Date(),
            messages: [],
            messagesSentCount: 0,
            messagesReceivedCount: 0,
            consolidatedCount: 0,
            retryCount: 0,
            authPath,
            saveCreds,
            loggedOutCount: 0
        };
        
        // Registrar timestamp de inicio para detectar sesiones estancadas
        sessionStartingTimestamps.set(sessionName, Date.now());
        
        sessions[sessionName] = session;
        
        // Manejar eventos de conexión
        socket.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr, isNewLogin } = update;
            
            console.log(`📶 ${sessionName} connection.update:`, JSON.stringify({ connection, qr: !!qr, isNewLogin, statusCode: lastDisconnect?.error?.output?.statusCode }));
            
            if (qr) {
                session.qr = qr;
                session.qrCount++;
                session.state = config.SESSION_STATES.WAITING_FOR_QR;
                console.log(`📱 QR generado para ${sessionName} (${session.qrCount})`);
            }
            
            if (connection === 'close') {
                await handleConnectionClose(session, sessionName, lastDisconnect);
            }
            
            if (connection === 'open') {
                session.state = config.SESSION_STATES.READY;
                session.retryCount = 0;
                session.qr = null;
                session.qrCount = 0;
                session.loggedOutCount = 0;
                
                // Registrar timestamp de sesión READY para el sistema de descanso rotativo
                rotation.registerSessionReady(sessionName);
                
                // Limpiar timestamp de sesión estancada ya que está conectada
                sessionStartingTimestamps.delete(sessionName);
                
                // Limpiar contadores persistentes de 401 ya que la sesión conectó exitosamente
                persistentLoggedOutCounts.delete(sessionName);
                persistentRetryCounts.delete(sessionName);
                forceDirectConnectionSessions.delete(sessionName);
                
                const user = socket.user;
                if (user) {
                    session.phoneNumber = user.id.split(':')[0];
                    session.lid = socket.authState?.creds?.me?.lid ? socket.authState.creds.me.lid.split(':')[0] : null;
                    session.info = {
                        wid: user.id,
                        phone: session.phoneNumber,
                        lid: session.lid,
                        pushname: user.name || 'Usuario'
                    };
                    
                    console.log(`✅ ${sessionName} conectado: ${session.phoneNumber}`);
                    try { await saveCreds(); } catch (e) {}
                }
            }
        });
        
        socket.ev.on('creds.update', saveCreds);
        
        // Manejar mensajes entrantes
        socket.ev.on('messages.upsert', async (m) => {
            // Todos los mensajes del lote, y los que llegaron mientras el bot estaba desconectado si son recientes
            // (ver entrantes.js; antes solo el primero y solo los "en vivo")
            const descartados = [];
            const lista = require('./entrantes').aProcesar(sessionName, m, Date.now(), descartados);
            if (descartados.length) console.log(`⏭️ ${sessionName}: ${descartados.length} mensaje(s) pendiente(s) muy viejo(s), no se responden`);
            for (const { mensaje, pendienteSeg } of lista) {
                if (pendienteSeg != null) console.log(`📥 ${sessionName}: mensaje recibido mientras estaba desconectado (hace ${pendienteSeg}s), se atiende`);
                try {
                    await handleIncomingMessage(session, sessionName, { ...m, type: 'notify', messages: [mensaje] }, socket);
                } catch (error) {
                    console.error(`❌ ${sessionName}: error atendiendo un mensaje: ${error.message}`);
                }
            }
        });
        
        return session;
        
    } catch (error) {
        console.error(`❌ Error creando sesión ${sessionName}:`, error.message);
        if (sessions[sessionName]) {
            sessions[sessionName].state = config.SESSION_STATES.ERROR;
        }
        throw error;
    }
}

/**
 * Maneja el cierre de conexión
 */
async function handleConnectionClose(session, sessionName, lastDisconnect) {
    // Limpiar timestamp de sesión READY al desconectarse
    rotation.clearSessionReady(sessionName);
    
    // PRIMERO: Verificar si la sesión está siendo eliminada (prioridad máxima)
    if (session.isBeingDeleted) {
        console.log(`🗑️ Sesión ${sessionName} marcada para eliminación, no se reconectará`);
        session.state = config.SESSION_STATES.DISCONNECTED;
        sessionStartingTimestamps.delete(sessionName);
        delete sessions[sessionName];
        return;
    }

    const statusCode = lastDisconnect?.error?.output?.statusCode;
    const errorMessage = lastDisconnect?.error?.message || '';
    const errorTrace = lastDisconnect?.error?.toString() || '';
    let shouldReconnect = statusCode !== DisconnectReason.loggedOut;
    const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
    const isForbidden = statusCode === 403; // Número bloqueado/baneado
    const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
    
    // Detectar error de proxy SOCKS5 (autenticación fallida)
    const isProxyAuthError = statusCode === 500 && 
        (errorMessage.includes('Socks5 Authentication failed') || 
         errorTrace.includes('Socks5 Authentication failed'));
    
    if (isProxyAuthError) {
        const proxyRetryCount = (session.proxyRetryCount || 0) + 1;
        console.log(`🌐❌ ${sessionName} error de autenticación SOCKS5 (intento ${proxyRetryCount}/3). Liberando proxy...`);
        releaseProxyForSession(sessionName);
        
        if (proxyRetryCount >= 3) {
            console.log(`⚠️ ${sessionName} falló con 3 proxies distintos. Conectando sin proxy...`);
            forceDirectConnectionSessions.add(sessionName);
        }
        
        session.state = config.SESSION_STATES.RECONNECTING;
        if (session.socket) {
            try { await session.socket.ws?.close(); } catch (e) {}
        }
        await sleep(3000);
        delete sessions[sessionName];
        await createSession(sessionName);
        return;
    }
    
    // IMPORTANTE: El 515 con "Stream Errored" después de un nuevo login es NORMAL
    // Solo es error de sincronización real si es 440 o tiene "sync" sin ser 515
    const isSyncError = statusCode === 440 || (errorMessage.includes('sync') && !isRestartRequired);

    // Si es 515 (restart required), NO es un error de sincronización - solo necesita reconectar
    // Este es el comportamiento normal después de escanear QR
    if (isRestartRequired) {
        console.log(`🔄 ${sessionName} requiere restart (código ${statusCode}). Reconectando SIN eliminar datos...`);
        session.state = config.SESSION_STATES.RECONNECTING;
        session.retryCount = (session.retryCount || 0) + 1;
        
        if (session.retryCount <= 5) {
            if (session.socket) {
                try { await session.socket.ws?.close(); } catch (e) {}
            }
            await sleep(2000);
            delete sessions[sessionName];
            await createSession(sessionName);
        } else {
            session.state = config.SESSION_STATES.ERROR;
            sessionStartingTimestamps.set(sessionName, Date.now());
            console.log(`❌ ${sessionName} superó el límite de reintentos (5) tras restartRequired`);
        }
        return;
    }

    // Manejar error de sincronización REAL (440) - "Se cerró la sesión de tus dispositivos"
    if (isSyncError) {
        console.log(`🔄 ${sessionName} error de sincronización detectado (código ${statusCode}). Limpiando sesión...`);
        console.log(`⚠️ Este error ocurre cuando WhatsApp no puede verificar la sincronización entre dispositivos.`);
        console.log(`📱 La sesión necesita ser revinculada escaneando el QR nuevamente.`);
        
        session.state = config.SESSION_STATES.WAITING_FOR_QR;
        
        try {
            if (session.socket) {
                try { await session.socket.ws?.close(); } catch (e) {}
            }
            // Eliminar datos de autenticación para forzar nuevo QR
            await deleteSessionData(sessionName);
            releaseProxyForSession(sessionName);
        } catch (cleanErr) {
            console.error(`❌ Error limpiando datos de ${sessionName}: ${cleanErr.message}`);
        }
        
        // Esperar antes de recrear para evitar rate limiting
        await sleep(5000);
        delete sessions[sessionName];
        await createSession(sessionName);
        return;
    }

    // Manejar 403 (Forbidden) - número bloqueado por WhatsApp
    if (isForbidden) {
        const count = (forbiddenCounts.get(sessionName) || 0) + 1;
        forbiddenCounts.set(sessionName, count);
        console.log(`🚫 ${sessionName} recibió 403 (Forbidden) - intento ${count}/5`);
        
        if (count >= 5) {
            console.log(`⛔ ${sessionName} bloqueado por WhatsApp (403 x${count}). Eliminando sesión...`);
            session.state = config.SESSION_STATES.ERROR;
            sessionStartingTimestamps.set(sessionName, Date.now());
            forbiddenCounts.delete(sessionName);
            if (session.socket) {
                try { await session.socket.ws?.close(); } catch (e) {}
            }
            return;
        }
        
        // Esperar más tiempo entre intentos para 403
        const waitTime = count * 30; // 30s, 60s, 90s, 120s
        console.log(`⏳ Esperando ${waitTime}s antes de reintentar (403)...`);
        await sleep(waitTime * 1000);
        delete sessions[sessionName];
        await createSession(sessionName);
        return;
    }

    if (isLoggedOut && session.retryCount < 3) {
        console.log(`⚠️ ${sessionName} recibió estado ${statusCode} (loggedOut). Intentando rescate rápido (${session.retryCount + 1}/3)...`);
        shouldReconnect = true;
    }
    
    console.log(`❌ ${sessionName} desconectado. Status: ${statusCode}. Reconectar: ${shouldReconnect}`);
    // 405 = WhatsApp rechazó la versión de WhatsApp Web: se vuelve a consultar en la próxima conexión (ver adapters/wa-version.js)
    if (statusCode === 405) require('./adapters/wa-version').invalidar();
    notifySessionDisconnect(sessionName, statusCode);

    if (shouldReconnect) {
        const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
        const isQRConnectionClose = statusCode === DisconnectReason.connectionClosed || statusCode === 428;
        
        if (session.qr && isQRConnectionClose && !isRestartRequired) {
            console.log(`⏳ ${sessionName} cierre temporal durante QR, esperando reconexión automática...`);
            session.state = config.SESSION_STATES.WAITING_FOR_QR;
            return;
        }
        
        if (isRestartRequired) {
            session.state = config.SESSION_STATES.RECONNECTING;
            session.retryCount++;
            if (session.retryCount <= 5) {
                console.log(`🔄 ${sessionName} necesita restart (515). Reintentando en 2s (${session.retryCount}/5)...`);
                if (session.socket) {
                    try { await session.socket.ws?.close(); } catch (e) {}
                }
                await sleep(2000);
                delete sessions[sessionName];
                await createSession(sessionName);
            } else {
                session.state = config.SESSION_STATES.ERROR;
                console.log(`❌ ${sessionName} superó el límite de reintentos (5) tras restartRequired`);
            }
            return;
        }

        if (isLoggedOut) {
            // Usar contadores PERSISTENTES que no se pierden al recrear la sesión
            const persistentCount = (persistentLoggedOutCounts.get(sessionName) || 0) + 1;
            persistentLoggedOutCounts.set(sessionName, persistentCount);
            
            const persistentRetry = (persistentRetryCounts.get(sessionName) || 0) + 1;
            persistentRetryCounts.set(sessionName, persistentRetry);
            
            session.loggedOutCount = persistentCount;
            session.retryCount = persistentRetry;
            
            console.log(`⚠️ ${sessionName} recibió 401 (conteo persistente: ${persistentCount}/${MAX_PERSISTENT_401_COUNT}, retry: ${persistentRetry})`);
            
            // Si recibe 401 más de MAX_PERSISTENT_401_COUNT veces en total, eliminar permanentemente
            if (persistentCount >= MAX_PERSISTENT_401_COUNT) {
                console.log(`⛔ ${sessionName} recibió 401 ${persistentCount} veces en total. ELIMINANDO SESIÓN PERMANENTEMENTE.`);
                session.state = config.SESSION_STATES.ERROR;
                
                // Limpiar contadores persistentes
                persistentLoggedOutCounts.delete(sessionName);
                persistentRetryCounts.delete(sessionName);
                
                // Cerrar socket y eliminar datos
                if (session.socket) {
                    try { await session.socket.ws?.close(); } catch (e) {}
                }
                try {
                    await deleteSessionData(sessionName);
                } catch (e) {}
                
                delete sessions[sessionName];
                sessionStartingTimestamps.delete(sessionName);
                console.log(`🗑️ Sesión ${sessionName} eliminada permanentemente por loop de 401`);
                return;
            }
            
            // Primeros 3 intentos de rescate rápido
            if (persistentRetry <= 3) {
                session.state = config.SESSION_STATES.RECONNECTING;
                console.log(`⚠️ ${sessionName} recibió 401 (loggedOut ${persistentCount}x). Intento de rescate ${persistentRetry}/3 en 3s...`);
                if (session.socket) {
                    try { await session.socket.ws?.close(); } catch (e) {}
                }
                await sleep(3000);
                delete sessions[sessionName];
                await createSession(sessionName);
                return;
            }
            
            // Después de 3 intentos, limpiar datos y pedir nuevo QR (solo 1 vez, si persistentRetry == 4)
            if (persistentRetry === 4) {
                session.state = config.SESSION_STATES.WAITING_FOR_QR;
                console.log(`🧹 ${sessionName} continúa con 401 tras 3 intentos. Limpiando datos y esperando nuevo QR...`);
                try {
                    if (session.socket) {
                        try { await session.socket.ws?.close(); } catch (e) {}
                    }
                    await deleteSessionData(sessionName);
                } catch (cleanErr) {
                    console.error(`❌ Error limpiando datos de ${sessionName}: ${cleanErr.message}`);
                }
                delete sessions[sessionName];
                await createSession(sessionName);
                return;
            }
            
            // Si persistentRetry > 4, marcar para limpieza y dejar de intentar
            console.log(`⛔ ${sessionName} persistentRetry=${persistentRetry}. Marcando para limpieza...`);
            session.state = config.SESSION_STATES.ERROR;
            sessionStartingTimestamps.set(sessionName, Date.now());
            if (session.socket) {
                try { await session.socket.ws?.close(); } catch (e) {}
            }
            return;
        }

        session.state = config.SESSION_STATES.RECONNECTING;
        session.retryCount++;

        if (session.retryCount <= 5) {
            console.log(`🔄 Reintentando conexión ${sessionName} (${session.retryCount}/5) en 5s...`);
            if (session.socket) {
                try { await session.socket.ws?.close(); } catch (e) {}
            }
            await sleep(5000);
            delete sessions[sessionName];
            await createSession(sessionName);
        } else {
            session.state = config.SESSION_STATES.ERROR;
            // Registrar para que el limpiador de sesiones estancadas la elimine
            sessionStartingTimestamps.set(sessionName, Date.now());
            if (session.socket) {
                try { await session.socket.ws?.close(); } catch (e) {}
            }
            console.log(`❌ ${sessionName} superó el límite de reintentos (5). Será eliminada por el limpiador.`);
        }
    } else {
        session.state = config.SESSION_STATES.DISCONNECTED;
        delete sessions[sessionName];
        console.log(`📴 ${sessionName} cerró sesión. Manteniendo datos de autenticación para diagnóstico.`);
    }
}

/**
 * Maneja los mensajes entrantes
 */
// ---------------------------------------------------------------------------
// Reenvío de consultas de trading al proyecto Fx (contenedor mt5-dashboard-fxpro).
// Solo actúa si existe data/fx-inbound.json {url, secret, sesion, telefono, lids?}, solo para esa sesión y ese teléfono.
// Si falla o no aplica, devuelve false y el flujo normal del gateway sigue igual. No toca a otros proyectos.
// ---------------------------------------------------------------------------
const FX_INBOUND_FILE = path.join(__dirname, '..', '..', 'data', 'fx-inbound.json');
const FX_JID_FILE = path.join(__dirname, '..', '..', 'data', 'fx-jid.json');
let fxInboundCache = { t: 0, v: null };
async function loadFxInbound() {
    const now = Date.now();
    if (now - fxInboundCache.t < 30000) return fxInboundCache.v;
    fxInboundCache.t = now;
    try { fxInboundCache.v = JSON.parse(await fs.readFile(FX_INBOUND_FILE, 'utf8')); }
    catch (e) { fxInboundCache.v = null; }
    return fxInboundCache.v;
}
// Envia por la misma conversacion de la que llego el mensaje. Un reintento tras 3 s; si tambien falla se registra y se sigue
// (una excepcion aqui nunca debe tumbar el manejador de mensajes ni la sesion).
async function sendFxReply(socket, jid, text, sessionName) {
    for (let intento = 1; intento <= 2; intento++) {
        try {
            if (!socket || !jid) throw new Error('sin socket o conversacion');
            await socket.sendMessage(jid, { text });
            console.log(`✅ Respuesta de Fx enviada por ${sessionName}`);
            return true;
        } catch (e) {
            console.error(`❌ No se pudo enviar la respuesta de Fx (intento ${intento}/2): ${e.message}`);
            if (intento < 2) await new Promise(res => setTimeout(res, 3000));
        }
    }
    return false;
}
// COINTRA: la respuesta del conductor (4 ultimos del manifiesto) va a monitoreo (torre.apptu.net).
// Solo sesiones de COINTRA_FORWARD_SESSIONS, textos de <=200 caracteres con >=4 digitos. Si monitoreo
// reconoce al remitente (resultado != 'ignorado') el mensaje se da por atendido; si no, sigue su camino normal.
async function forwardToCointra(sessionName, senderPhone, text) {
    const url = process.env.COINTRA_WEBHOOK_URL;
    const secret = process.env.COINTRA_WEBHOOK_SECRET;
    const sesiones = (process.env.COINTRA_FORWARD_SESSIONS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!url || !secret || !text || !sesiones.includes(sessionName)) return false;
    if (text.length > 200 || !/\d{4}/.test(text)) return false;
    const r = await axios.post(url, { phoneNumber: senderPhone, message: text, sessionName },
        { timeout: 8000, headers: { 'X-Internal-Secret': secret } });
    return !!(r.data && r.data.resultado && r.data.resultado !== 'ignorado');
}
async function forwardToFx(sessionName, senderNumber, text, socket, jid) {
    const cfg = await loadFxInbound();
    if (!cfg || !cfg.url || !cfg.secret || !cfg.telefono || !text) return false;
    if (sessionName !== cfg.sesion) return false;
    // Enrutado por palabra clave al inicio, como los comandos FX del gateway ('fx', '/fx', '!fx'): "fx dia de mas perdida".
    // palabra_clave "" desactiva el filtro (se reenvia todo lo del telefono autorizado). Sin palabra clave -> flujo normal.
    const palabra = (cfg.palabra_clave === undefined ? 'fx' : String(cfg.palabra_clave)).toLowerCase().trim();
    let consulta = String(text).trim();
    if (palabra) {
        const lower = consulta.toLowerCase();
        const hit = [palabra, '/' + palabra, '!' + palabra].find(k => lower === k || lower.startsWith(k + ' '));
        if (!hit) return false;
        consulta = consulta.slice(hit.length).trim() || 'ayuda';
    }
    const digits = String(senderNumber || '').replace(/\D/g, '');
    // telefonos autorizados: el principal (cfg.telefono) y, opcionalmente, otros del mismo dueno (cfg.telefonos)
    const permitidos = [cfg.telefono, ...(Array.isArray(cfg.telefonos) ? cfg.telefonos : [])]
        .map(x => String(x || '').replace(/\D/g, '')).filter(Boolean);
    const coincide = permitidos.find(p => digits && (digits.endsWith(p) || p.endsWith(digits)));
    const porLid = Array.isArray(cfg.lids) && cfg.lids.map(String).includes(digits);
    if (!coincide && !porLid) return false;
    const permitido = coincide || permitidos[0];
    // Recuerda la conversacion (jid) del telefono autorizado: Fx la usa para ENVIAR alertas (/api/fx-push). Enviar a +57...@s.whatsapp.net
    // falla en esta cuenta, pero por el jid con el que llega el mensaje si funciona.
    try {
        let previo = {};
        try { previo = JSON.parse(await fs.readFile(FX_JID_FILE, 'utf8')) || {}; } catch (e) { previo = {}; }
        const jids = (previo.jids && typeof previo.jids === 'object') ? previo.jids : {};
        jids[permitido] = { jid, ts: Date.now() };
        await fs.writeFile(FX_JID_FILE, JSON.stringify({ jid, sesion: sessionName, ts: Date.now(), jids }));
    } catch (e) { /* no critico */ }
    try {
        // Modo sincrono: Fx devuelve el texto y se responde por la MISMA conversacion (jid) por la que llego el mensaje,
        // igual que los comandos FX del gateway. Enviar a +57...@s.whatsapp.net (send-direct) cuelga/cierra la conexion en esta cuenta.
        const r = await axios.post(cfg.url, { phoneNumber: permitido, message: consulta, sessionName, sincrono: true },
            { timeout: 30000, headers: { 'X-Internal-Secret': cfg.secret } });
        console.log(`📈 Consulta reenviada a Fx (${sessionName})`);
        const respuesta = r.data && typeof r.data.respuesta === 'string' ? r.data.respuesta : '';
        if (!respuesta) return false;                    // Fx ignoro el mensaje (remitente no autorizado): flujo normal
        await sendFxReply(socket, jid, respuesta.slice(0, 3800), sessionName);
        return true;
    } catch (e) {
        console.error(`❌ Error reenviando a Fx: ${e.message}`);
        // Palabra clave + remitente autorizado: siempre se responde algo claro, nunca se cae al comando FX antiguo ni al silencio.
        await sendFxReply(socket, jid, '⚠️ No pude consultar los datos en este momento. Intenta de nuevo en un minuto.', sessionName);
        return true;
    }
}

async function handleIncomingMessage(session, sessionName, m, socket) {
    const message = m.messages[0];
    
    // Detectar cuando el usuario envía un mensaje desde su celular
    if (message.key.fromMe && m.type === 'notify') {
        console.log(`👤📤 ${sessionName} envió mensaje desde celular - marcando como uso manual`);
        markSessionAsManualUse(sessionName);
    }

    if (!message.key.fromMe && m.type === 'notify') {
        const remoteJid = message.key.remoteJid;
        
        // ⚠️ FILTRAR MENSAJES DE STATUS/BROADCAST (historias de WhatsApp)
        if (remoteJid === 'status@broadcast') {
            console.log(`📸 ${sessionName} recibió actualización de estado (historia) - ignorando`);
            return; // No procesar mensajes de historias
        }
        
        // Resolver número real si es un LID (Linked ID)
        let senderPhone = remoteJid;
        let senderNumber = '';
        
        if (remoteJid.endsWith('@lid')) {
            // Es un LID, intentar obtener el número real del mapeo
            const lidNumber = remoteJid.replace('@lid', '');
            
            // Primero: usar nuestro mapeo LID→PN
            const resolvedPhone = resolvePhoneFromLid(lidNumber);
            if (resolvedPhone) {
                senderNumber = resolvedPhone;
                senderPhone = `${resolvedPhone}@s.whatsapp.net`;
                console.log(`🔗 LID ${lidNumber} resuelto a número: ${senderNumber} (desde mapeo)`);
            }
            
            // Primer mensaje de un contacto nuevo: el mapeo propio aún no existe, pero WhatsApp (Baileys 7) trae el número real en
            // remoteJidAlt, o se consulta su repositorio LID. Sin esto la conversación quedaba guardada con el LID y el siguiente
            // mensaje (ya con el número) no la encontraba: el "1" del menú caía en el aviso genérico de notificaciones.
            if (!senderNumber) {
                let pn = null;
                const alt = message.key.remoteJidAlt || message.key.senderPn || '';
                if (typeof alt === 'string' && alt.endsWith('@s.whatsapp.net')) pn = alt.split('@')[0].split(':')[0];
                if (!pn) {
                    try {
                        const r = await socket?.signalRepository?.lidMapping?.getPNForLID?.(remoteJid);
                        if (r) pn = String(r).split('@')[0].split(':')[0];
                    } catch (e) { /* sin repositorio: se usa el LID */ }
                }
                if (pn) {
                    registerLidMapping(lidNumber, pn);
                    senderNumber = pn;
                    senderPhone = `${pn}@s.whatsapp.net`;
                    console.log(`🔗 LID ${lidNumber} resuelto a número: ${pn} (desde WhatsApp)`);
                }
            }

            // Alternativa: usar participant si es grupo
            if (!senderNumber && message.key.participant) {
                senderPhone = message.key.participant;
                senderNumber = message.key.participant.replace('@s.whatsapp.net', '').replace('@c.us', '').split(':')[0];
                console.log(`🔗 Usando participant como número: ${senderNumber}`);
            }
            
            // Si no se pudo resolver, extraer el LID como fallback
            if (!senderNumber) {
                senderNumber = lidNumber;
                console.log(`⚠️ No se pudo resolver LID ${lidNumber} a número real`);
            }
        } else {
            // Es un número normal @s.whatsapp.net
            senderNumber = remoteJid.replace('@s.whatsapp.net', '').replace('@c.us', '').split(':')[0];
        }
        
        console.log(`💬📥 ${sessionName} recibió mensaje de ${remoteJid} (número: ${senderNumber})`);
        
        // Incrementar contador de mensajes recibidos
        session.messagesReceivedCount = (session.messagesReceivedCount || 0) + 1;
        session.lastActivity = new Date();

        const msgObj = message.message || {};
        const incomingText = msgObj.conversation 
            || msgObj.extendedTextMessage?.text 
            || msgObj.imageMessage?.caption 
            || msgObj.videoMessage?.caption 
            || '';

        logMessageReceived(sessionName, message.key.remoteJid, incomingText);

        // Consultas de trading del dueño → proyecto Fx (ver forwardToFx): no se procesan más respuestas automáticas
        try {
            if (await forwardToFx(sessionName, senderNumber, incomingText, socket, message.key.remoteJid)) return;
        } catch (e) {
            console.error(`❌ forwardToFx: ${e.message}`);       // jamas debe impedir el resto del procesamiento normal
        }

        // Respuesta del conductor a COINTRA (ver forwardToCointra): jamas debe impedir el procesamiento normal
        try {
            if (await forwardToCointra(sessionName, senderPhone, incomingText)) return;
        } catch (e) {
            console.error(`❌ forwardToCointra: ${e.message}`);
        }
        
        if (!session.messages) session.messages = [];
        session.messages.push({
            timestamp: new Date(),
            from: message.key.remoteJid,
            message: incomingText || '[mensaje sin texto]',
            direction: 'IN',
            status: 'received'
        });
        
        if (session.messages.length > config.MAX_MESSAGE_HISTORY) {
            session.messages = session.messages.slice(-config.MAX_MESSAGE_HISTORY);
        }

        // 🎯 DETECCIÓN DE ALERTAS MT5/FX - Procesar primero antes de otras lógicas
        const mt5Detector = require('./mt5-detector');
        if (mt5Detector.isMT5Alert(incomingText)) {
            console.log(`📊 ${sessionName} detectó mensaje FX/MT5 de ${senderNumber}`);
            
            // Obtener sesión FX disponible para enviar el mensaje
            const fxSessionNames = fxSession.getFXSessionNames();
            
            if (fxSessionNames.length === 0) {
                console.log(`⚠️ No hay sesiones FX configuradas, no se puede reenviar`);
            } else {
                // Usar la primera sesión FX disponible y conectada
                let fxSocketFound = null;
                let fxSessionNameFound = null;
                
                for (const fxName of fxSessionNames) {
                    const fxSessionObj = getSession(fxName);
                    if (fxSessionObj && fxSessionObj.socket && fxSessionObj.state === config.SESSION_STATES.READY) {
                        fxSocketFound = fxSessionObj;
                        fxSessionNameFound = fxName;
                        break;
                    }
                }
                
                if (!fxSocketFound) {
                    console.log(`⚠️ Ninguna sesión FX está conectada actualmente`);
                } else {
                    console.log(`🎯 Usando sesión FX: ${fxSessionNameFound}`);
                    
                    // Función helper para enviar usando la sesión FX
                    const sendViaSesionFX = async (targetPhone, text) => {
                        return await sendMessageWithRetry(fxSocketFound, targetPhone, text, 3);
                    };
                    
                    // Procesar y reenviar por sesión FX (con nombre de sesión para BD)
                    const mt5Processed = await mt5Detector.processMT5Alert(senderPhone, incomingText, sendViaSesionFX, fxSessionNameFound);
                    
                    if (mt5Processed) {
                        console.log(`✅ Mensaje FX procesado y reenviado por ${fxSessionNameFound}`);
                        return; // No procesar otras respuestas automáticas
                    } else {
                        console.log(`⚠️ No se pudo procesar mensaje FX`);
                    }
                }
            }
        }

        // 💬 COMANDOS FX INTERACTIVOS (fx, posiciones, balance)
        const fxCommands = require('./fx-commands');
        if (fxCommands.isFXCommand(incomingText)) {
            console.log(`💬 ${sessionName} detectó comando FX de ${senderNumber}: "${incomingText}"`);
            try {
                const sendResponse = async (jid, content) => {
                    return await socket.sendMessage(jid, content);
                };
                const handled = await fxCommands.handleFXCommand(senderPhone, incomingText, sendResponse, message.key.remoteJid);
                if (handled) {
                    console.log(`✅ Comando FX procesado para ${senderNumber}`);
                    return; // No seguir con otras lógicas
                }
            } catch (cmdError) {
                console.error(`❌ Error procesando comando FX:`, cmdError.message);
            }
        }

        // Auto-respuesta inteligente (senderPhone y senderNumber ya calculados arriba)
        const isFromActiveSession = isSessionPhone(senderPhone);
        const isFromConversation = isActiveConversationPhone(senderPhone);
        const senderSessionName = getSessionNameByPhone(senderPhone);
        const senderInManualUse = senderSessionName ? isSessionInManualUse(senderSessionName) : false;
        const thisSessionInManualUse = isSessionInManualUse(sessionName);
        
        // Verificar si el número está en la lista de respuesta IA automática
        const isAIAutoResponseNumber = config.AI_AUTO_RESPONSE_NUMBERS.includes(senderNumber);
        
        console.log(`📨 Mensaje de ${senderPhone} | EsSesión: ${isFromActiveSession} | EsConversaciónIA: ${isFromConversation} | RemitenteManual: ${senderInManualUse} | ReceptorManual: ${thisSessionInManualUse} | IAAutoResp: ${isAIAutoResponseNumber}`);
        
        // La empresa que el usuario escribe (HESEGO / RASTREAR / COINTRA) se recuerda aquí también: el menú vive en hesego-operatividad y
        // no escribe esta preferencia, así que después un simple "PREOP" caía siempre en Hesego aunque hubiera entrado por Cointra.
        try {
            const palabraEmpresa = String(incomingText || '').trim().toLowerCase();
            if (empresaPref.esEmpresa(palabraEmpresa)) await empresaPref.guardar(senderPhone, palabraEmpresa);
        } catch (e) { /* no bloquea el mensaje */ }

        // 📋 BOT DE PREOPERACIONAL (Hesego) - reutiliza la sesión dedicada GPSwox
        // Dispara SOLO si el texto es un trigger explícito (PREOP/PREOPERACIONAL) o si el
        // remitente ya tiene una conversación de preoperacional en curso. Si ninguna de las
        // dos condiciones se cumple, no se toca nada y el flujo original (incl. GPSwox) sigue igual.
        if (message.message) {
            const preopIsTrigger = preopFlow.tenantFromTrigger((incomingText || '').trim().toUpperCase()) !== null; // PREOP / PREOPERACIONAL / PREOPR / …
            const preopHasSession = preopIsTrigger ? false : await preopFlow.hasActiveSession(senderPhone);
            // Con fotos de una inspección pendientes, ni siquiera «PREOP» la interrumpe (solo CANCELAR)
            if ((preopIsTrigger || preopHasSession) && !(await inspFlow.esperaFotos(senderPhone))) {
                console.log(`📋 ${sessionName} detectó mensaje de Preoperacional de ${senderNumber}`);
                require('./aviso-cierre').recordar(senderPhone, sessionName);
                await preopFlow.handleMessage(session, sessionName, senderPhone, incomingText, message, socket);
                return;
            }
        }

        // 🔧 BOT DE INSPECCIÓN (Hesego) - mismo patrón que Preoperacional arriba,
        // módulo hermano independiente (checklist fijo de 20 ítems, reporte de daños).
        if (message.message) {
            const inspIsTrigger = config.INSP_TRIGGER_KEYWORDS.includes((incomingText || '').trim().toUpperCase());
            const inspHasSession = inspIsTrigger ? false : await inspFlow.hasActiveSession(senderPhone);
            if (inspIsTrigger || inspHasSession) {
                console.log(`🔧 ${sessionName} detectó mensaje de Inspección de ${senderNumber}`);
                require('./aviso-cierre').recordar(senderPhone, sessionName);
                await inspFlow.handleMessage(session, sessionName, senderPhone, incomingText, message, socket);
                return;
            }
        }

        if (message.message) {
            // Verificar si esta sesión es la sesión dedicada GPSwox
            const isGPSwoxDedicatedSession = isGPSwoxSession(sessionName);
            
            // VERIFICACIÓN CRÍTICA: Consultar MEMORIA Y BD para conversaciones GPSwox
            // hasActiveConversation() busca en memoria (rápido pero se pierde al reiniciar)
            // database.hasActiveGPSwoxConversation() busca en BD (persiste pero más lento)
            const isGPSwoxConversationMemory = hasActiveConversation(senderPhone);
            const isGPSwoxConversationDB = !isGPSwoxConversationMemory ? await database.hasActiveGPSwoxConversation(senderPhone) : false;
            const isGPSwoxConversation = isGPSwoxConversationMemory || isGPSwoxConversationDB;
            
            if (isGPSwoxConversationDB) {
                console.log(`💾 Conversación GPSwox encontrada en BD (no en memoria) - recuperada`);
            }
            
            // Si es sesión GPSwox (dedicada), reenviar el mensaje al proyecto
            // hesego-operatividad (extraido de este monolito) via webhook.
            // Este servidor sigue siendo dueño de la conexión WhatsApp; solo
            // delega el procesamiento del flujo conversacional.
            // Las sesiones del propio bot no conversan con el menú (prueba del 2026-12-05: huawei y gpswox-session se contestaron
            // entre sí hasta que el bloqueo por intentos lo cortó)
            if (isGPSwoxDedicatedSession && isFromActiveSession) {
                console.log(`🔁 ${sessionName}: mensaje de otra sesión del bot, no se procesa en el menú`);
                return;
            }
            if (isGPSwoxDedicatedSession) {
                if (config.GPSWOX_WEBHOOK_URL) {
                    console.log(`🔒 Sesión GPSwox dedicada - reenviando a hesego-operatividad`);
                    try {
                        await axios.post(`${config.GPSWOX_WEBHOOK_URL}/webhook/incoming`, {
                            phoneNumber: senderPhone,
                            message: incomingText,
                            sessionName
                        }, {
                            timeout: 10000,
                            headers: config.GPSWOX_WEBHOOK_SHARED_SECRET
                                ? { 'X-Internal-Secret': config.GPSWOX_WEBHOOK_SHARED_SECRET }
                                : {}
                        });
                    } catch (webhookError) {
                        console.error(`❌ Error reenviando a hesego-operatividad: ${webhookError.message}`);
                        // No dejar al usuario sin respuesta si hesego-operatividad no está
                        // disponible (contenedor caído, red, etc.) — antes el mensaje se
                        // perdía en silencio y parecía que el bot no contestaba.
                        try {
                            await sendMessageWithRetry(session, senderPhone, 'El sistema no está disponible en este momento, intenta más tarde.', 2);
                        } catch (sendError) {
                            console.error(`❌ No se pudo avisar al usuario de la falla de operatividad: ${sendError.message}`);
                        }
                    }
                    return; // No procesar otras respuestas automáticas
                }

                // Fallback: sin GPSWOX_WEBHOOK_URL configurado, procesar localmente
                // (comportamiento anterior, por si hesego-operatividad no está desplegado)
                console.log(`🔒 Sesión GPSwox dedicada - procesando flujo GPSwox localmente (puede iniciar nuevas conversaciones)`);
                const gpswoxProcessed = await processGPSwoxMessage(session, sessionName, socket, senderPhone, incomingText, true);

                if (gpswoxProcessed) {
                    console.log(`🚗 Mensaje procesado por flujo GPSwox`);
                    return; // No procesar otras respuestas automáticas
                } else {
                    console.log(`⚠️ Mensaje no procesado por GPSwox en sesión dedicada (posible límite alcanzado)`);
                    return;
                }
            }
            
            // Si hay conversación GPSwox activa pero NO es la sesión dedicada
            // Responder con mensaje de "solo notificaciones"
            if (isGPSwoxConversation && !isGPSwoxDedicatedSession && !isFromActiveSession) {
                console.log(`🚫 ${sessionName} no es sesión GPSwox - respondiendo como solo notificaciones`);
                try {
                    await socket.sendMessage(message.key.remoteJid, {
                        text: '📢 *Este es un número solo de notificaciones*\n\nNo se atienden consultas por este número. Para el servicio GPS, por favor utiliza el número oficial.'
                    });
                    console.log(`📤 Mensaje de solo notificaciones enviado a ${senderPhone}`);
                    return;
                } catch (error) {
                    console.error(`Error enviando mensaje de notificaciones: ${error.message}`);
                }
            }
            
            // Respuesta IA automática para números específicos (solo si NO hay conversación GPSwox)
            if (isAIAutoResponseNumber && !isFromConversation && !isGPSwoxConversation) {
                console.log(`🤖✨ Número ${senderNumber} está en lista de IA automática - generando respuesta...`);
                await handleAIAutoResponse(session, sessionName, message, socket, senderPhone);
            } else if (isFromActiveSession && !isFromConversation) {
                if (thisSessionInManualUse) {
                    console.log(`👤 ${sessionName} está en uso manual - NO responderá automáticamente`);
                } else {
                    await handleAutoResponse(session, sessionName, message, socket, senderSessionName, senderPhone);
                }
            } else if (isFromConversation) {
                console.log(`⏭️ Mensaje en conversación IA activa: ${senderPhone}`);
            } else if (config.AUTO_RESPONSE && !isFromActiveSession) {
                try {
                    await socket.sendMessage(message.key.remoteJid, {
                        text: config.AUTO_RESPONSE
                    });
                    console.log(`📤 Auto-respuesta enviada a ${senderPhone}`);
                } catch (error) {
                    console.error(`Error enviando auto-respuesta: ${error.message}`);
                }
            }
        }
    }
}

/**
 * Maneja respuesta IA automática para números específicos
 */
async function handleAIAutoResponse(session, sessionName, message, socket, senderPhone) {
    try {
        const messageText = message.message.conversation || 
                          message.message.extendedTextMessage?.text || 
                          message.message.imageMessage?.caption ||
                          message.message.videoMessage?.caption ||
                          '';
        
        if (!messageText) {
            console.log(`📎 Mensaje sin texto de ${senderPhone}, no se genera respuesta IA`);
            return;
        }
        
        console.log(`💭 Generando respuesta IA para mensaje: "${messageText.substring(0, 50)}..."`);
        
        const aiResponse = await generateSimpleAIResponse(messageText, session.messages.slice(-10));
        
        // Delay aleatorio entre 3-8 segundos para parecer más natural
        const delay = Math.floor(Math.random() * 5000) + 3000;
        console.log(`⏱️ Esperando ${delay/1000}s antes de responder...`);
        
        setTimeout(async () => {
            try {
                await socket.sendMessage(message.key.remoteJid, {
                    text: aiResponse
                });
                // Incrementar contador de mensajes enviados
                session.messagesSentCount = (session.messagesSentCount || 0) + 1;
                console.log(`✅🤖 ${sessionName} respondió con IA a ${senderPhone}: "${aiResponse.substring(0, 80)}..."`);
            } catch (err) {
                console.error(`Error enviando respuesta IA: ${err.message}`);
            }
        }, delay);
    } catch (error) {
        console.error(`Error en handleAIAutoResponse: ${error.message}`);
    }
}

/**
 * Maneja respuestas automáticas entre sesiones
 */
async function handleAutoResponse(session, sessionName, message, socket, senderSessionName, senderPhone) {
    const conversationKey = [senderSessionName, sessionName].sort().join('-');
    const counter = autoResponseCounters.get(conversationKey) || { count: 0, lastActivity: Date.now() };
    
    if (Date.now() - counter.lastActivity > 30 * 60 * 1000) {
        counter.count = 0;
    }
    
    const AUTO_RESPONSE_LIMIT = 5;
    
    if (counter.count >= AUTO_RESPONSE_LIMIT) {
        console.log(`⏸️ ${sessionName} alcanzó límite de ${AUTO_RESPONSE_LIMIT} respuestas automáticas con ${senderSessionName}`);
    } else {
        console.log(`🤖 Conversación IA: ${sessionName} responderá a sesión ${senderSessionName || senderPhone} (${counter.count + 1}/${AUTO_RESPONSE_LIMIT})`);
        try {
            const messageText = message.message.conversation || 
                              message.message.extendedTextMessage?.text || 
                              'Mensaje';
            
            const aiResponse = await generateSimpleAIResponse(messageText, session.messages.slice(-5));
            
            const delay = Math.floor(Math.random() * 10000) + 5000;
            setTimeout(async () => {
                try {
                    await socket.sendMessage(message.key.remoteJid, {
                        text: aiResponse
                    });
                    
                    counter.count++;
                    counter.lastActivity = Date.now();
                    autoResponseCounters.set(conversationKey, counter);
                    
                    // Incrementar contador de mensajes enviados
                    session.messagesSentCount = (session.messagesSentCount || 0) + 1;
                    
                    console.log(`✅ ${sessionName} respondió con IA a ${senderSessionName || senderPhone}: "${aiResponse}" (${counter.count}/${AUTO_RESPONSE_LIMIT})`);
                } catch (err) {
                    console.error(`Error enviando respuesta IA: ${err.message}`);
                }
            }, delay);
        } catch (error) {
            console.error(`Error generando respuesta IA: ${error.message}`);
        }
    }
}

/**
 * Obtiene el código QR en formato base64
 */
async function getQRCode(sessionName) {
    const session = sessions[sessionName];
    console.log(`[getQRCode] ${sessionName} - session exists: ${!!session}, has qr: ${!!session?.qr}, qr type: ${typeof session?.qr}`);
    
    if (!session || !session.qr) {
        console.log(`[getQRCode] ${sessionName} - Returning null (no session or no qr)`);
        return null;
    }
    
    try {
        console.log(`[getQRCode] ${sessionName} - Converting QR to dataURL...`);
        const qrDataURL = await qrcode.toDataURL(session.qr);
        console.log(`[getQRCode] ${sessionName} - QR dataURL generated successfully, length: ${qrDataURL?.length}`);
        return qrDataURL;
    } catch (error) {
        console.error(`[getQRCode] Error generando QR para ${sessionName}:`, error.message, error.stack);
        return null;
    }
}

/**
 * Cierra una sesión
 */
async function closeSession(sessionName, shouldLogout = true) {
    const session = sessions[sessionName];
    if (!session) {
        console.log(`⚠️ Sesión ${sessionName} no existe`);
        return false;
    }
    
    session.isBeingDeleted = true;
    try {
        if (session.socket) {
            if (shouldLogout) {
                console.log(`📴 Cerrando sesión ${sessionName} con logout...`);
                try {
                    await session.socket.logout();
                } catch (logoutErr) {
                    console.log(`⚠️ Error en logout de ${sessionName}: ${logoutErr.message}. Continuando con cierre...`);
                }
            } else {
                console.log(`📴 Cerrando conexión ${sessionName} (sin logout)...`);
                try {
                    session.socket.end(undefined);
                } catch (endErr) {
                    console.log(`⚠️ Error cerrando socket de ${sessionName}: ${endErr.message}`);
                }
            }
        }
        
        session.state = config.SESSION_STATES.DISCONNECTED;
        console.log(`📴 Sesión ${sessionName} cerrada exitosamente`);
        return true;
    } catch (error) {
        console.error(`Error cerrando sesión ${sessionName}:`, error.message);
        return false;
    } finally {
        // IMPORTANTE: Siempre eliminar la sesión del objeto sessions,
        // incluso si hubo errores durante el cierre
        delete sessions[sessionName];
        sessionStartingTimestamps.delete(sessionName);
        releaseProxyForSession(sessionName);
    }
}

/**
 * Reconecta una sesión existente aplicando proxy
 * Útil para aplicar proxies a sesiones que fueron creadas sin ellos
 * NO elimina las credenciales, solo reconecta
 * @param {string} sessionName - Nombre de la sesión a reconectar
 * @returns {Promise<Object>} - La sesión reconectada
 */
async function reconnectSession(sessionName) {
    console.log(`🔄 Reconectando sesión ${sessionName} con proxy...`);
    
    // Verificar que la sesión existe
    const session = sessions[sessionName];
    if (!session) {
        throw new Error(`Sesión ${sessionName} no existe en memoria`);
    }
    
    // Verificar que existen las credenciales en disco
    const authPath = path.join(config.SESSION_DATA_PATH, sessionName);
    try {
        await fs.access(authPath);
    } catch (error) {
        throw new Error(`No se encontraron credenciales para ${sessionName}`);
    }
    
    // Cerrar la sesión sin hacer logout (mantiene credenciales)
    const tempDeleted = session.isBeingDeleted;
    session.isBeingDeleted = false; // Evitar que se marque como eliminada
    
    try {
        if (session.socket) {
            console.log(`📴 Cerrando socket de ${sessionName}...`);
            try {
                session.socket.end(undefined);
            } catch (endErr) {
                console.log(`⚠️ Error cerrando socket: ${endErr.message}`);
            }
        }
        
        // Liberar el proxy anterior si existe
        releaseProxyForSession(sessionName);
        
        // Eliminar de memoria
        delete sessions[sessionName];
        sessionStartingTimestamps.delete(sessionName);
        
        // Esperar un momento para que se limpie todo
        await sleep(2000);
        
        // Recrear la sesión (esto asignará un nuevo proxy automáticamente)
        console.log(`🔄 Recreando sesión ${sessionName}...`);
        const newSession = await createSession(sessionName);
        
        console.log(`✅ Sesión ${sessionName} reconectada con éxito`);
        return newSession;
        
    } catch (error) {
        session.isBeingDeleted = tempDeleted;
        throw error;
    }
}

/**
 * Reconecta todas las sesiones activas aplicando proxies
 * Excluye sesiones GPSwox que no deben usar proxy
 * @param {boolean} excludeGpswox - Si es true, no reconecta sesiones GPSwox
 * @returns {Promise<Object>} - Resultado de las reconexiones
 */
async function reconnectAllSessions(excludeGpswox = true) {
    console.log(`🔄 Iniciando reconexión masiva de sesiones...`);
    
    const allSessions = Object.keys(sessions);
    const gpswoxSessions = config.GPSWOX_SESSION_NAMES || [];
    const fxSessions = config.FX_SESSION_NAMES || [];
    
    const toReconnect = allSessions.filter(name => {
        if (excludeGpswox && gpswoxSessions.includes(name)) {
            console.log(`⏭️ Saltando ${name} (sesión GPSwox - usa conexión directa)`);
            return false;
        }
        return true;
    });
    
    console.log(`📋 Sesiones a reconectar: ${toReconnect.length}/${allSessions.length}`);
    
    const results = {
        success: [],
        failed: [],
        skipped: allSessions.length - toReconnect.length
    };
    
    for (const sessionName of toReconnect) {
        try {
            console.log(`\n🔄 Reconectando ${sessionName}...`);
            await reconnectSession(sessionName);
            results.success.push(sessionName);
            console.log(`✅ ${sessionName} reconectada exitosamente`);
            
            // Esperar entre reconexiones para evitar sobrecargar
            await sleep(3000);
        } catch (error) {
            console.error(`❌ Error reconectando ${sessionName}:`, error.message);
            results.failed.push({ name: sessionName, error: error.message });
        }
    }
    
    console.log(`\n📊 RESUMEN DE RECONEXIÓN:`);
    console.log(`  ✅ Exitosas: ${results.success.length}`);
    console.log(`  ❌ Fallidas: ${results.failed.length}`);
    console.log(`  ⏭️ Saltadas: ${results.skipped}`);
    
    return results;
}

/**
 * Elimina los datos de autenticación de una sesión
 */
async function deleteSessionData(sessionName) {
    const authPath = path.join(config.SESSION_DATA_PATH, sessionName);
    
    try {
        // Liberar el proxy asignado a esta sesión
        releaseProxyForSession(sessionName);
        
        await fs.rm(authPath, { recursive: true, force: true });
        console.log(`🗑️ Datos de ${sessionName} eliminados`);
        return true;
    } catch (error) {
        console.error(`Error eliminando datos de ${sessionName}:`, error.message);
        return false;
    }
}

/**
 * Notifica desconexión de sesión
 */
function notifySessionDisconnect(sessionName, statusCode) {
    const now = Date.now();
    const lastAt = lastDisconnectNotify.get(sessionName) || 0;
    if (now - lastAt < DISCONNECT_NOTIFY_COOLDOWN_MS) return;
    lastDisconnectNotify.set(sessionName, now);

    // const sessionsStatus = getSessionsStatus();
    // const active = rotation.getActiveSessions();
    // const inactive = sessionsStatus.filter(s => s.state !== config.SESSION_STATES.READY);
    
    // const nowStr = new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });
    // const codeText = statusCode !== undefined && statusCode !== null ? statusCode : 'N/A';
    
    // const EMOJI = {
    //     WARNING: '\u26A0\uFE0F',
    //     CLOCK: '\u23F0',
    //     PHONE: '\uD83D\uDCF1',
    //     CODE: '\uD83D\uDCBB',
    //     CHART: '\uD83D\uDCCA',
    //     CHECK: '\u2705',
    //     ALERT: '\uD83D\uDEA8',
    //     TOOLS: '\uD83D\uDD27'
    // };
    
    // let message = `${EMOJI.CHART} *REPORTE SESIONES*\n\n` +
    //               `${EMOJI.CLOCK} ${nowStr}\n\n` +
    //               `${EMOJI.PHONE} Sesion: *${sessionName}*\n` +
    //               `${EMOJI.CODE} Status Code: ${codeText}\n\n` +
    //               `${EMOJI.CHART} Total: ${sessionsStatus.length} | ${EMOJI.CHECK} Activas: ${active.length} | ${EMOJI.WARNING} Inactivas: ${inactive.length}\n\n`;
    
    // if (active.length > 0) {
    //     message += "*Sesiones Activas:*\n";
    //     active.forEach((s, i) => {
    //         const info = sessions[s.name]?.info || {};
    //         const label = info.pushname ? ` (${info.pushname})` : '';
    //         message += `${i + 1}. ${EMOJI.CHECK} *${s.name}*${label}\n`;
    //     });
    // } else {
    //     message += "*Sesiones Activas:*\n- Sin sesiones activas\n";
    // }
    
    // if (inactive.length > 0) {
    //     message += "\n*Requieren atencion:*\n";
    //     inactive.forEach((s, i) => {
    //         const icon = s.state == config.SESSION_STATES.WAITING_FOR_QR ? EMOJI.PHONE : (s.state == config.SESSION_STATES.RECONNECTING ? EMOJI.TOOLS : EMOJI.WARNING);
    //         message += `${i + 1}. ${icon} *${s.name}* - ${s.state}\n`;
    //     });
    // }
    
    // sendNotificationToAdmin(message);
}

// ======================== FUNCIONES DE ESTADO ========================

function getAllSessions() {
    return sessions;
}

function getSession(sessionName) {
    return sessions[sessionName];
}

function getSessionsStatus() {
    const maxPerHour = config.MAX_MESSAGES_PER_SESSION_PER_HOUR || 60;
    const now = Date.now();
    const oneHourAgo = now - (60 * 60 * 1000);
    
    return Object.entries(sessions).map(([name, session]) => {
        // Calcular mensajes enviados en la última hora
        const timestamps = session.messageTimestamps || [];
        const recentMessages = timestamps.filter(ts => ts > oneHourAgo);
        const hourlyCount = recentMessages.length;
        const hourlyLimitReached = hourlyCount >= maxPerHour;
        
        // Calcular tiempo hasta que se libere un slot (cuando expire el mensaje más antiguo)
        let resetTimeMs = 0;
        if (hourlyLimitReached && recentMessages.length > 0) {
            // Ordenar timestamps de menor a mayor
            const sortedTimestamps = [...recentMessages].sort((a, b) => a - b);
            // El mensaje más antiguo expirará en: (timestamp + 1 hora) - ahora
            const oldestTimestamp = sortedTimestamps[0];
            resetTimeMs = Math.max(0, (oldestTimestamp + 60 * 60 * 1000) - now);
        }
        
        return {
            name,
            state: session.state,
            phoneNumber: session.phoneNumber,
            adapterType: session.adapterType || 'baileys-standard',
            qrReady: !!session.qr,
            messagesCount: session.messagesSentCount || 0,
            lastActivity: session.lastActivity,
            uptime: Date.now() - session.startTime.getTime(),
            retryCount: session.retryCount,
            socket: !!session.socket, // Indica si el socket está activo
            // Información de límite horario
            hourlyCount,
            hourlyLimit: maxPerHour,
            hourlyLimitReached,
            resetTimeMs // Tiempo en ms hasta que se libere un slot
        };
    });
}

// ======================== USO MANUAL ========================

function markSessionAsManualUse(sessionName) {
    if (manualUseSessions.has(sessionName)) {
        clearTimeout(manualUseSessions.get(sessionName).timeout);
    }
    
    const timeout = setTimeout(() => {
        manualUseSessions.delete(sessionName);
        console.log(`⏰ Sesión ${sessionName} ya no está en uso manual (timeout)`);
    }, MANUAL_USE_TIMEOUT);
    
    manualUseSessions.set(sessionName, {
        lastActivity: Date.now(),
        timeout
    });
    
    console.log(`👤 Sesión ${sessionName} marcada como en uso manual`);
}

function isSessionInManualUse(sessionName) {
    return manualUseSessions.has(sessionName);
}

function getSessionNameByPhone(phone) {
    if (!phone) return null;
    
    const cleaned = phone.split('@')[0].split(':')[0].replace(/\D/g, '');
    
    for (const [sessionName, session] of Object.entries(sessions)) {
        if (session.state === config.SESSION_STATES.READY) {
            if (session.phoneNumber) {
                const sessionCleaned = session.phoneNumber.split('@')[0].split(':')[0].replace(/\D/g, '');
                if (cleaned === sessionCleaned) {
                    return sessionName;
                }
            }
            
            if (session.lid) {
                const lidCleaned = session.lid.split('@')[0].split(':')[0].replace(/\D/g, '');
                if (cleaned === lidCleaned) {
                    return sessionName;
                }
            }
        }
    }
    
    return null;
}

// ======================== CONVERSACIÓN IA ========================

async function generateSimpleAIResponse(incomingMessage, recentMessages = []) {
    const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
    
    if (OPENAI_API_KEY) {
        try {
            const conversationHistory = recentMessages
                .filter(msg => msg.text)
                .slice(-3)
                .map(msg => ({
                    role: msg.direction === 'sent' ? 'assistant' : 'user',
                    content: msg.text
                }));
            
            conversationHistory.push({
                role: 'user',
                content: incomingMessage
            });
            
            const response = await fetch('https://api.openai.com/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${OPENAI_API_KEY}`
                },
                body: JSON.stringify({
                    model: 'gpt-3.5-turbo',
                    messages: [
                        {
                            role: 'system',
                            content: 'Eres un usuario colombiano de WhatsApp conversando naturalmente con un amigo. Responde de manera casual, breve (máximo 30 palabras) y natural. Usa expresiones colombianas ocasionalmente como "parcero", "bacano", "chévere", "listo". No uses emojis en exceso.'
                        },
                        ...conversationHistory
                    ],
                    max_tokens: 80,
                    temperature: 0.9
                })
            });
            
            const data = await response.json();
            
            if (data.error) {
                console.error('❌ Error OpenAI:', data.error.message);
                throw new Error(data.error.message);
            }
            
            return data.choices[0].message.content.trim();
        } catch (error) {
            console.error('❌ Error generando respuesta IA con OpenAI:', error.message);
        }
    }
    
    // Respuestas predefinidas
    const lowerMessage = incomingMessage.toLowerCase();
    
    if (lowerMessage.includes('hola') || lowerMessage.includes('ola') || lowerMessage.includes('hey')) {
        const greetings = ['Hola! Cómo estás?', 'Hey! Qué más?', 'Hola parcero, todo bien?', 'Qué hubo!', 'Hola! Todo chévere?'];
        return greetings[Math.floor(Math.random() * greetings.length)];
    }
    
    if (lowerMessage.includes('cómo estás') || lowerMessage.includes('como estas') || lowerMessage.includes('qué tal')) {
        const responses = ['Todo bien y vos?', 'Bacano, todo tranquilo', 'Bien bien, ahí vamos', 'Muy bien, gracias!', 'Excelente! Y vos cómo vas?'];
        return responses[Math.floor(Math.random() * responses.length)];
    }
    
    if (lowerMessage.includes('gracias') || lowerMessage.includes('grax')) {
        const thanks = ['De nada!', 'Con gusto!', 'Para eso estamos!', 'Listo parcero!', 'No problem!'];
        return thanks[Math.floor(Math.random() * thanks.length)];
    }
    
    if (lowerMessage.includes('?')) {
        const questions = ['Déjame pensar...', 'Mmm buena pregunta', 'No estoy seguro', 'Me parece que sí', 'Puede ser'];
        return questions[Math.floor(Math.random() * questions.length)];
    }
    
    const genericResponses = [
        'Sí, tienes razón', 'Qué interesante', 'Claro!', 'Verdad?', 'Eso mismo pensaba',
        'Me parece bien', 'Listo!', 'Bacano!', 'Entiendo', 'Aja', 'Ya veo',
        'Totalmente', 'Por supuesto', 'Sin duda', 'Exacto'
    ];
    
    return genericResponses[Math.floor(Math.random() * genericResponses.length)];
}

function setActiveConversationPhones(phones) {
    activeConversationPhones = new Set(phones.map(p => p.replace(/\D/g, '')));
    console.log(`🤖 Conversación IA activa con ${activeConversationPhones.size} números`);
}

function clearActiveConversationPhones() {
    activeConversationPhones.clear();
    console.log('🤖 Conversación IA finalizada');
}

function isActiveConversationPhone(phone) {
    if (!phone) return false;
    const cleaned = phone.replace(/\D/g, '').replace(/@.*/, '');
    return activeConversationPhones.has(cleaned);
}

function isSessionPhone(phone) {
    if (!phone) return false;
    
    const cleaned = phone.split('@')[0].split(':')[0].replace(/\D/g, '');
    
    if (!cleaned) return false;
    
    for (const session of Object.values(sessions)) {
        if (session.state === config.SESSION_STATES.READY) {
            if (session.phoneNumber) {
                const sessionCleaned = session.phoneNumber.split('@')[0].split(':')[0].replace(/\D/g, '');
                if (cleaned === sessionCleaned) {
                    return true;
                }
            }
            
            if (session.lid) {
                const lidCleaned = session.lid.split('@')[0].split(':')[0].replace(/\D/g, '');
                if (cleaned === lidCleaned) {
                    return true;
                }
            }
        }
    }
    return false;
}

module.exports = {
    // Sesiones
    sessions,
    createSession,
    loadSessionsFromDisk,
    closeSession,
    deleteSessionData,
    getSession,
    getAllSessions,
    getSessionsStatus,
    getQRCode,
    reconnectSession,
    reconnectAllSessions,
    // Estado manual
    markSessionAsManualUse,
    isSessionInManualUse,
    getSessionNameByPhone,
    // Limpiador
    runStaleSessionCleaner,
    // Conversación IA
    generateSimpleAIResponse,
    setActiveConversationPhones,
    clearActiveConversationPhones,
    isActiveConversationPhone,
    isSessionPhone
};
