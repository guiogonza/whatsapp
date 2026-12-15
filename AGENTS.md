# AGENTS.md

Guía para agentes de IA (Claude Code, Codex, Cursor, etc.) trabajando en este
repo. Para el detalle completo de los 8 bots y la discusión de arquitectura
(monolito vs. separar módulos, n8n), ver `ARQUITECTURA_BOTS_Y_ESCALABILIDAD.md`.
Este archivo cubre lo operativo: qué es cada cosa, dónde vive, cómo desplegar.

## Qué es este proyecto

`whatsapp-docker` (`server-baileys.js`, contenedor `wpp-bot` en producción)
es el servidor Express que mantiene la(s) sesión(es) de WhatsApp (Baileys) y
sirve los bots. **Desde el 2026-11-26 toda la lógica conversacional vive aquí**,
incluido el flujo de GPSwox/plataformagps (asignar y quitar usuario, consultar
placa, menús de HESEGO/RASTREAR/COINTRA). El proyecto hermano
`hesego-operatividad`, de donde se había extraído en agosto 2026, está **apagado**
(contenedor detenido; ver su `AGENTS.md` y la reversa). Las tareas de Operatividad,
la sincronización con Odoo y su panel se apagaron a propósito.

| # | Bot | Dónde vive el código en producción |
|---|-----|----|
| 1 | GPSwox/plataformagps (asignar y quitar usuario, consultar ubicación, menús) | aquí: `lib/session/gpswox-session.js` (+ `gpswox-api.js`, `gpswox-puente-local.js`) |
| 2 | Operatividad (vehículos no operativos, vencimientos) | **apagado** (nov. 2026); el módulo viejo `gpswox-operational.js` de aquí no arranca (`OPERATIVIDAD_SCHEDULER=1` lo encendería) |
| 3 | Inspección Hesego (checklist 20 ítems) | aquí: `lib/session/inspeccion-flow.js` |
| 4 | Preoperacional Hesego | aquí: `lib/session/preop-flow.js` |
| 5 | FX/MT5 (alertas de trading) | aquí: `lib/session/fx-commands.js` |
| 6 | Encuesta de Riesgo Psicosocial | aquí: endpoint `/api/encuesta-bot/enviar` |
| 7 | Notificaciones GPS genéricas | aquí: `/webhook`, `/webhook/whatsapp` |
| 8 | Auto-respuesta IA (OpenAI) | aquí: `lib/session/core.js` |

**Dónde editar el flujo de GPSwox:** `lib/session/gpswox-session.js` de **este** repo (ya es el real). Es una copia adaptada del que tenía
`hesego-operatividad`; el reenvío por webhook (`GPSWOX_WEBHOOK_URL` en el `.env`) está **vacío**, y `core.js` procesa los mensajes de la sesión
GPSwox aquí mismo. Si alguien vuelve a poner esa variable, el bot reenviaría a un servicio que está apagado. Confirma con:
```bash
ssh -i "$SSHK" root@164.68.118.86 "grep GPSWOX_WEBHOOK_URL /root/whatsapp-api/.env"
```

**Origen del flujo (nov. 2026):** `lib/session/gpswox-session.js` es el archivo de producción de `hesego-operatividad` adaptado a este repo: mismas
rutas de `require`, tres acciones que antes daban la vuelta por HTTP (Inspección, Preoperacional de Rastrear, jornada de Cointra) ahora en
`lib/session/gpswox-puente-local.js` (llaman directo a `inspeccion-flow.js`/`preop-flow.js` con la sesión real) y dos funciones que usa el resto
del bot (`isGPSwoxDedicatedMode`, `getGPSwoxSessionNames`). Se verificó con una prueba diferencial: las mismas 13 conversaciones (177 mensajes)
contra los dos archivos, con un GPSwox simulado, dieron respuestas idénticas. Para repetirla: `node scripts/pruebas/gpswox-diferencial.js <ruta del
gpswox-session.js> <salida.json>` y `node scripts/pruebas/gpswox-puente-local.test.js <raíz del repo con />`. El módulo de operatividad de aquí es el
anterior y no se usa. **Reversa:** ver el `AGENTS.md` de `hesego-operatividad`.

## Palabras clave que activan cada bot (estado real, oct. 2026)

Todos estos triggers se evalúan en `lib/session/core.js` de **este** repo
(el flujo de GPSwox se procesa aquí mismo desde nov. 2026), excepto donde se indica
lo contrario. Case-insensitive, se compara el mensaje completo en
mayúsculas contra estas listas (configurables por variable de entorno, los
valores de abajo son los default en `config.js` si la variable no está
puesta):

