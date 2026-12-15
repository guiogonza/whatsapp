// Configuración centralizada de la aplicación
const path = require('path');
require('dotenv').config();

module.exports = {
    // Servidor
    PORT: process.env.PORT || 3010,
    
    // Rutas
    SESSION_DATA_PATH: path.join(__dirname, 'whatsapp-sessions'),
    PUBLIC_PATH: path.join(__dirname, 'public'),
    
    // Consola
    CONSOLE_CLEAR_ENABLED: process.env.CONSOLE_CLEAR_ENABLED === 'true',
    CONSOLE_CLEAR_INTERVAL: parseInt(process.env.CONSOLE_CLEAR_INTERVAL_MINUTES) || 5,
    
    // Adaptadores multi-librería para sesiones WhatsApp
    // Opciones: 'baileys-standard', 'baileys-stealth', 'whatsapp-web-js'
    // Se rotan automáticamente al crear nuevas sesiones para diversificar fingerprints
    ENABLED_ADAPTERS: (process.env.ENABLED_ADAPTERS || 'baileys-standard,baileys-stealth').split(',').map(a => a.trim()).filter(a => a),
    
    // Rotación de sesiones para envío de mensajes
    // DESHABILITADO: Usar balanceo round-robin automático en cada mensaje
    SESSION_ROTATION_INTERVAL: 0, // 0 = deshabilitado (siempre round-robin)
    
    // Balanceo round-robin por mensaje (rota sesión cada mensaje)
    // TRUE = Cada mensaje usa una sesión diferente automáticamente
    LOAD_BALANCING_ENABLED: process.env.LOAD_BALANCING_ENABLED !== 'false', // true por defecto
    
    // Monitoreo
    SESSION_MONITOR_INTERVAL: 45, // minutos (aumentado para menos checks)
    INACTIVE_CHECK_INTERVAL: 90, // minutos (aumentado para menos checks)
    
    // Tiempo de sesión (en minutos)
    // Opciones: 5, 10, 20, 30 minutos
    SESSION_TIMEOUT_MINUTES: parseInt(process.env.SESSION_TIMEOUT_MINUTES) || 10,
    
    // Base de datos PostgreSQL
    DATABASE_URL: process.env.DATABASE_URL || 'postgresql://whatsapp:whatsapp_secure_2026@postgres:5432/whatsapp_analytics',
    POSTGRES_HOST: process.env.POSTGRES_HOST || 'postgres',
    POSTGRES_PORT: parseInt(process.env.POSTGRES_PORT) || 5432,
    POSTGRES_DB: process.env.POSTGRES_DB || 'whatsapp_analytics',
    POSTGRES_USER: process.env.POSTGRES_USER || 'whatsapp',
    POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || 'whatsapp_secure_2026',
    
    // Notificaciones
    NOTIFICATION_NUMBER: process.env.NOTIFICATION_NUMBER || '573183499539',
    NOTIFICATION_INTERVAL_MINUTES: parseInt(process.env.NOTIFICATION_INTERVAL_MINUTES, 10) || 60,
    
    // SMS API Hablame.co
    SMS_API_URL: 'https://www.hablame.co/api/sms/v5/send',
    SMS_API_KEY: process.env.HABLAME_API_KEY || '',
    
    // Puppeteer
    PUPPETEER_PATH: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
    PUPPETEER_TIMEOUT: 60000,
    
    // Límites
    MAX_MESSAGE_HISTORY: 100,
    MAX_BULK_CONTACTS: 50,
    MAX_FILE_SIZE: 16 * 1024 * 1024, // 16MB
    
    // Consolidación de mensajes
    // Intervalo en minutos para procesar y enviar mensajes consolidados
    CONSOLIDATION_INTERVAL_MINUTES: parseInt(process.env.CONSOLIDATION_INTERVAL_MINUTES) || 3,
    
    // Anti-ban: Límites de mensajes por sesión por hora
    // Para 3600 msgs/día con 10 sesiones = 60 msgs/hora/sesión
    // Para 3600 msgs/día con 15 sesiones = 40 msgs/hora/sesión (más seguro)
    MAX_MESSAGES_PER_SESSION_PER_HOUR: parseInt(process.env.MAX_MESSAGES_PER_SESSION_PER_HOUR) || 120,
    
    // Anti-ban: Delay mínimo y máximo entre mensajes (en segundos)
    // Con 120 msgs/hora = 2 por minuto = delay 30s entre mensajes consolidados
    MIN_DELAY_SECONDS: parseInt(process.env.MIN_DELAY_SECONDS) || 30,
    MAX_DELAY_SECONDS: parseInt(process.env.MAX_DELAY_SECONDS) || 30,
    
    // Anti-ban: Horas de "descanso" donde no se envían mensajes (formato 24h)
    // 16 horas activas: 7am a 11pm
    QUIET_HOURS_START: parseInt(process.env.QUIET_HOURS_START) || 23,
    QUIET_HOURS_END: parseInt(process.env.QUIET_HOURS_END) || 7,
    
    // ============================================
    // WhatsApp Cloud API (Business) - HÍBRIDO
    // ============================================
    // Token de acceso permanente de Meta Business
    WHATSAPP_CLOUD_TOKEN: process.env.WHATSAPP_CLOUD_TOKEN || '',
    // ID del número de teléfono de Business
    WHATSAPP_CLOUD_PHONE_ID: process.env.WHATSAPP_CLOUD_PHONE_ID || '',
    // Versión de la API de Graph
    WHATSAPP_CLOUD_API_VERSION: process.env.WHATSAPP_CLOUD_API_VERSION || 'v21.0',
    // Límite de mensajes por hora via Cloud API
    WHATSAPP_CLOUD_MAX_PER_HOUR: parseInt(process.env.WHATSAPP_CLOUD_MAX_PER_HOUR) || 500,
    // Porcentaje de mensajes que van por Cloud API (0-100)
    // 50 = 50% Cloud API, 50% Baileys (sesiones personales)
    WHATSAPP_CLOUD_PERCENTAGE: parseInt(process.env.WHATSAPP_CLOUD_PERCENTAGE) || 50,
    // Habilitar modo híbrido (Cloud API + Baileys)
    HYBRID_MODE_ENABLED: process.env.HYBRID_MODE_ENABLED !== 'false',

    // ============================================
    // Meta Template Analytics (Dashboard)
    // ============================================
    META_GRAPH_VERSION: process.env.META_GRAPH_VERSION || process.env.WHATSAPP_CLOUD_API_VERSION || 'v21.0',
    META_WABA_ID: process.env.META_WABA_ID || '',
    META_TEMPLATE_ID: process.env.META_TEMPLATE_ID || '',
    // Default a la plantilla real que usa el bot de alertas GPS -- sin esto,
    // la seccion "Meta" del dashboard no podia resolver ninguna plantilla y
    // fallaba con "(#100) The parameter template_ids is required".
    META_TEMPLATE_NAME: process.env.META_TEMPLATE_NAME || 'alerta_vehiculo',
    META_TEMPLATE_LANGUAGE: process.env.META_TEMPLATE_LANGUAGE || 'es_CO',
    
    // ============================================
    // Webhook para recibir mensajes
    // ============================================
    // Token de verificación para el webhook (debe coincidir con el configurado en Meta)
    WEBHOOK_VERIFY_TOKEN: process.env.WEBHOOK_VERIFY_TOKEN || 'rastrear_webhook_2026',

    // ============================================
    // Bot de encuesta de Riesgo Psicosocial
    // ============================================
    // URL base de la API del backend de Riesgo Psicosocial (sin slash final), ej: https://encuestas.miempresa.com/api
    ENCUESTA_PSICOSOCIAL_API_URL: process.env.ENCUESTA_PSICOSOCIAL_API_URL || '',
    // Nombre del template de Meta (aprobado) que abre la conversación invitando a responder la encuesta
    ENCUESTA_PSICOSOCIAL_TEMPLATE_NAME: process.env.ENCUESTA_PSICOSOCIAL_TEMPLATE_NAME || 'hello_world',
    ENCUESTA_PSICOSOCIAL_TEMPLATE_LANGUAGE: process.env.ENCUESTA_PSICOSOCIAL_TEMPLATE_LANGUAGE || 'en_US',

    // ============================================
    // Bot de Preoperacional (Hesego)
    // ============================================
    // URL base del backend de Preoperacional (ya desplegado, no lo modificamos, solo lo consumimos)
    PREOP_API_URL: process.env.PREOP_API_URL || 'https://preoperacional.logisticahesego.com',
    // Palabras clave que inician una conversación de preoperacional (separadas por coma en .env)
    PREOP_TRIGGER_KEYWORDS: (process.env.PREOP_TRIGGER_KEYWORDS || 'PREOPERACIONAL,PREOP,PREOP HESEGO,PREOPERACIONAL HESEGO').split(',').map(s => s.trim().toUpperCase()),
    // Secreto compartido para /internal/* del backend de Preoperacional (generar el link
    // único de fotos con cámara obligatoria — mismo secreto que PREOP_INTERNAL_SECRET allá)
    PREOP_INTERNAL_SECRET: process.env.PREOP_INTERNAL_SECRET || '',

    // Segunda instancia independiente del Preoperacional: Rastrear (rastrear.com.co/preoperacional).
    // Mismo bot y número; la palabra clave decide a qué backend se habla (ver preop-flow.js).
    // Palabra "turno": el bot responde con el enlace de la app de turnos de descargue.
    TURNOS_TRIGGER_KEYWORDS: (process.env.TURNOS_TRIGGER_KEYWORDS || 'TURNO,TURNOS').split(',').map(s => s.trim().toUpperCase()),
    // /apps (no /app): pantalla que lleva a instalar la PWA y, si ya esta instalada, entra directo a /app
    TURNOS_URL: process.env.TURNOS_URL || 'https://turnos.apptu.net/enturnar?wa=1',
    // Flujo "PUERTO": lista de transportadoras de Turnos + enlace único para fotografiar el
    // manifiesto y los 4 precintos (lib/session/puerto-flow.js). La API de Turnos se llama por la
    // red interna de Docker (turnos-backend-1 comparte whatsapp-api_whatsapp-network con este bot).
    PUERTO_TRIGGER_KEYWORDS: (process.env.PUERTO_TRIGGER_KEYWORDS || 'PUERTO').split(',').map(s => s.trim().toUpperCase()),
    TURNOS_API_URL: process.env.TURNOS_API_URL || 'http://turnos-backend-1:8080',
    PUERTO_BOT_SECRET: process.env.PUERTO_BOT_SECRET || '',
    // Odómetro del GPS (Torre): el bot del preoperacional lo muestra al conductor para que lo confirme.
    TORRE_API_URL: process.env.TORRE_API_URL || 'https://torre.apptu.net',
    TORRE_API_TOKEN: process.env.TORRE_API_TOKEN || '',
    PREOP_RASTREAR_API_URL: process.env.PREOP_RASTREAR_API_URL || 'https://rastrear.com.co/preoperacional',
    PREOP_RASTREAR_INTERNAL_SECRET: process.env.PREOP_RASTREAR_INTERNAL_SECRET || '',
    // "RASTREAR" solo (el nombre de la empresa) ya NO esta aqui -- ahora abre el
    // menu propio de Rastrear (hesego-operatividad/lib/gpswox-session.js), que
    // incluye Preoperacional como una de sus opciones, no un acceso directo.
    PREOP_RASTREAR_TRIGGER_KEYWORDS: (process.env.PREOP_RASTREAR_TRIGGER_KEYWORDS || 'PREOPR,PREOP RASTREAR,PREOPERACIONAL RASTREAR').split(',').map(s => s.trim().toUpperCase()),

    // ============================================
    // Bot de Inspección (Hesego) — módulo hermano de Preoperacional
    // ============================================
    INSP_API_URL: process.env.INSP_API_URL || 'https://inspecciones.logisticahesego.com',
    // Llamadas servidor a servidor al backend de inspecciones por la red interna de Docker
    // (ej. http://insp-backend:3100). INSP_API_URL se queda PUBLICA: arma el enlace /ver/<id> que
    // recibe el usuario. Vacio = las llamadas siguen yendo por INSP_API_URL como antes.
    INSP_API_INTERNAL_URL: process.env.INSP_API_INTERNAL_URL || '',
    // Minutos sin que la persona conteste para que su conversacion con un bot se reinicie por completo
    // (preoperacional, inspeccion, puerto). Pasado ese tiempo el siguiente mensaje se trata como nuevo.
    BOT_INACTIVIDAD_MIN: parseInt(process.env.BOT_INACTIVIDAD_MIN || '5', 10),
    // La Encuesta de Riesgo Psicosocial es mas larga y la contesta el empleado en sus ratos libres: 30 min, no 5
    BOT_ENCUESTA_INACTIVIDAD_MIN: parseInt(process.env.BOT_ENCUESTA_INACTIVIDAD_MIN || '30', 10),
    INSP_TRIGGER_KEYWORDS: (process.env.INSP_TRIGGER_KEYWORDS || 'INSPECCION,INSPECCIONAR,INSPECCIÓN').split(',').map(s => s.trim().toUpperCase()),
    // Secreto compartido para /internal/* del backend de Inspección (generar el
    // link único de fotos con cámara obligatoria — mismo secreto que INSP_INTERNAL_SECRET allá)
    INSP_INTERNAL_SECRET: process.env.INSP_INTERNAL_SECRET || '',

    // Icono que aparece al inicio de cada mensaje consolidado
    MESSAGE_CONSOLIDATION_ICON: '\uD83D\uDCCD',  // 📍 usando Unicode escape
    
    // Auto respuesta
    AUTO_RESPONSE: process.env.AUTO_RESPONSE || '',
    
    // Números que reciben respuesta automática con IA
    // Separados por coma en .env: AI_AUTO_RESPONSE_NUMBERS=573183499539,573001234567
    AI_AUTO_RESPONSE_NUMBERS: (process.env.AI_AUTO_RESPONSE_NUMBERS || '573183499539').split(',').map(n => n.trim()).filter(n => n),
    
    // ============================================
    // GPSwox Platform Servers
    // ============================================
    // DEV: https://gps.rastrear.com.co/ (el 213 es solo respaldo)
    // PRD: https://gps.rastrear.com.co/ (el servidor anterior, 142.132.149.111, ya no se usa)
    GPSWOX_API_BASE_DEV: process.env.GPSWOX_API_BASE_DEV || 'https://gps.rastrear.com.co/api',
    GPSWOX_API_BASE_PRD: process.env.GPSWOX_API_BASE_PRD || 'https://gps.rastrear.com.co/api',
    GPSWOX_API_HASH_PRD: process.env.GPSWOX_API_HASH_PRD || '',
    GPSWOX_API_HASH_DEV: process.env.GPSWOX_API_HASH_DEV || '$2y$10$7bj.tJXGHGydLk4PRxux5ODsXLoMLvcfUnnM6nAF8aq4fXozkpnhq',

    // Sesión especial GPSwox (múltiples sesiones separadas por coma)
    GPSWOX_SESSION_NAME: process.env.GPSWOX_SESSION_NAME || 'gpswox-session',
    GPSWOX_SESSION_NAMES: (process.env.GPSWOX_SESSION_NAMES || process.env.GPSWOX_SESSION_NAME || 'gpswox-session').split(',').map(s => s.trim()),
    GPSWOX_DEDICATED_MODE: process.env.GPSWOX_DEDICATED_MODE === 'true', // true = solo procesará GPSwox

    // Proyecto hesego-operatividad (extraido de este monolito): recibe los
    // mensajes entrantes de la sesion GPSwox via webhook y este servidor
    // sigue siendo quien envia/recibe realmente por WhatsApp
    GPSWOX_WEBHOOK_URL: process.env.GPSWOX_WEBHOOK_URL || '',
    GPSWOX_WEBHOOK_SHARED_SECRET: process.env.GPSWOX_WEBHOOK_SHARED_SECRET || '',

    // ============================================
    // FX / MetaTrader5 - Notificaciones de Trading
    // ============================================
    // URL base de la API de MT5 (si existe)
    MT5_API_BASE_URL: process.env.MT5_API_BASE_URL || '',
    MT5_API_KEY: process.env.MT5_API_KEY || '',
    // Secret para validar webhooks desde MT5
    MT5_WEBHOOK_SECRET: process.env.MT5_WEBHOOK_SECRET || 'mt5_secret_2026',
    // Sesiones dedicadas FX (múltiples sesiones separadas por coma)
    FX_SESSION_NAMES: (process.env.FX_SESSION_NAMES || 'fx-session-1,fx-session-2').split(',').map(s => s.trim()).filter(s => s),
    // Asistente de trading con IA (DeepSeek + tool-calling) del dashboard en
    // C:\Documentos\Fx\app.py (POST /webhook/incoming, mismo patron que el
    // webhook de hesego-operatividad) -- responde "fx <cualquier pregunta>"
    // con datos reales (posiciones, operaciones cerradas, precios en vivo).
    // Mismo docker network que wpp-bot, se le habla por nombre de contenedor.
    FX_ASSISTANT_URL: process.env.FX_ASSISTANT_URL || 'http://mt5-dashboard-fxpro:8080',
    FX_ASSISTANT_SHARED_SECRET: process.env.FX_ASSISTANT_SHARED_SECRET || '',
    // Modo dedicado: true = sesiones FX SOLO envían notificaciones FX
    FX_DEDICATED_MODE: process.env.FX_DEDICATED_MODE !== 'false', // true por defecto
    
    // Estados de sesión
    SESSION_STATES: {
        STARTING: 'STARTING',
        LOADING: 'LOADING',
        WAITING_FOR_QR: 'WAITING_FOR_QR',
        READY: 'READY',
        DISCONNECTED: 'DISCONNECTED',
        ERROR: 'ERROR',
        RECONNECTING: 'RECONNECTING'
    },
    
    // Tipos MIME permitidos
    ALLOWED_MIMES: [
        'image/jpeg', 'image/png', 'image/gif', 'image/webp',
        'video/mp4', 'video/3gpp',
        'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4',
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'text/plain'
    ]
};
