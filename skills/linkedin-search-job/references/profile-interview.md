# Entrevista Guiada de Perfil (`/grill-me`) y Modo Calibración

Protocolo interactivo para construir `<SKILL_DIR>/config/profile.json` (**Schema v2**, estrictamente local y excluido de git) para **cualquier profesión, país e idioma**, usando `<SKILL_DIR>/config/profile.example.json` como plantilla estructural.

> [!IMPORTANT]
> **Carga bajo demanda:** este documento se lee **únicamente** cuando falta `config/profile.json`, contiene placeholders, o el usuario pide configurar, reconfigurar o calibrar ("afinar") su radar.

---

## Reglas de conducción (`/grill-me`)

1. **Una rama a la vez:** recorre cada rama de decisión de forma secuencial. No envíes una lista larga de 15 preguntas en un solo mensaje.
2. **Resuelve dependencias antes de avanzar:** confirma primero rol y falsos positivos antes de seniority/stack; confirma país y modalidad antes de zonas de traslado o regiones remotas.
3. **Propuestas concretas, no preguntas vagas:** en cada rama, propón valores por defecto razonables para el dominio del usuario para que solo tenga que aprobar, podar o ajustar.
4. **Cero invención silenciosa:** no inventes correo real, empresa actual ni restricciones de idioma; confirma explícitamente cada regla que descarte ofertas.

---

## Paso 0 — Atajo opcional con CV o perfil de LinkedIn

Antes de empezar la Rama 1, ofrece al usuario:
> *"Si quieres ir más rápido, pégame tu CV (o la ruta a un archivo local) o el resumen de tu LinkedIn. Extraigo rol, stack, ubicación, idioma y seniority para pre-llenar el borrador y solo te pregunto las decisiones ambiguas."*

Si el usuario comparte su CV/resumen, úsalo para pre-rellenar borradores internos y salta directamente a confirmar los puntos dudosos de cada rama. Si no, arranca normalmente por la Rama 1.

---

## Ramas de decisión (Onboarding completo)

### Rama 1 — Rol objetivo y "gemelos malvados" (falsos positivos)
Define qué avisos deben entrar y cuáles son homónimos o roles vecinos que ensucian los resultados.
- Pide los **títulos exactos** que busca (en español, inglés y/u otro idioma relevante).
- Propón **falsos positivos típicos del dominio** para que el usuario confirme exclusiones (`filters.role.excludeTitlePatterns`):

| Dominio | Ejemplos de falsos positivos ("gemelos malvados") a ofrecer como exclusión |
| :--- | :--- |
| **QA / Testing** | QA industrial/manufactura/alimentos/farmacéutico, Quality Inspector, Regulatory Affairs, SOP/ISO auditor, Test Engineer de hardware/PCB, soporte técnico sin testing |
| **Software Dev** | WordPress/no-code builder si no aplica, soporte L1/L2, QA manual puro, docente/instructor, ventas técnicas, tech recruiter |
| **Data** | Data Entry, operador administrativo, Call Center/reporting manual en Excel, ventas BI sin SQL/modelado, DBA legacy on-prem si busca Analytics/ML |
| **Product** | Project Manager de construcción/obra, Scrum Master puro sin ownership de producto, Account Manager, Product Designer si busca PM, Marketing Manager |
| **Design** | Diseño gráfico impreso/editorial, arquitectura/interiores, diseño industrial/3D CAD, motion/edición de video si busca UX/UI o Product Design |

- Con esos acuerdos, deriva internamente:
  - `filters.role.includeTitlePatterns[]`
  - `filters.role.includeTitleContextPairs[]` (`{ primary, context }`)
  - `filters.role.excludeTitlePatterns[]`
  - `filters.role.postRolePatterns[]`, `filters.role.postExcludePatterns[]`, `filters.role.postMultidisciplineStripPatterns[]`, `filters.role.postTitleLinePatterns[]`, `filters.role.postTitleFallbackRegex`