| Palabra(s) | Abre | Dónde se maneja |
|---|---|---|
| `HESEGO` | Menú de administración de Hesego (asignar placa, consultar ubicación, Operatividad, lanzar Inspección/Preop desde el menú) — siempre abre/reinicia, es la palabra de entrada "desde afuera" | `lib/session/gpswox-session.js` (aquí; antes en hesego-operatividad) |
| `RASTREAR` | Menú propio de Rastrear: *1* Preoperacional, *2* Consultar placa y última ubicación (misma lógica que la opción 2 de Hesego, GPSwox es genérico), *3* Consultar documentos y *4* Registrar gastos (estas dos últimas responden "próximamente, en desarrollo") — igual que HESEGO, siempre abre/reinicia desde afuera | `lib/session/gpswox-session.js` (aquí; antes en hesego-operatividad) |
| `MENU`, `MENÚ` | Vuelve al tope del menú en el que ya estés (Hesego o Rastrear) — **solo si hay una conversación activa**; sin conversación (recién entraste o escribiste `SALIR`) no hace nada, se trata como palabra sin reconocer | `lib/session/gpswox-session.js` (aquí; antes en hesego-operatividad) |
| `SALIR` | Termina cualquier conversación/flujo activo (Hesego, Rastrear, Preop, Inspección) y responde un mensaje neutral sin abrir ningún menú ni mencionar las palabras clave (evita invitar a probarlas todas) | `lib/session/gpswox-session.js` (aquí; antes en hesego-operatividad); `preop-flow.js`/`inspeccion-flow.js` aquí reenvían "salir" ahí si hay sesión local activa |
| `PREOPR`, `PREOP RASTREAR`, `PREOPERACIONAL RASTREAR` | Acceso directo al Preoperacional de Rastrear, sin pasar por el menú (lo que la opción *1* del menú de Rastrear usa internamente vía el endpoint `/api/gpswox/session/start-preop`) | aquí: `lib/session/preop-flow.js` |
| `PREOP`, `PREOPERACIONAL` | Preoperacional de la empresa que el teléfono eligió antes (o Hesego por defecto si nunca eligió) | aquí: `lib/session/preop-flow.js` (`tenantFromTrigger` → `'auto'` → `empresa-pref.js`) |
| `PREOP HESEGO`, `PREOPERACIONAL HESEGO` | Preoperacional de Hesego explícito | aquí: `lib/session/preop-flow.js` |
| `INSPECCION`, `INSPECCIONAR`, `INSPECCIÓN` | Checklist de Inspección (20 ítems) | aquí: `lib/session/inspeccion-flow.js` |
| `fx`, `/fx`, `!fx`, `posiciones`, `balance`, `estado`, `trading`, `mt5` (+ lo que sigue, libre) | Asistente de trading (DeepSeek) | aquí: `lib/session/fx-commands.js` → reenvía a `mt5-dashboard-fxpro` |
| `PUERTO` | Flujo de registro en puerto (**Cloud API**, mismo número y mismo webhook que `TURNO`, NO Baileys): lista las transportadoras de Turnos numeradas → el usuario elige una → (**solo si la transportadora es COINTRA**; las demás registran el cliente **BUCANERO** por defecto, sin preguntar, y pasan directo a la placa) lista los **clientes** de Turnos numerados (`GET /api/puerto/clientes`) y elige uno → escribe la placa → recibe un enlace único (`/puerto?t=…` de turnos_co, vence a los 30 min) para fotografiar el manifiesto y los 4 precintos juntos en UNA foto, con OCR. `SALIR`/`CANCELAR` termina; el estado vive en memoria (5 min sin responder) | aquí: `lib/session/puerto-flow.js`, enganchado en `lib/session/webhook.js`; datos y fotos en `turnos_co` (`routes_puerto.py`) |
| `CANCELAR` | Aborta el flujo de Preoperacional/Inspección en curso (se queda donde estaba, a diferencia de SALIR que termina todo) | dentro de cada flujo |
| Cualquier otra palabra, sin conversación activa, en la sesión dedicada GPSwox | Aviso de "bot de notificaciones, escribe el nombre de la empresa o la palabra de acceso" (nunca nombra las palabras) — a las **5** palabras que no corresponden (sueltas u opciones inválidas de un menú) bloqueo de 10 min y, si vuelve a pasar con otras 5, de 30 min (bloqueo real, ni las palabras de acceso funcionan mientras dura; avisa cuánto falta); tope de 100 mensajes por día por número — ver `AGENTS.md` de `hesego-operatividad` | `lib/session/gpswox-session.js` (aquí; antes en hesego-operatividad) |

**`TURNO`/`TURNOS` NO está en esta tabla a propósito** — es el único trigger
que NO llega por la sesión dedicada de Baileys (GPSwox). Los conductores le
escriben al número de la **WhatsApp Cloud API** (el mismo que `turnos_co`
usa para mandar la plantilla aprobada `turno_descargue`), que entra por
`POST /webhook`/`/webhook/whatsapp` → `lib/session/webhook.js` →
`processIncomingMessage()` — nada que ver con `core.js`/Baileys. Ahí
responde con un botón real (`cta_url` vía Cloud API,
`cloudApi.sendInteractiveMessage`) en vez de texto plano con el link;
funciona sin plantilla aprobada porque el usuario ya escribió primero
(ventana de servicio de 24h). **Trampa ya cometida (oct. 2026):** se puso
primero en `core.js` junto a HESEGO/RASTREAR porque parecía "un trigger
más" — nunca se disparaba en producción porque esos mensajes jamás pasan
por Baileys. Si se toca TURNOS, el archivo real es `webhook.js`.

**Puente interno para Inspección y Preoperacional (nov. 2026):** cuando el menú de Hesego, Rastrear o Cointra necesita arrancar Inspección o
Preoperacional, `lib/session/gpswox-puente-local.js` los inicia directo con la sesión real (`startInspection`, `startPreopRastrear`,
`startJornadaCointra`). Antes lo hacía `hesego-operatividad/lib/whatsappSender.js` llamando por HTTP a `POST /api/gpswox/session/start-inspection` y
`/start-preop` de `server-baileys.js` con `GPSWOX_WEBHOOK_SHARED_SECRET`; esos endpoints se conservan (sin uso) por si se revierte.

**Bots que NO se activan por palabra clave** (corren por canal propio, no
por texto en WhatsApp): Notificaciones GPS genéricas (bot #7, llegan por
`/webhook`/`/webhook/whatsapp` desde GPSwox, no las escribe un humano),
Encuesta de Riesgo Psicosocial (bot #6, se dispara desde
`/api/encuesta-bot/enviar`, no por palabra del usuario), Auto-respuesta IA
(bot #8, responde a cualquier mensaje de un número en
`AI_AUTO_RESPONSE_NUMBERS` que no haya matcheado ningún trigger de arriba).

