# LinkedIn Job Finder

Radar diario de empleo **100% configurable y sin dependencias externas** para [Antigravity](https://antigravity.google). Funciona para **cualquier rol, país, seniority e idioma** combinando dos canales complementarios:

1. **LinkedIn Jobs (Guest API pública):** búsqueda determinista y sin login con filtros de rol, seniority, ubicación, modalidad, idiomas y deduplicación histórica.
2. **Posts orgánicos de recruiters (opcional y *fail-open*):** búsqueda en LinkedIn Content (`/search/results/content/`) vía subagente `browser` integrado para capturar búsquedas publicadas en el feed (mails directos, formularios ATS, vacantes no listadas en Jobs). Si la sesión expira o el navegador falla, el radar degrada con gracia y entrega igual el reporte de Jobs.

Todo el motor corre en **Node.js 18+ usando solo la biblioteca estándar** (`0` dependencias npm).

---

## Arquitectura

```text
Entrevista /grill-me (o profile.example.json)
                │
                ▼
  skills/linkedin-search-job/config/profile.json   (Schema v2, local, gitignored)
                │
     ┌──────────┴───────────────────────────┐
     ▼                                      ▼
[Etapa 1 — Opcional / fail-open]     [Etapa 2 — Determinista]
Subagente browser (sesión propia)    jobs-guest API pública (sin login)
/search/results/content/ (2-3 q)     Fetch + retry/backoff + JSON-LD
     │                                      │
     └──────────► --posts-file.json ────────┘
                         │
                         ▼
       job-radar.js (Node.js 18+ stdlib)
       • Filtros data-driven (rol, seniority, idioma, modalidad, ubicación)
       • Deduplicación cruzada (Job ID, Activity ID Snowflake, ATS URL, texto)
       • Estado persistente Schema v2 + caché TTL de descartes
       • Reporte HTML compatible con clientes de correo
                         │
                         ▼
              Gmail CLI (o draft) / HTML local
```

---

## Privacidad por diseño

- **Cero datos personales en Git:** el único perfil versionado es `skills/linkedin-search-job/config/profile.example.json` (ficticio).
- **Configuración y estado ignorados:** `skills/linkedin-search-job/config/profile.json`, `**/config/*.local.json`, `skills/linkedin-search-job/data/`, `**/data/*.json`, `**/data/*.html`, `.env*` (salvo `.env.example`), `*.log` y `*.tmp` están excluidos en `.gitignore`.
- **Sin credenciales ni cookies en disco:** el repositorio nunca pide, guarda ni exporta contraseñas, tokens `li_at` ni cookies de LinkedIn. La sesión de Posts vive únicamente en el navegador integrado de Antigravity.
- **Envío protegido:** el script bloquea envíos reales por Gmail si `targetEmail` sigue siendo un placeholder (por ejemplo `you@example.com`).

---

## Estructura del repositorio

```text
LinkedInJobFinder/
├── plugin.json                                     # Manifiesto de plugin de Antigravity
├── .gitignore                                      # Protección de profile.json y data/
├── LICENSE                                         # Licencia MIT
├── README.md
└── skills/
    ├── linkedin-login/
    │   └── SKILL.md                                # Verificación y login asistido en LinkedIn
    └── linkedin-search-job/
        ├── SKILL.md                                # Orquestación del radar diario (Jobs + Posts)
        ├── config/
        │   └── profile.example.json                # Plantilla pública Schema v2 (sin PII)
        ├── references/
        │   ├── profile-interview.md                # Entrevista /grill-me + Modo Calibración
        │   └── automation-setup.md                 # Guía de instalación y /automation diario
        └── scripts/
            ├── job-radar.js                        # Motor CLI sin dependencias (Node.js 18+)
            └── test-job-radar.js                   # Suite de pruebas unitarias offline
```

---

## Instalación

**Requisito previo:** Node.js 18 o superior (`node -v`).

### Opción 1: Como Plugin de Antigravity (recomendado)

Clona o copia el repositorio en el directorio global de plugins de Antigravity:

```bash
# macOS / Linux
git clone https://github.com/axelsegovia98/LinkedInJobFinder.git ~/.gemini/config/plugins/linkedin-job-finder
```

```powershell
# Windows (PowerShell)
git clone https://github.com/axelsegovia98/LinkedInJobFinder.git "$HOME\.gemini\config\plugins\linkedin-job-finder"
```

Antigravity descubrirá automáticamente `plugin.json` junto con las skills `linkedin-login` y `linkedin-search-job`.

### Opción 2: Como Skills independientes

Copia ambas carpetas de `skills/` (`linkedin-login` y `linkedin-search-job`) a:

- **Global:** `~/.gemini/config/skills/` (`$HOME\.gemini\config\skills\` en Windows), o
- **Por workspace:** `.agents/skills/` en la raíz de tu proyecto.

---

## Inicio rápido en 3 pasos

### 1. Configura tu perfil (`/grill-me`)

Abre Antigravity y pide configurar tu perfil:

> `Configura mi perfil de LinkedIn Job Finder con la entrevista interactiva /grill-me`

El agente seguirá `skills/linkedin-search-job/references/profile-interview.md` para definir rol, falsos positivos, seniority, ubicación/modalidad, política de inglés, tipo de contrato, fortalezas/brechas y queries, y guardará tu archivo local en `skills/linkedin-search-job/config/profile.json`.

*(Alternativa manual: copia `skills/linkedin-search-job/config/profile.example.json` a `skills/linkedin-search-job/config/profile.json` y edítalo.)*

### 2. Verifica tu sesión de LinkedIn *(opcional, solo para Posts)*

Si quieres sumar publicaciones orgánicas de recruiters del feed, ejecuta:

> `Verifica si mi sesión de LinkedIn sigue activa en el navegador integrado`

La skill `linkedin-login` comprueba tu sesión en modo solo lectura. Si no está iniciada, se pausa para que inicies sesión manualmente en la ventana del navegador.

### 3. Valida, prueba y automatiza

```bash
# 1. Valida Schema v2, regex, límites de queries, Node >= 18 y disponibilidad de Gmail CLI
node skills/linkedin-search-job/scripts/job-radar.js --validate-profile

# 2. Simula una corrida sin enviar correo ni modificar el estado persistente
node skills/linkedin-search-job/scripts/job-radar.js --dry-run

# 3. Genera solo el reporte HTML local (sin Gmail)
node skills/linkedin-search-job/scripts/job-radar.js --no-email
```

Para recibir el reporte automáticamente cada mañana, crea un cron con `/automation` siguiendo `skills/linkedin-search-job/references/automation-setup.md`.

---

## Referencia de flags CLI

```text
node skills/linkedin-search-job/scripts/job-radar.js [flags]
```

| Flag | Descripción |
| :--- | :--- |
| `--validate-profile` (alias `--doctor`) | Valida que `profile.json` exista, cumpla Schema v2, tenga `candidate` válido, `targetEmail` real (si `mode: "gmail"`), regex compilables, límites seguros de `postQueries`, Node ≥ 18 y disponibilidad del CLI de Gmail. Sale con `0` (válido) o `1` (errores). |
| `--print-post-queries` | Imprime las URLs compactas de búsqueda en LinkedIn Posts derivadas de `profile.json` para que el subagente `browser` las recorra. |
| `--posts-file <ruta>` | Inyecta el JSON recolectado de Posts orgánicos de recruiters. Se procesa en modo *fail-open*: si falta o trae error/sesión pausada, el reporte de Jobs se genera igual. |
| `--dry-run` | Ejecuta el pipeline completo sin enviar correo ni persistir cambios en el archivo de estado. |
| `--no-email` | Omite el envío por Gmail y guarda el reporte HTML en disco. |
| `--days <N>` | Sobrescribe la ventana de antigüedad en días (por defecto usa `search.defaultLookbackHours` del perfil). |
| `--output-html <ruta>` | Ruta personalizada donde guardar el HTML generado (por defecto en `data/latest_report.html`). |
| `--to <email>` | Sobrescribe temporalmente el destinatario principal (`delivery.targetEmail`). |
| `--cc <email>` | Sobrescribe temporalmente el correo en copia (`delivery.ccEmail`). |
| `--config <ruta>` | Ruta alternativa a un archivo de perfil Schema v2 distinto de `config/profile.json`. |
| `--state-file <ruta>` | Ruta personalizada para el archivo JSON de historial y caché de descartes. |

> Si ejecutas el script sin `config/profile.json` (y sin `--config`), imprime instrucciones claras para crear tu perfil y finaliza con código de salida `2`.

---

## Modo Calibración

Después de 2 o 3 días usando el radar, si aparecen títulos fuera de foco, empresas que prefieres evitar o ruido en Posts, pide al agente **afinar/calibrar el radar** (ver sección *Calibration Mode* en `skills/linkedin-search-job/references/profile-interview.md`).

El ajuste es quirúrgico: agrega patrones a `excludeTitlePatterns` / `excludedCompanies` o refina `postQueries`, y vuelve a validar con `--validate-profile` + `--dry-run`.

---

## Seguridad de cuenta y no-objetivos

- **Solo lectura:** el radar únicamente consulta listados públicos y lee resultados de búsqueda visibles; no realiza acciones destructivas ni escribe en tu cuenta.
- **No-objetivos explícitos:** no postula automáticamente (*no auto-apply*), no envía mensajes privados (*no auto-DM*), no almacena credenciales/cookies y nunca intenta evadir CAPTCHAs, 2FA ni checkpoints de seguridad.
- **Freno inmediato ante auth/checkpoint:** si LinkedIn redirige a login, verificación o reto anti-bot, la etapa de Posts se detiene (`paused_for_login`), no reintenta en bucle y el reporte de Jobs continúa normalmente.
- **Límites compactos para `postQueries`:** máximo **2–3 queries**, **≤ 5 operadores booleanos** (`AND`/`OR`/`NOT`) y **< 120 caracteres** por query. Además de cuidar tu cuenta personal, la búsqueda de contenido de LinkedIn devuelve silenciosamente `"No results found"` cuando las queries booleanas son demasiado largas o anidadas. `--validate-profile` impone estos límites automáticamente.

---

## Verificación

Ejecuta la suite de pruebas offline (sin llamadas de red ni envío de correos):

```bash
node skills/linkedin-search-job/scripts/test-job-radar.js
```

---

## Licencia

Distribuido bajo la licencia MIT. Consulta [LICENSE](./LICENSE) para más detalles.
