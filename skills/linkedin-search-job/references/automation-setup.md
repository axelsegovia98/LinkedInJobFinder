# Configuración diaria en Antigravity Automations

Guía genérica para instalar y programar `linkedin-login` + `linkedin-search-job` en cualquier máquina con Antigravity y Node.js 18+, para cualquier profesión, país e idioma.

## 1. Instalación

Elige una de las dos modalidades (no hace falta `npm install`: todos los scripts usan únicamente la biblioteca estándar de Node.js):

### Opción 1 — Como plugin de Antigravity (recomendada)
Copia o clona el repositorio completo dentro de tu carpeta de plugins de Antigravity:
- `~/.gemini/config/plugins/linkedin-job-finder/`
  *(En Windows: `%USERPROFILE%\.gemini\config\plugins\linkedin-job-finder\`)*

En este modo, `<SKILL_DIR>` corresponde a:
`~/.gemini/config/plugins/linkedin-job-finder/skills/linkedin-search-job`

### Opción 2 — Como skills independientes (*standalone*)
Copia ambas carpetas dentro de tus skills globales o en `.agents/skills/` de tu workspace:
- `~/.gemini/config/skills/linkedin-login/`
- `~/.gemini/config/skills/linkedin-search-job/`

En este modo, `<SKILL_DIR>` corresponde a:
`~/.gemini/config/skills/linkedin-search-job` (o `<workspace>/.agents/skills/linkedin-search-job`).

## 2. Preparación inicial (una sola vez)

1. **Crear tu perfil con la entrevista guiada (`/grill-me`):**
   Ejecuta en un chat:
   > Usa la skill `linkedin-search-job` para configurar mi perfil de búsqueda de empleo.

   La entrevista genera localmente `<SKILL_DIR>/config/profile.json` (Schema v2, ignorado por git). Si prefieres editarlo manualmente, copia `<SKILL_DIR>/config/profile.example.json` a `profile.json` y reemplaza los valores placeholder.

2. **Validar la configuración:**
   ```bash
   node "<SKILL_DIR>/scripts/job-radar.js" --validate-profile
   ```
   *(También acepta el alias `--doctor`.)* Verifica Schema v2, regex, límites de `postQueries`, email no placeholder, Node.js 18+ y disponibilidad de CLI `gmail`.

3. **Conectar Gmail (opcional):**
   Por defecto (`delivery.mode: "chat"`), el radar entrega el **reporte completo tipo mail directamente en el chat** y guarda copias en `data/latest_report.md` y `data/latest_report.html`: **no necesitas configurar Gmail**. Si prefieres recibirlo además por correo (`delivery.mode: "gmail"`), instala y conecta el plugin oficial `gmail` en el Plugins Manager de Antigravity y configura `delivery.targetEmail` real.

4. **Iniciar sesión en LinkedIn (opcional, para el canal de Posts):**
   Ejecuta en un chat:
   > Usa la skill `linkedin-login` para verificar mi sesión en LinkedIn.

   Completa tu inicio de sesión manualmente en el navegador integrado de Antigravity (las cookies quedan persistidas).

5. **Probar en simulación:**
   ```bash
   node "<SKILL_DIR>/scripts/job-radar.js" --dry-run
   node "<SKILL_DIR>/scripts/test-job-radar.js"
   ```
   *(En Windows PowerShell sustituye `$HOME` por `$env:USERPROFILE` si usas rutas absolutas.)*

## 3. Programación diaria en `/automation`

Usa `/automation` y define tu horario con tu zona horaria IANA:
`CRON_TZ=<Your/Timezone> 0 10 * * *`

### Opción A — Jobs + Posts de LinkedIn (*fail-open*)
Prompt sugerido para la Automation:
```text
Ejecuta la skill linkedin-search-job en modo desatendido (fail-open):
1. Obtén las URLs de Posts con: node "<SKILL_DIR>/scripts/job-radar.js" --print-post-queries
2. Usa el subagente browser (flash) en modo solo lectura para recolectar posts recientes en un JSON temporal en os.tmpdir(). Si LinkedIn pide login/2FA/checkpoint/CAPTCHA, detente sin evadirlo y devuelve status "paused_for_login".
3. Ejecuta: node "<SKILL_DIR>/scripts/job-radar.js" --posts-file "<TMP_JSON_PATH>"
4. Si delivery.mode es "chat" (por defecto), muestra en el chat el reporte completo tipo mail generado entre <!-- RADAR_REPORT_START --> y <!-- RADAR_REPORT_END --> (o desde data/latest_report.md). Si delivery.mode es "gmail", muestra el resumen por clústeres, el estado de Posts y el Message ID.
```
- **Nota:** durante la prueba inicial de la Automation, aprueba los permisos (`access_grants`) que solicite para `node ...job-radar.js` y para el subagente `browser`. Si algún día vence tu sesión de LinkedIn, la Automation igual entregará el reporte de LinkedIn Jobs y te avisará para ejecutar `linkedin-login` cuando estés frente a la PC.

### Opción B — Solo LinkedIn Jobs (máxima estabilidad sin navegador)
Prompt sugerido:
```text
Ejecuta de inmediato: node "<SKILL_DIR>/scripts/job-radar.js".
Si delivery.mode es "chat" (por defecto), muestra el reporte completo tipo mail en Markdown generado por el script. Si delivery.mode es "gmail" o "local", verifica la confirmación de envío (o ruta local) y resume las vacantes agrupadas por clúster.
```
- Solo requiere permiso para ejecutar `node "<SKILL_DIR>/scripts/job-radar.js"`, sin riesgo de sesión vencida ni interacción con el navegador.

## 4. Mantenimiento y límites seguros

- **Historial y caché:** se guardan en `<SKILL_DIR>/data/seen_jobs.json` (Schema v2: `jobs`, `posts`, `rejectedCache` TTL 72h). Para reiniciar historial desde cero basta borrar ese archivo.
- **Calibración continua ("Afinar Radar"):** cuando detectes ruido tras unos días de uso, pide a la skill calibrar tu perfil (`references/profile-interview.md`, Modo Calibración) y re-ejecuta `--validate-profile` + `--dry-run`.
- **Cuidado de la cuenta de LinkedIn:** mantén máximo 2–3 queries compactas en `search.postQueries` (`<= 5` operadores booleanos, `< 120` caracteres), 1 scroll corto por query y cero acciones automáticas (likes, mensajes, comentarios o postulaciones). Nunca evadas retos de autenticación o CAPTCHAs.