## Panel `webhook-viewer.html` (Centro de Mensajes)

`public/webhook-viewer.html` — página standalone, sin login, servida
estática (montada como volumen: `./public:/app/public` en
`docker-compose.yml`, así que **no necesita rebuild**, solo copiar el
archivo). Es la URL que se comparte para ver mensajes desde el celular:
`https://api.rastrear.com.co/webhook-viewer.html` (nginx + Certbot en el
host hacen proxy_pass de ese dominio directo a `127.0.0.1:3010`, así que
también sirve este panel — va por HTTPS, sin exponer la IP). La variante
directa `http://164.68.118.86:3010/webhook-viewer.html` también funciona
(el puerto 80 de `rastrear.com.co` sin el subdominio `api.` no la sirve,
ojo con esa diferencia).

Pestañas: **Recibidos** (`/api/webhook/messages`, tabla `webhook_messages`),
**Enviados** (`/api/monitor/messages`, tabla `messages`), **Conversación**
(busca por número y arma el hilo cronológico completo — usa
`GET /api/conversation/:phoneNumber`, que en `database-postgres.js` hace un
`UNION` entre `messages` WHERE `phone_number` y `webhook_messages` WHERE
`from_number`), y **Estadísticas** (mensajes de hoy/30 días + top 10
números, reutilizando el endpoint ya existente `/api/analytics/messages`
que alimenta también el "Analytics Dashboard" del admin en `index.html`).
Los números en cualquier lista son clickeables y abren directo su
conversación.

**Ojo de seguridad:** esta página no tiene autenticación — cualquiera con la
URL y el puerto ve contenido de mensajes reales (números, alertas GPS,
etc.). Está así a propósito por ahora (decisión del cliente), pero si algún
día se pide protegerla, lo más simple es un middleware de basic auth en
Express solo para esa ruta estática, no cambiar el resto del sitio.

## Panel `architecture-map.html` (mapa de arquitectura)

Mismo patrón que `webhook-viewer.html`: página standalone, sin login,
estática, servida por el volumen de `public/` (no necesita rebuild).
`https://api.rastrear.com.co/architecture-map.html`. Grafo de dependencias
(d3-force, vía CDN) + tabla de costo/obsolescencia de `whatsapp-docker` y
sus proyectos hermanos/APIs externas directas. Empezó como prototipo en un
Artifact de Claude (tipo Dashboard) y se portó aquí como página real
(oct. 2026) porque el cliente la quería en un contenedor del servidor, no
dependiendo de claude.ai.

**Los datos NO son una fuente en vivo** — viven en
`public/architecture-map-data.json` (array de objetos, un servicio cada
uno: `id`, `nombre`, `rol`, `tipo` [`core`/`hermano`/`externo`],
`repo_local`, `servidor`, `depende_de` [ids], `lo_llaman` [ids], `costo`,
`obsolescencia`, `ultima_revision`), curados a mano a partir de los
`AGENTS.md` de cada proyecto y de lo investigado en sesiones de trabajo.
Actualizar ese JSON (y copiarlo a `/root/whatsapp-api/public/`, sin
rebuild) es la única forma de refrescarlo — no hay ningún script que lo
genere solo todavía. Hoy solo cubre el vecindario directo de
`whatsapp-docker` (9 nodos); si se pide ampliarlo a los ~15 proyectos del
servidor, agregar filas al mismo JSON basta, no hace falta tocar el HTML.

## Notificaciones GPS genéricas (bot #7) — plantilla `alerta_vehiculo`

