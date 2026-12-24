---
name: linkedin-login
description: >-
  Verifica, inicia de forma asistida y renueva la sesión de LinkedIn en el
  navegador integrado de Antigravity utilizando el subagente browser. Úsalo
  cuando el usuario pida iniciar sesión en LinkedIn, comprobar si su sesión
  sigue activa, resolver un cierre de sesión o renovar el acceso luego de que
  linkedin-search-job reporte paused_for_login.
---

# LinkedIn Login Skill

Prepara y verifica una sesión persistente de LinkedIn en el navegador integrado de Antigravity para que `linkedin-search-job` pueda consultar publicaciones (Posts) orgánicas en modo solo lectura. Funciona para cualquier perfil profesional, país e idioma.

## Reglas de seguridad y autenticación

1. **Nunca pidas ni almacenes credenciales:** No solicites contraseñas, códigos 2FA ni cookies (`li_at`) en el chat, ni los guardes en archivos del disco.
2. **Cero evasión:** No intentes autocompletar formularios de login, resolver CAPTCHAs ni evadir pantallas de verificación (`/checkpoint/`).
3. **Sesión persistente:** El navegador integrado de Antigravity conserva las cookies entre ejecuciones; una vez completado el login manual, el acceso queda disponible para futuras búsquedas.
4. **Solo lectura:** Esta skill únicamente comprueba el estado de la sesión y abre el acceso; no realiza publicaciones, mensajes, likes ni cambios en el perfil.

## Flujo paso a paso

### 1. Lanzar o reutilizar el subagente `browser`
- Si ya existe un subagente `browser` abierto en `https://www.linkedin.com` en la conversación actual, reutilízalo con `send_message` usando su `conversationId`.
- Si no existe, invoca `invoke_subagent` con:
  - **`TypeName`**: `"browser"`
  - **`Model`**: `"flash"` (por defecto, salvo que el usuario indique otro)
  - **`Role`**: `"LinkedIn Session Manager"`
  - **`Prompt`**:
    1. Navegar a `https://www.linkedin.com/feed/`.
    2. Comprobar el estado de autenticación:
       - **Si la sesión está activa** (se ve el feed o la barra de navegación autenticada, sin redirección a `/login`, `/uas/login`, `/authwall` ni `/checkpoint/`): detenerse y devolver `SESSION_ACTIVE` indicando el nombre del perfil visible si aparece.
       - **Si redirige a login, authwall, 2FA, checkpoint o CAPTCHA**: detenerse inmediatamente sin intentar interactuar ni evadirlo y devolver `PAUSED_FOR_LOGIN` con un motivo breve.

### 2. Inicio de sesión asistido (si devuelve `PAUSED_FOR_LOGIN`)
1. **No cierres ni mates al subagente** (`manage_subagents`). Consérvalo en espera con su `conversationId`.
2. Pide al usuario que complete el inicio de sesión (y verificación/2FA si LinkedIn lo solicita) directamente en el panel del navegador abierto en Antigravity y te avise cuando ya vea su feed.
3. Cuando el usuario confirme, reanuda **el mismo subagente** en la misma pestaña mediante `send_message` pidiéndole volver a verificar `https://www.linkedin.com/feed/`.

### 3. Validación y cierre
1. Verifica siempre el resultado reportado por el subagente contra el mensaje de sistema `BROWSER_HOST_FACTS` (`visited_origins` incluye `https://www.linkedin.com`, `blocked_origins`).
2. Deja el subagente inactivo al terminar (no lo mates; no consume tokens mientras espera).
3. Informa al usuario si la sesión quedó `SESSION_ACTIVE` y lista para ejecutar `linkedin-search-job`, o qué bloqueo sigue pendiente (por ejemplo, verificación manual de seguridad).