### Rama 2 — Seniority y clústeres del reporte
- Confirma su **nivel principal** y si quiere incluir niveles de estiramiento (hacia arriba) o de respaldo (hacia abajo).
- Define **umbrales de años** (`minYears` / `maxYears`) por clúster y si desea excluir algún nivel (`excludeClusters[]`, por ejemplo excluir `intern`/`lead`/`manager`).
- Propón entre 2 y 4 clústeres claros (por ejemplo `mid`, `senior`, `staff`, o los equivalentes del oficio del usuario) con etiquetas cortas y colores de acento para el HTML.

### Rama 3 — Geografía y modalidad
- **País principal:** `country`, `countryFlag`, `countryPatterns[]`.
- **Modalidades permitidas (`filters.modality.allowed`):** elige subconjunto de `["remote", "hybrid", "onsite", "unspecified"]`.
- **Zonas locales de traslado (si permite híbrido o presencial):** área metropolitana, ciudades o barrios alcanzables (`localLabel`, `localRegionPatterns[]`, `localTeamIndicators[]`).
- **Regiones remotas aceptadas (`remoteAllowedRegions[]`):** ej. remoto país, región continental (LATAM, EU, North America, APAC), US/UK, Global.
- **Exclusiones geográficas:** ciudades/países lejanos o frases de restricción de residencia/permiso laboral (`excludedLocationTerms[]`, `foreignRestrictionPatterns[]`, `allowUnspecifiedModalityInCountry`).

### Rama 4 — Idiomas y criterios eliminatorios (*dealbreakers*)
- Confirma su nivel real de inglés (`candidate.englishLevel`) y el idioma principal (`filters.languages.nativeLanguageLabel`).
- Elige exactamente **una** política `filters.languages.englishPolicy`:
  - `"any"`: acepta cualquier nivel (incluso avisos que exijan inglés avanzado/C1+).
  - `"reject_advanced"`: descarta inglés avanzado/fluido/nativo/C1+ explícito, pero conserva intermedio/lectoescritura/deseable.
  - `"reject_intermediate_and_above"`: descarta desde intermedio/B1–B2 en adelante cuando sea excluyente.
  - `"required_only"`: prioriza/conserva únicamente ofertas donde el inglés sea requisito explícito.
- Confirma `filters.languages.flagEnglishPosting` (`true`/`false`): si desea mostrar un badge de advertencia en tarjetas redactadas íntegramente en inglés o con inglés exigente tolerable.

### Rama 5 — Tipo de contrato y lista negra (*blocklist*)
- ¿Busca relación de dependencia/full-time, freelance/contratos por hora, o ambos?
  - `filters.employment.excludeFreelance` (`true`/`false`)
  - `filters.employment.allowFreelanceFullTime` (`true`/`false` — útil si acepta contratos full-time de largo plazo tipo *contractor*).
- Propón excluir **plataformas de microtareas/crowdtesting/entrenamiento de IA por hora** si no aplican a su objetivo.
- Pregunta si quiere bloquear **empresas específicas** (por ejemplo, su empleador actual o consultoras que ya descartó) -> `filters.employment.excludedCompanies[]`.

### Rama 6 — Stack, fortalezas y brechas (coaching sin tokens)
Explícale en una línea que el motor genera automáticamente notas de *"Encaja bien"* y *"A revisar / Gap"* en cada tarjeta HTML usando reglas locales (**cero gasto de tokens LLM** en cada corrida diaria).
- Pide **5 a 12 habilidades o herramientas fuertes** -> `matching.strengths[]` (`label`, `patterns[]`, `message`).
- Propón **brechas frecuentes del mercado** en su rol (certificaciones, tecnologías avanzadas o requisitos vecinos) -> `matching.gaps[]` (`label`, `patterns[]`, `unlessPatterns?`, `message`).
- Agrega otros requisitos informativos que quiera ver resaltados en la ficha (sin tratarlos como fortaleza ni gap) -> `matching.extraRequirements[]` (`label`, `patterns[]`).
- Define también `defaultRequirements[]`, `defaultStrengthMessage`, `defaultGapMessage` y `englishWarningGapMessage`.