Código: `lib/session/whatsapp-cloud-api.js`. Recibe el texto nativo de
GPSwox ("hola EMPRESA te informa una alerta en su vehiculo *PLACA* ha
presentado *EVENTO* velocidad: (N kph) en la siguiente ubicacion: ... Hora:
...") vía `parseAlertMessage()`, y lo reenvía usando la plantilla de WhatsApp
Business (Meta) `alerta_vehiculo` (`es_CO`, categoría Utilidad, variables con
nombre: `empresa`, `vehiculo`, `evento`, `ubicacion`, `hora` — ver
`sendAlertTemplate()`).

**Bugs reales encontrados y corregidos (sept. 2026):**
- La ubicación llegaba truncada a la primera palabra ("Ubicación: Vía" y
  nada más) porque el regex que la extraía usaba `[^\s]+` (para en el primer
  espacio) en vez de capturar hasta el siguiente `Hora:`/`Fecha:`/`Time:`.
  Corregido en ambos branches de parseo nativo de GPSwox (con y sin
  asteriscos).
- La velocidad no se mostraba en absoluto. Como la plantilla aprobada por
  Meta **no tiene variable propia para velocidad** (agregar una requiere
  editar la plantilla en WhatsApp Manager y esperar re-aprobación de Meta,
  no algo que se pueda hacer solo con un cambio de código), se agrega como
  sufijo de la variable `evento` vía `appendVelocidad()`:
  `"Entro en (darien) · 42 kph"`.

**Pendiente (sept. 2026):** se está agregando una línea de Velocidad propia
y un botón de "Ver ubicación" (URL dinámica a
`https://www.google.com/maps/search/?api=1&query=<ubicacion>`) editando la
plantilla `alerta_vehiculo` existente en WhatsApp Manager (mismo nombre/ID
`872044595562007`, no una plantilla `_v2` nueva — se intentó ese camino
primero pero no llegó a crearse). Cuando Meta apruebe la edición, hay que
actualizar `sendAlertTemplate()` en `whatsapp-cloud-api.js` para mandar los
parámetros nuevos en el orden exacto que quede aprobado (y quitar el
workaround de `appendVelocidad` si la velocidad ya tiene su propia
variable). Verificar el estado en WhatsApp Manager → Administrar plantillas.

## Desplegar un cambio a producción

Este proyecto sí tiene script de deploy: `deploy-gpswox.ps1` (PowerShell).
Copia los archivos listados dentro del script, actualiza variables GPSwox en
el `.env` remoto si faltan, reconstruye la imagen (`docker compose build`) y
recrea el contenedor (`docker compose up -d`) — un simple `restart` NO
aplica cambios de código porque el Dockerfile hace `COPY . .` sin volumen.

```powershell
.\deploy-gpswox.ps1              # deploy completo
.\deploy-gpswox.ps1 -SkipRestart # solo copiar archivos, sin rebuild
.\deploy-gpswox.ps1 -OnlyDocs    # solo la documentación
```

Si necesitas copiar un archivo puntual sin el script completo (equivalente
en Git Bash):
```bash
SSHK="/c/Users/guiog/.ssh/id_rsa"
scp -i "$SSHK" lib/session/core.js root@164.68.118.86:/root/whatsapp-api/lib/session/
ssh -i "$SSHK" root@164.68.118.86 "cd /root/whatsapp-api && docker compose build wpp-bot && docker compose up -d wpp-bot"
```

**Ojo con el tiempo de build de `wpp-bot` específicamente:** su Dockerfile
instala Chromium y ~200 paquetes de sistema (`apt-get install`) antes de
`npm install` — la primera vez (sin cache de capas) tarda 5-8 minutos en
total. Si la conexión SSH se corta a mitad del build (pasó en la práctica:
`Connection reset by peer`), el `docker compose build` remoto se mata junto
con la sesión y el `&& docker compose up -d` nunca llega a correr — el
contenedor sigue con la imagen vieja sin ningún aviso de error visible en el
lado del cliente. Para builds largos, lanzarlo desacoplado de la sesión SSH:
```bash
ssh -i "$SSHK" root@164.68.118.86 "cd /root/whatsapp-api && rm -f /root/deploy_wpp.log && nohup bash -c 'docker compose build wpp-bot && docker compose up -d wpp-bot' > /root/deploy_wpp.log 2>&1 < /dev/null & disown; sleep 1; echo LAUNCHED"
```
y verificar el progreso con conexiones SSH nuevas y cortas (`tail
/root/deploy_wpp.log`, `docker images`, `docker inspect wpp-bot --format
'{{.Created}}'`) en vez de mantener una sola conexión larga abierta.
`hesego-operatividad` (imagen más liviana, sin Chromium) no tiene este
problema — su build tarda ~1 minuto.

## Acceso SSH a la VPS

- Servidor: `root@164.68.118.86` (Contabo, hostname `vmi291164.contaboserver.net`)
- Llave para este servidor: `C:\Users\guiog\.ssh\id_rsa_rastrear_164_68_118_86`
  (la llave genérica `C:\Users\guiog\.ssh\id_rsa` que usa `deploy-gpswox.ps1`
  también funciona aquí — este servidor acepta ambas; hay otras llaves
  `id_rsa_rastrear_*` en esa carpeta para *otros* servidores del cliente, no
  confundir)
- Directorio remoto de este proyecto: `/root/whatsapp-api` (compose project
  `whatsapp-api`, contenedor `wpp-bot`) — **no** `/root/whatsapp-docker`, que
  es una copia vieja abandonada sin efecto en producción (ver comentario en
  `deploy-gpswox.ps1`)
- El servidor aloja decenas de proyectos de este cliente además de estos
  bots (`docker ps` para verlos todos) — verificar siempre con
  `docker inspect <contenedor> --format '{{json .Config.Labels}}'` a qué
  `docker-compose.yml`/directorio pertenece un contenedor antes de asumirlo,
  sobre todo con nombres parecidos (`hesego-operatividad`,
  `hesego-preoperacional`, `hesego-inspecciones`, `logisticahesego` son
  todos proyectos distintos).

## Mapa de proyectos hermanos (local ↔ servidor)

Los backends web de Inspección/Preoperacional/Riesgo Psicosocial/FX **no**
están en este repo ni en `hesego-operatividad` — son proyectos aparte que
`whatsapp-docker`/`hesego-operatividad` consumen por HTTP o que les mandan
webhooks. Mapa confirmado con `docker inspect --format '{{json .Config.Labels}}'`
en septiembre 2026 (verificar de nuevo si algo no cuadra, el servidor tiene
decenas de proyectos y las cosas se mueven):

| Carpeta local (Windows) | Contenedor(es) | Compose project / ruta remota |
|---|---|---|
| `C:\Documentos\whatsapp docker` | `wpp-bot` | `whatsapp-api` → `/root/whatsapp-api` |
| `C:\Documentos\hesego operatividad` | `hesego-operatividad` (**apagado** desde 2026-11-26, `restart=no`) | `hesego-operatividad` → `/root/hesego-operatividad` |
| `C:\Documentos\Hesego preoperacional\hesego-preoperacional` | `preop-backend`, `preop-frontend`, `preop-db` | `hesego-preoperacional` → `/root/hesego-preoperacional` |
| `C:\Documentos\Hesego preoperacional\hesego-inspecciones` | `insp-backend`, `insp-frontend`, `insp-db` | `hesego-inspecciones` → `/root/hesego-inspecciones` |
| `C:\Documentos\Hesego preoperacional\hesego-usuarios` | `usr-backend`, `usr-db` | portal SSO unificado (no confirmado el nombre exacto del compose project) |
| `C:\Documentos\Hesego preoperacional\hesego-landing` | `hesego-landing` (nginx) | `/root/hesego-landing` |
| `C:\Documentos\Riesgo psicosocial\app` | `psico-backend`, `psico-frontend`, `psico-db` | `riesgo-psicosocial` → `/root/riesgo-psicosocial` |
| `C:\Documentos\Fx` | `mt5-dashboard-fxpro` | `mt5-fxpro` → `/opt/mt5-fxpro` (nota: `/opt`, no `/root`, distinto a los demás) |

`hesego-preoperacional`, `hesego-inspecciones`, `hesego-landing` y
`hesego-usuarios` viven todos en el mismo repo git "paraguas"
(`C:\Documentos\Hesego preoperacional`, un solo `.git` con las 4 carpetas
como subdirectorios) — no son 4 repos separados aunque tengan 4
`docker-compose.yml` distintos en el servidor.

**Llamadas entre contenedores hermanos: usar red interna de Docker, nunca
el dominio público.** Bug real (oct. 2026): `insp-backend` avisaba a
`wpp-bot` de las fotos del vehículo llamando a `https://api.rastrear.com.co`
(el dominio público) en vez de al contenedor por su nombre — cuando el DNS
externo tuvo cortes transitorios (`EAI_AGAIN`, confirmado 2026-09-29 y
2026-10-12), la inspección se quedaba "colgada" después de las fotos, y
como la alerta a administradores usaba la misma URL rota, tampoco avisaba
del fallo. Corregido uniendo `insp-backend` a la red
`whatsapp-api_whatsapp-network` y usando `http://wpp-bot:3010` (mismo
patrón ya usado para `mt5-dashboard-fxpro` ↔ `wpp-bot`). Si se agrega otra
llamada HTTP entre proyectos hermanos que viven en el mismo servidor,
preferir siempre `docker network connect` + nombre de contenedor sobre un
dominio público, aunque exista.

## Git

Repo con remoto en GitHub: `https://github.com/guiogonza/whatsapp.git`,
rama `main`. Antes de `git push`, hacer `git fetch` — es común que haya
commits remotos hechos desde otra máquina/sesión que no están en local.

## Cointra: inicio/fin de jornada con preoperacional (2026-10-31)

- **Palabra de acceso `COINTRA`** (tercera empresa junto a HESEGO y RASTREAR; `lib/session/empresa-pref.js`). Menú: `1` Inicio de jornada, `2` Fin de jornada. El menú vive en `lib/session/gpswox-session.js` de este repo (antes en `hesego-operatividad`) y arranca la jornada con `gpswox-puente-local.js` (`startJornadaCointra`, `accion` = `inicio`|`fin`).
- **Inicio** (`preop-flow.js` → `iniciarJornada`): usa el preoperacional de Rastrear (tenant `rastrear`) eligiendo solo la empresa `COINTRA`. Pasos: placa (propone el vehículo asignado al celular; con `SI` lo usa; la placa debe existir en Cointra, si no responde que no existe) → si el vehículo ya tiene preoperacional hoy, avisa con el enlace → conductor por defecto del vehículo (¿eres tú? SI/NO) o cédula (`CEDULA`, `CONFIRMAR_CEDULA`) → odómetro **obligatorio** (ya no existe SALTAR, aplica a todos los preoperacionales) → buen estado/novedad → enlace de fotos con viñetas (5 fotos del vehículo, 3 si es moto; 1 por cada daño).
- **Fin** (`iniciarFinJornada`, pasos `FIN_PLACA` → `FIN_ODOMETRO`): llama a `/internal/jornada/fin-wa` del backend de Rastrear; si la placa no es la de la jornada abierta, pide la correcta.
- **Aviso final:** el backend de Rastrear llama a `POST /internal/complete-inspection` de este bot (secreto = `PREOP_RASTREAR_INTERNAL_SECRET`) y el bot envía "Jornada iniciada" con el enlace `/ver/<id>` del preoperacional realizado.
- **SALIR** termina el flujo en cualquier paso. El menú de Cointra se reabre con cualquier mensaje (memoria de 24 h en este bot, se pierde al reiniciarlo).
- `preop-api.js` nuevo: `finalizarJornada`, `conductorPorPlaca`, `conductorPorCedula`, `vehiculosPorTelefono`.
- **Despliegue:** el `server-baileys.js` del servidor difiere del de este repo; se le aplicó el cambio sobre el del servidor (no copiar el local encima sin comparar). Reconstruir con `docker compose build wpp-bot && up -d wpp-bot` en `/root/whatsapp-api` (reinicia el bot compartido: avisar antes; `fx-session-1/2` piden QR siempre, es normal).

## Menú de Hesego (nov. 2026) y flujo PUERTO

- **Menú `HESEGO` reducido** (`lib/session/gpswox-session.js`): "Bienvenido a bot hesego", *1* Consultar placa y última ubicación, *2* Inspección Hesego y *3* Asignar usuario a vehículo y *4* Quitar usuario de vehículo (internamente se traducen a las opciones 2, 8, 1 y 9 del menú completo; los manejadores 1-8 siguen intactos; el detalle de «quitar» está en el `AGENTS.md` de `hesego-operatividad`). El menú completo anterior (8 opciones, "Bienvenido a plataformagps") quedó archivado en la constante `MENU_COMPLETO_ARCHIVADO` y se reactiva poniendo `HESEGO_MENU_COMPLETO=1` en el `.env` de `hesego-operatividad`. El respaldo local de este repo es ahora una copia del flujo de producción (ver «Copia local al día» arriba).
- **`PUERTO`**: variables en el `.env` de este bot — `PUERTO_BOT_SECRET` (mismo valor que en el `.env` de turnos_co; sin él el flujo queda apagado), `TURNOS_API_URL` (default `http://turnos-backend-1:8080`, red interna `whatsapp-api_whatsapp-network`) y `PUERTO_TRIGGER_KEYWORDS` (default `PUERTO`). Recorrido: `PUERTO` → transportadora (número) → **cliente de Turnos (solo COINTRA; variable `PUERTO_CLIENTE_TRANSPORTADORAS`, default `COINTRA`, nombres separados por coma); las demás transportadoras usan el cliente `PUERTO_CLIENTE_DEFECTO` (default `BUCANERO`)** (número) → **placa** (3 letras + 3 números, sin espacios ni guiones; si no cumple, la vuelve a pedir) → botón con el enlace. Detalle de la API, tablas y enlace: `AGENTS.md` de turnos_co (sección "Registro en puerto").
- **`POST /api/cloud/send` con `canal: "cloud"`** (parche en `server-baileys.js`, nov. 2026): manda el texto libre por la Cloud API en vez de por Baileys. Sin ese campo sigue la regla de siempre (texto libre solo por Baileys, para no generar costo). Solo sirve dentro de las 24 h del último mensaje de la persona; lo usa Turnos para que la confirmación del registro de puerto salga por el mismo número donde se escribió `PUERTO`, con respaldo al envío normal si Meta la rechaza.

## Llamada de voz de Turnos: saldo de Twilio y confirmación por WhatsApp (nov. 2026)

Turnos (`turnos_co`) llama por voz (Twilio) al conductor cuando lo llama a descargar; el detalle vive en su `AGENTS.md`. Dos piezas viven aquí:

- **Saldo de Twilio en el panel admin** (`public/index.html` + `public/js/app.js` `loadTwilioSaldo()`, cabecera derecha; amarillo bajo US$5, rojo bajo US$2): llama a `GET /api/twilio/saldo` (`server-baileys.js`, caché de 5 min), que le pregunta a Turnos por la red interna (`/api/interno/twilio-saldo`, `X-Bot-Secret` = `PUERTO_BOT_SECRET`). El token de Twilio vive **solo** en el `.env` de Turnos, no aquí. Ojo: la contraseña del panel se valida solo en el navegador y el servidor no tiene `API_KEY`, así que el endpoint responde a quien lo pida directo (solo devuelve el saldo).
- **Respuesta del conductor → Turnos** (`lib/session/webhook.js`, tras los flujos PUERTO/TURNO): todo texto (o botón) de un número con teléfono que no sea de esos flujos se reenvía a `POST /api/interno/confirmacion-whatsapp` de Turnos, que lo guarda como confirmación SOLO si ese teléfono tiene un vehículo `llamado`. Sin esperar respuesta y con el error tragado: si Turnos no responde, el mensaje se procesa igual. Quien llega con nombre de usuario (BSUID, sin teléfono) no se reenvía porque no se puede cruzar con su turno.

## Incidente 2026-12-05: todas las sesiones Baileys caídas (WhatsApp respondía 405)

- **Causa:** los adaptadores pedían la versión de WhatsApp Web con `fetchLatestBaileysVersion()`, que lee un archivo del repositorio de Baileys en GitHub. Ese archivo dejó de existir (404); la librería **no falla**: devuelve en silencio su versión incluida (vieja, `isLatest: false`) y WhatsApp la rechaza con **405** en cada reconexión. Desde las 17:05 (Colombia) `gpswox-session` (HESEGO/RASTREAR/COINTRA/Inspección/Preop) y `huawei` quedaron caídas ~2 h. El monitor lo detectó pero no pudo avisar: enviaba por la misma sesión caída (503).
- **Arreglo:** `lib/session/adapters/wa-version.js` (lo usan `baileys-adapter.js` y `baileys-stealth-adapter.js`). Orden: `WA_VERSION` del `.env` (escape manual, ej. `2,3000,1057578925`) → `fetchLatestWaWebVersion()` (lee `web.whatsapp.com`, no depende de GitHub) → `fetchLatestBaileysVersion()` → última versión buena guardada en `whatsapp-sessions/wa-version.json` (volumen; `/app/data` no es escribible para el bot) → la incluida (con error en el log). Memoria de 1 h; un 405 la invalida (`core.js`).
- **Para que se entere alguien:** `POST /api/gpswox/session/send` (lo usan el monitor y los avisos internos) ahora tiene respaldo (`enviarConRespaldo` en `server-baileys.js`): `gpswox-session` → otra sesión Baileys READY (no FX) → Cloud API envuelto en la plantilla `alerta_vehiculo` (sirve fuera de la ventana de 24 h). El monitor (`/root/rastrear-monitor/monitor.py`, `check_wa_sesiones`) avisa en crítico si una sesión no FX lleva 10 min sin conectar o si aparecen 405 / `isLatest: false` en los logs.
- **Sesiones que se hablan entre sí:** en la verificación, `huawei` le escribió `HESEGO` a `gpswox-session` y las dos se contestaron solas (menú ↔ "solo notificaciones") hasta el bloqueo por intentos. Ahora el menú GPSwox ignora mensajes de otras sesiones del bot y el aviso "solo notificaciones" no se manda a ellas (`core.js`).
- **Mensajes que llegan mientras el bot está desconectado o reiniciando** (`lib/session/entrantes.js`, usado por el `messages.upsert` de `core.js`): Baileys los entrega al reconectar como `append` y antes se ignoraban (solo se atendía `notify`, y solo el primer mensaje de cada lote). Ahora se atienden todos los del lote y los `append` de otras personas con **2 min o menos** de antigüedad (`BOT_PENDIENTES_MAX_SEG`, 120); los más viejos se descartan para no contestar de golpe tras una caída larga. Un mismo mensaje no se atiende dos veces. Pruebas: `node scripts/pruebas/entrantes.test.js <raíz con />`.
- **Si vuelve a pasar:** `curl -s localhost:3010/health` (sesiones no READY), `docker logs wpp-bot | grep -E "WA v|statusCode"`; salida rápida: poner `WA_VERSION=` con la versión de `web.whatsapp.com` y recrear `wpp-bot`.

## Seguimiento de Torre (COINTRA) por Cloud API (dic. 2026)

Torre envía plantillas `torre_*` (p. ej. `torre_seg_*`, `torre_valida_salida_viaje`) por `POST /api/cloud/send` y el conductor contesta con texto libre. Código: `lib/session/torre-seguimiento.js`, enganchado en `lib/session/webhook.js` y en `whatsapp-cloud-api.js` (`sendTemplateMessage`).

- **Registro de a quién se le escribió:** cada plantilla `torre_*` enviada con éxito guarda el celular en la tabla `torre_destinatarios` (sobrevive a reinicios; ventana `TORRE_VENTANA_HORAS`, 24 h por defecto; se limpia a los 7 días).
- **Qué se reenvía a Torre** (`COINTRA_WEBHOOK_URL` con `X-Internal-Secret` = `COINTRA_WEBHOOK_SECRET`): **todo texto**, sin recortar ni límite de dígitos, de un celular registrado en las últimas 24 h; y, como antes, texto de hasta 200 caracteres con 4 o más dígitos de cualquier remitente (respuesta del manifiesto). Lo demás no se reenvía (Ley 1581). Cuerpo: `phoneNumber`, `message` (completo), `sessionName: 'cloud-api'`, `messageId` (wamid entrante) y `receivedAt` (ISO UTC).
- **Respuesta de Torre:** `resultado` distinto de `ignorado` → atendido (el mensaje no sigue por otros flujos ni se guarda en `webhook_messages`); `ignorado` o sin `resultado` → flujo normal.
- **Reintentos:** sin respuesta, 5xx, 429 o 408 → cola `torre_reenvios` y nuevo intento a 1, 5 y 15 min de haber llegado, mismo `messageId` (Torre descarta repetidos); 4xx no se reintenta; agotados quedan `fallido` y se borran a las 24 h. Mientras se reintenta, la respuesta de un celular registrado se da por atendida (no le contesta otro flujo); con la regla del manifiesto sigue su flujo normal, como antes. Lo arranca `iniciarReintentos()` desde `server-baileys.js`.
- **Logs:** para los celulares registrados no se escribe el celular completo (solo `***1234`) ni el texto. Los demás mensajes se registran como siempre.
- Fotos y audios siguen por `/incoming-media` sin cambios. `POST /api/cloud/send` ya devolvía el `messageId` (wamid) del envío.
- Pruebas: `node scripts/pruebas/torre-seguimiento.test.js <raíz con />`.

## Inspección Hesego: moto o carro (dic. 2026)

- Recorrido: `INSPECCION` → sede → **tipo** (*1* Moto, *2* Carro; paso `ELEGIR_TIPO`) → placa → auditor → 4 fotos → ítems dañados. La placa debe ser del tipo elegido (moto `ABC12D`/`ABC12`, carro `ABC123`); en el paso de la placa *1*/*2* cambian el tipo.
- Listas: **carro 20** y **moto 21** (termina en *Batería*). Están copiadas con nombres idénticos en tres sitios: `lib/session/inspeccion-flow.js` (`ITEMS_CARRO`/`ITEMS_MOTO`), `hesego-inspecciones/backend/server.js` y `frontend/src/components/Inspeccion.jsx`. El backend elige la lista por la placa (`itemsDePlaca`) y calcula el porcentaje sobre ese total; las inspecciones anteriores no cambian.
- Al desplegar un cambio de listas: **backend de inspecciones antes que el bot** (el backend viejo descartaba en silencio los daños con nombres que no conocía; el nuevo los rechaza, salvo los links de carro creados para motos antes del cambio).
- Pruebas: `node scripts/pruebas/inspeccion-tipo.test.js <raíz con />`.

## Inspección Hesego: dos URLs al backend de inspecciones (nov. 2026)

- `INSP_API_URL` (`https://inspecciones.logisticahesego.com`, mismo servidor 164.68.118.86) es la **pública**: arma el enlace `/ver/<id>` que recibe el usuario, así que no debe cambiarse a una dirección interna.
- `INSP_API_INTERNAL_URL` (`http://insp-backend:3100`, red `whatsapp-api_whatsapp-network`) es la que usa `lib/session/inspeccion-api.js` para las llamadas del bot (sedes, login de placa, token de fotos, crear inspección), para no depender del DNS externo. Si no está definida, esas llamadas caen a `INSP_API_URL`. El puerto interno de `insp-backend` es **3100** (el 4200 es solo el publicado en el host).
- `insp-backend` valida placas nuevas contra GPSwox (`gps.rastrear.com.co`, variables `GPSWOX_API_BASE`/`GPSWOX_API_HASH` de `/root/hesego-inspecciones/.env`); mientras apuntó al servidor viejo, placas como `QNR114` salían "Vehículo no registrado".

## Reinicio por inactividad, `PREOPR` y enlace de TURNO (nov. 2026)

- **5 minutos sin responder = la conversación se reinicia** en todos los bots de chat (Preoperacional, Inspección, `PUERTO`, menús HESEGO/Rastrear/Cointra y flujos de Operatividad). Variable `BOT_INACTIVIDAD_MIN` (default 5) en el `.env` de este bot y de `hesego-operatividad`. Preop e Inspección lo aplican al LEER la sesión (`obtenerSesionActiva` en `preop-session.js` / `inspeccion-session.js` borra la fila si `updated_at` es más viejo); `puerto-flow.js` lo lleva en memoria y cada mensaje reinicia la cuenta; en `hesego-operatividad` lo aplican `getConversationState` y el chequeo de `gpswox-operational.js`. **Excepciones a propósito**: el paso `ESPERANDO_FOTOS_VEHICULO` de Inspección (30 min, el conductor sube fotos desde un enlace y el sistema avisa al terminar) y los seguimientos que inicia el bot (`DAILY_RESPONSE`/`DOCUMENT_RESPONSE` de Operatividad, la respuesta llega horas después). La Encuesta de Riesgo Psicosocial se reinicia a los **30 min** (no 5; variable `BOT_ENCUESTA_INACTIVIDAD_MIN`): `encuesta-bot/sesiones.js` borra la sesión vencida al leerla y `flow.js` llama `tocarSesion` con cada mensaje de la persona, así que cuenta desde su última respuesta, no desde que empezó. Vencida, el empleado no puede reiniciarla solo (la dispara un administrador con su enlace).
- **Aviso al cerrar por tiempo (dic. 2026, `lib/session/aviso-cierre.js`):** cuando una conversación vence, la persona recibe "⏱️ Cerré la conversación porque pasaron *N minutos* sin respuesta. Escribe *X* para empezar de nuevo" (X = `HESEGO`/`RASTREAR`/`COINTRA` según el menú, `PREOP`/`RASTREAR`/`COINTRA` en preoperacional, `INSPECCION`, `PUERTO`; la encuesta pide que se la reenvíen). Chat de GPSwox: `vencerConversacion` en `gpswox-session.js` (barrido cada 15 s, no avisa si la persona sigue en Preop/Inspección). Preop, Inspección y encuesta: `cerrarVencidas()` de cada módulo de sesiones (DELETE/UPDATE con `RETURNING`, así avisa una sola vez), barridos cada 30 s por `iniciarBarrido()` (lo arranca `server-baileys.js`), igual que PUERTO (`limpiarVencidas`). Baileys por la sesión donde escribió la persona; PUERTO y encuesta por Cloud API. **Solo se avisa si venció hace poco** (plazo + 10 min): las sesiones viejas se borran en silencio. Máximo un aviso por persona por minuto. Pruebas: `node scripts/pruebas/aviso-cierre.test.js <raíz con />` (base y WhatsApp simulados). **Ojo al validar SQL en producción:** usar tablas con otro nombre, nunca las reales.
- **`PREOPR`** reemplaza a `RPREOP` como acceso directo al Preoperacional de Rastrear (`config.js` y los dos puntos donde el menú de Rastrear lo llama por dentro: `server-baileys.js` y `gpswox-session.js`). Entrando por Rastrear (menú o `PREOPR`) la empresa ya va fija en RASTREAR (`OPTS_RASTREAR` en `preop-flow.js`, igual que Cointra con COINTRA): no se muestra la lista de empresas del backend de preoperacional.
- **`TURNO`/`TURNOS`** ahora manda el botón a `https://turnos.apptu.net/enturnar?wa=1` (dic. 2026; antes `/apps`). `?wa=1` le dice a la página que viene del visor de WhatsApp (en Android es una pestaña de Chrome, no se detecta por user-agent) y muestra el aviso «ábralo en el navegador»; la página quita el parámetro de la barra. Variable `TURNOS_URL` del `.env`.
- **Odómetro por GPS (Torre)**: `preop-flow.js` muestra el odómetro que reporta Torre (`TORRE_API_URL`/`TORRE_API_TOKEN`, `preopApi.odometroTelemetria`) para que el conductor lo confirme; sin token o sin dato fiable pide el kilometraje a mano.

## Usuarios con nombre de usuario de WhatsApp: llegan sin teléfono (nov. 2026)

- Quien usa **nombre de usuario** en WhatsApp puede escribir al número de la Cloud API **sin que Meta entregue su teléfono**: omite `messages[].from` y `contacts[].wa_id` y manda un identificador propio (BSUID, tipo `CO.13491208655302741918`). Síntoma real: `TURNO` detectado "de undefined" y `Número de teléfono inválido` al mandar el botón; además el mensaje no se guardaba (`webhook_messages.from_number` es NOT NULL) y no aparecía en ninguna tabla.
- **Arreglo**: `webhook.js` toma el remitente de `from`, `from_user_id`, `user_id` o `contacts[].user_id`; `whatsapp-cloud-api.js` (`destinatario()`) responde por **`recipient`** (en vez de `to`) cuando el id es un BSUID (`/^[A-Za-z]{2}\.[A-Za-z0-9]+$/`) y por `to` cuando es teléfono. Se comprobó contra la API de Meta que `recipient` es un campo que reconoce (con `user_id` o campos inventados responde "falta `to`"). **Los nombres exactos de los campos entrantes (`from_user_id`, `contacts[].user_id`) se dedujeron, no se vieron**: cuando llega un mensaje sin `from` el webhook escribe en el log `ℹ️ Mensaje sin teléfono ... Campos del mensaje: ...` (solo nombres de campos, nunca valores) para confirmarlos.
- **Límite**: lo que necesita el teléfono real no funciona con BSUID. `PUERTO` NO le pide el número: sigue el flujo normal y manda a Turnos su identificador en el campo `telefono` (Turnos lo acepta, `whatsapp.normalizar_destino`, columna `puerto_registros.telefono` de 40 caracteres); botón y confirmación le llegan por ese identificador (`recipient`), y a quien sí comparte teléfono, a su número (nov. 2026); el reenvío a Cointra y la encuesta buscan por teléfono y no reconocen a esa persona.