### Rama 7 — Entrega y cadencia
Pregunta explícitamente cómo prefiere recibir el reporte diario:
- **Canal de entrega (`delivery.mode`):**
  - **`"chat"` *(Recomendado / por defecto)*:** ideal cuando cada usuario ejecuta el radar para sí mismo en Antigravity o su IDE (sin necesidad de enviarse un correo a sí mismo). Imprime el **reporte completo tipo mail en Markdown** directamente en el chat y además guarda copias en `data/latest_report.md` y `data/latest_report.html` (si `saveLatestHtml: true`). No requiere plugin de Gmail ni `targetEmail`.
  - **`"gmail"` *(opcional)*:** envía el reporte HTML al correo configurado (`delivery.targetEmail` real y opcional `delivery.ccEmail`), útil si quieres recibirlo en tu bandeja o enviárselo a otra persona. Requiere el plugin oficial `gmail` conectado en Antigravity.
  - **`"local"` *(opcional)*:** no envía correo ni imprime el cuerpo largo en stdout; solo guarda `data/latest_report.html` y `data/latest_report.md` en disco.
- **Copia HTML local (`delivery.saveLatestHtml`):** `true`/`false`.
- **Ventana de búsqueda (`search.defaultLookbackHours`):** por defecto `36` (cubre el día anterior con margen ante desfases horarios o fines de semana cortos).
- **Idioma del reporte (`report`):** `title`, `roleLabel`, `language` (`"es"` o `"en"`), `locale` (ej. `"es-ES"`, `"es-MX"`, `"en-US"`), `introSummary`.
- **Canal de Posts de LinkedIn:** pregunta si desea activarlo (opcional, *fail-open*). Si dice que sí, recuérdale que correrá `linkedin-login` una sola vez en su navegador integrado.

### Rama 8 — Síntesis de queries + validación + calibración en vivo

#### Guardrails obligatorios para `search.jobQueries`
- Entre **6 y 10 queries no redundantes** (combinando títulos principales, variantes de idioma y especialidades).
- Usa `f_WT` de forma inteligente:
  - `"2"` = remoto
  - `"3"` = híbrido
  - `"2,3"` = remoto + híbrido
  - Omitir `f_WT` solo cuando el usuario acepte presencial o quiera cubrir mercado local sin filtro.
- Activa `allowPage2: true` de forma **selectiva** (solo en las 2–4 queries con mayor volumen) para mantener el ritmo seguro y evitar `HTTP 429`.

#### Guardrails obligatorios para `search.postQueries`
- **Máximo 2 a 3 queries** compactas (`{ id, label, query }`).
- **Máximo 5 operadores booleanos** (`AND` / `OR` / `NOT`) por query.
- **Menos de 120 caracteres** totales por query.

> [!WARNING]
> **¿Por qué existen estos límites en `postQueries`?**
> LinkedIn Content Search (`/search/results/content/`) **devuelve silenciosamente `"No results found"`** cuando una query booleana supera esa longitud o encadena demasiados operadores/paréntesis anidados. No lanza un error de sintaxis: simplemente deja al radar ciego en el canal de Posts. El validador (`--validate-profile`) rechaza automáticamente cualquier query que supere estos límites.

#### Escritura, validación y prueba en vivo
1. Escribe `<SKILL_DIR>/config/profile.json` respetando **Schema v2** (tomando `<SKILL_DIR>/config/profile.example.json` como referencia estructural; nunca sobrescribas `profile.example.json` con datos reales).
2. Ejecuta:
   ```bash
   node "<SKILL_DIR>/scripts/job-radar.js" --validate-profile
   ```
   Corrige cualquier error (especialmente regex inválidas, `postQueries` largas o emails placeholder) hasta obtener salida `0`.
3. Ofrece ejecutar una **pasada de calibración en vivo** sin efectos secundarios:
   ```bash
   node "<SKILL_DIR>/scripts/job-radar.js" --dry-run
   ```
   Revisa con el usuario la cantidad de ofertas retenidas, descartes y los primeros títulos por clúster para confirmar precisión antes de activar la automatización diaria.
4. Si activó el canal de Posts, ofrece ejecutar `linkedin-login` para dejar lista la sesión y consultar [automation-setup.md](./automation-setup.md) para programar `/automation`.

---

## Referencia exacta de claves Schema v2 (`config/profile.json`)

```text
schemaVersion                                  (number: 2)
candidate.{name, role, location, englishLevel}
delivery.{mode, targetEmail, ccEmail, saveLatestHtml}
report.{title, roleLabel, language, locale, introSummary}
search.{
  defaultLookbackHours,
  jobQueries: [{ q, loc, f_WT?, defaultCluster, allowPage2 }],
  postQueries: [{ id, label, query }]
}
filters.{
  role.{
    includeTitlePatterns[],
    includeTitleContextPairs: [{ primary, context }],
    excludeTitlePatterns[],
    postRolePatterns[],
    postExcludePatterns[],
    postMultidisciplineStripPatterns[],
    postTitleLinePatterns[],
    postTitleFallbackRegex
  },
  seniority.{
    defaultCluster,
    excludeClusters[],
    clusters: [{
      id, label, shortLabel, emoji,
      accentColor, headingColor, badgeBg, badgeColor,
      titlePatterns[], seniorityFieldPatterns[],
      minYears?, maxYears?
    }]
  },
  modality.{ allowed[] },
  location.{
    country, countryFlag, countryPatterns[],
    localLabel, localRegionPatterns[],
    remoteAllowedRegions: [{ id, label, patterns[] }],
    localTeamIndicators[],
    excludedLocationTerms[],
    foreignRestrictionPatterns[],
    allowUnspecifiedModalityInCountry
  },
  languages.{ englishPolicy, flagEnglishPosting, nativeLanguageLabel },
  employment.{ excludeFreelance, allowFreelanceFullTime, excludedCompanies[] }
}
matching.{
  defaultRequirements[],
  defaultStrengthMessage,
  defaultGapMessage,
  englishWarningGapMessage,
  strengths: [{ label, patterns[], message }],
  gaps: [{ label, patterns[], unlessPatterns?, message }],
  extraRequirements: [{ label, patterns[] }]
}
```

---

## Modo Calibración ("Afinar Radar")

Usa este flujo corto cuando el usuario ya tiene `config/profile.json` y vuelve tras 2–3 días señalando ruido concreto (un título colado, una empresa indeseada o un post irrelevante):

1. **Clasifica el ruido reportado:**
   - **Título/rol incorrecto** -> agregar patrón preciso a `filters.role.excludeTitlePatterns` (o ajustar `postExcludePatterns` si vino de un Post).
   - **Empresa o plataforma indeseada** -> agregar a `filters.employment.excludedCompanies`.
   - **Ubicación/modalidad colada** -> ajustar `filters.location.excludedLocationTerms`, `foreignRestrictionPatterns` o `filters.modality.allowed`.
   - **Idioma/nivel inadecuado** -> revisar `filters.languages.englishPolicy`.
   - **Query de Posts ruidosa o vacía** -> ajustar `search.postQueries` respetando estrictamente `<= 3` queries, `<= 5` operadores booleanos y `< 120` caracteres.
2. **Edición quirúrgica:** modifica únicamente las claves afectadas en `<SKILL_DIR>/config/profile.json`, sin reescribir el resto del perfil ni ejecutar el onboarding completo.
3. **Verificación inmediata:**
   ```bash
   node "<SKILL_DIR>/scripts/job-radar.js" --validate-profile
   node "<SKILL_DIR>/scripts/job-radar.js" --dry-run
   ```
4. Confirma al usuario qué regla cambió y cuántas ofertas afectó en la simulación.
