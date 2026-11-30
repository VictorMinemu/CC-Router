# Fase 0 — Spike de identidad y generación de imágenes · Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Responder con evidencia real las preguntas abiertas del diseño del gateway antes de planificar las fases 2–6: si Codex genera y edita imágenes con la suscripción, qué acepta y qué rechaza su backend, qué exige Anthropic a un token OAuth, y cuál es la huella exacta de Claude Code y Codex CLI.

**Architecture:** Código desechable en la rama `spike/codex-imagegen-identity`, que **nunca se fusiona**. Tres scripts: un addon de mitmproxy que captura el tráfico real de los dos CLIs y dos sondas (`tsx`) que lanzan una matriz de peticiones contra Anthropic y contra el backend de Codex con las cuentas ya configuradas en CC-Router. El único entregable que sobrevive es un documento de hallazgos commiteado en `develop`.

**Tech Stack:** mitmproxy (`mitmdump`, ya instalado en `/opt/homebrew/bin`), `tsx`, Node 22, los módulos existentes de cuentas de CC-Router.

**Spec:** `docs/superpowers/specs/2026-11-30-openai-compatible-gateway-design.md`

## Global Constraints

- Spike: sin tests, sin revisión de calidad de código. El rigor está en los datos capturados, no en el código.
- La rama `spike/codex-imagegen-identity` se publica para trazabilidad pero no se fusiona ni se abre PR.
- **Nunca** se commitea un token, refresh token, cookie, `chatgpt-account-id` ni `metadata.user_id` reales. Todo volcado pasa por la función `redact` antes de escribirse a disco; `spike-out/` va en `.gitignore` de la rama.
- Las sondas usan como mucho **una** cuenta de cada proveedor y ≤ 40 peticiones en total por sonda, para no gastar cuota.
- Destinos: `https://api.anthropic.com/v1/messages` y `https://chatgpt.com/backend-api/codex/responses` (el mismo que `src/providers/openai/codex-transport.ts`).

## Review Focus

- Un CLI configurado contra CC-Router (`ANTHROPIC_BASE_URL` en el entorno o en `~/.claude/settings.json`, `base_url` en `~/.codex/config.toml`) no pasa por mitmproxy: la captura sale vacía. La Tarea 1 lo comprueba antes de dar la captura por buena.
- Un token caducado da 401 en toda la matriz y parece "todo rechazado". Las sondas refrescan antes de empezar y abortan si el refresco falla.
- Un 200 del backend de Codex con el stream conteniendo `response.failed` o `error` es un fallo, no un éxito. Las sondas clasifican por el contenido del stream, no solo por el estado HTTP.
- Las respuestas de Anthropic con 200 pero sin cabeceras `anthropic-ratelimit-unified-*` indican facturación por API: se registran como fallo de identidad aunque el contenido sea correcto.
- Volcados con secretos: la función `redact` se aplica a cabeceras y cuerpos, y se verifica con `grep` antes del commit de hallazgos.

---

### Task 1: Captura de la huella real de Claude Code y Codex CLI

**Files:**
- Create: `scripts/spike/capture-addon.py`
- Create: `scripts/spike/run-capture.sh`
- Modify: `.gitignore` (añadir `spike-out/`)
- Output (no commiteado): `spike-out/fingerprints/claude-code.json`, `spike-out/fingerprints/codex.json`

**Interfaces:**
- Produces: dos ficheros JSON con forma `{ "requests": [{ "host", "method", "path", "headers": {nombre: valor-redactado}, "body": objeto-redactado }] }`, consumidos por las Tareas 2, 3 y 4.

- [ ] **Step 1: Crear la rama**

```bash
git switch develop && git pull && git switch -c spike/codex-imagegen-identity
```

- [ ] **Step 2: Escribir `scripts/spike/capture-addon.py`**

Addon de mitmproxy con un hook `request(flow)` que, solo para hosts `api.anthropic.com` y `chatgpt.com`, añade a `spike-out/fingerprints/<cli>.json` (cli tomado de la variable de entorno `SPIKE_CLI`) las cabeceras y el cuerpo JSON. Redacción obligatoria: sustituir por `"<redacted:len=N>"` los valores de `authorization`, `x-api-key`, `cookie`, `chatgpt-account-id`, y en el cuerpo `metadata.user_id`; truncar cada bloque de `system`/`instructions` a sus primeros 300 caracteres más la longitud total (el prefijo es lo que importa).

- [ ] **Step 3: Escribir `scripts/spike/run-capture.sh`**

Arranca `mitmdump -p 8899 -s scripts/spike/capture-addon.py` en segundo plano y ejecuta, con el CA de mitmproxy (`~/.mitmproxy/mitmproxy-ca-cert.pem`) y sin redirecciones a CC-Router:

```bash
SPIKE_CLI=claude-code env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN \
  HTTPS_PROXY=http://127.0.0.1:8899 NODE_EXTRA_CA_CERTS=$CA \
  claude -p "Responde solo: hola" --settings '{"env":{}}'
SPIKE_CLI=codex HTTPS_PROXY=http://127.0.0.1:8899 SSL_CERT_FILE=$CA CODEX_CA_CERTIFICATE=$CA \
  codex exec -c model_provider=openai "Responde solo: hola"
```

Una segunda pasada de Codex con un prompt que fuerce la generación de imagen ("Genera una imagen de un cuadrado rojo") para capturar cómo declara Codex CLI la herramienta `image_generation`.

- [ ] **Step 4: Verificar la captura**

Run: `jq '.requests | length' spike-out/fingerprints/claude-code.json spike-out/fingerprints/codex.json && jq '.requests[0].headers | keys' spike-out/fingerprints/*.json`
Expected: ≥ 1 petición en cada fichero; en Claude Code aparecen `user-agent`, `anthropic-beta`, `anthropic-version`, `x-app`; en Codex aparecen `originator`, `user-agent`, `chatgpt-account-id`. Si un fichero está vacío, el CLI sigue apuntando a CC-Router o no confía en el CA: corregir la configuración y repetir antes de seguir.

- [ ] **Step 5: Verificar la redacción**

Run: `grep -rEc "sk-ant-|eyJ[A-Za-z0-9_-]{20,}" spike-out/fingerprints/`
Expected: `0` en ambos ficheros.

- [ ] **Step 6: Commit (rama spike)**

```bash
git add scripts/spike/capture-addon.py scripts/spike/run-capture.sh .gitignore
git commit -m "spike: capture Claude Code and Codex CLI fingerprints"
```

---

### Task 2: Sonda del backend de Codex (imágenes, instrucciones, parámetros)

**Files:**
- Create: `scripts/spike/codex-probe.ts`
- Create: `scripts/spike/fixtures/red-square.png` (64×64 px) y `scripts/spike/fixtures/mask.png` (misma medida, mitad transparente)
- Output (no commiteado): `spike-out/codex-probe.json`, `spike-out/images/*.png`

**Interfaces:**
- Consumes: `loadOpenAIAccounts()` de `src/config/manager.ts`; `prepareOpenAIAccountForRequest` de `src/providers/openai/token-refresher.ts`; `spike-out/fingerprints/codex.json` (Tarea 1).
- Produces: `spike-out/codex-probe.json` = `Array<{ case: string; status: number; outcome: "ok" | "rejected" | "stream_error"; error?: string; imageSaved?: string; usage?: unknown }>`.

- [ ] **Step 1: Escribir `scripts/spike/codex-probe.ts`**

Toma la primera cuenta habilitada, la prepara (aborta con mensaje si falla). Obtiene `chatgpt-account-id` decodificando el payload del JWT de acceso (claim `https://api.openai.com/auth` → `chatgpt_account_id`) y registra si existe. Cada caso es un cuerpo Responses con `store: false`, `stream: true`, `model` = el modelo por defecto de Codex observado en la captura. Lee el SSE completo y clasifica: `ok` si llega `response.completed`; `stream_error` si llega `response.failed` o `error`; `rejected` si HTTP ≥ 400 (guarda el mensaje). Las imágenes `image_generation_call.result` se decodifican y guardan en `spike-out/images/<case>.png`.

Casos (nombre exacto → qué varía respecto al base: instrucciones `"You are a helpful assistant."`, cabeceras de identidad de la captura, entrada `"Di hola"`):

| case | variación |
|---|---|
| `base_identity` | ninguna |
| `base_no_identity` | solo `authorization`, `content-type`, `accept` (como el transporte actual) |
| `instructions_empty` | `instructions: ""` |
| `instructions_short` | `instructions: "Answer briefly."` |
| `param_temperature` | `temperature: 0.2` |
| `param_top_p` | `top_p: 0.5` |
| `param_max_output_tokens` | `max_output_tokens: 50` |
| `param_parallel_tool_calls` | `parallel_tool_calls: false` + una herramienta función |
| `param_json_schema` | `text.format` json_schema `{ type: object, properties: { saludo: { type: string } }, required: ["saludo"], additionalProperties: false }` |
| `param_reasoning` | `reasoning: { effort: "high" }` + `include: ["reasoning.encrypted_content"]` |
| `reasoning_roundtrip` | segundo turno que reenvía el item de razonamiento cifrado del caso anterior + un `function_call_output` |
| `tool_web_search` | `tools: [{ type: "web_search" }]`, entrada "¿Qué día es hoy?" |
| `input_image_url` | `input_image` con URL https pública de una imagen PNG |
| `input_image_data` | `input_image` con data URL de `red-square.png` |
| `imagegen_generate` | `tools: [{ type: "image_generation" }]`, `tool_choice: { type: "image_generation" }`, entrada "Un cuadrado azul sobre fondo blanco" |
| `imagegen_params` | ídem con `size: "1024x1024"`, `quality: "low"`, `background: "transparent"`, `output_format: "png"` |
| `imagegen_edit` | ídem con `red-square.png` como `input_image` y "Hazlo verde" |
| `imagegen_edit_mask` | ídem + `input_image_mask: { image_url: <data URL de mask.png> }` en la herramienta |
| `imagegen_in_chat` | herramienta `image_generation` sin `tool_choice` forzado, entrada "Explica qué es un cuadrado y dibuja uno" |

- [ ] **Step 2: Ejecutar la sonda**

Run: `npx tsx scripts/spike/codex-probe.ts`
Expected: imprime una tabla `case | status | outcome | error`, escribe `spike-out/codex-probe.json` y al menos `base_identity` es `ok`. Si `base_identity` falla, parar: el problema es la cuenta o la captura, no el backend.

- [ ] **Step 3: Revisar las imágenes**

Abrir `spike-out/images/`. Anotar qué casos `imagegen_*` produjeron imagen y si la edición respeta la imagen de entrada y la máscara.

- [ ] **Step 4: Commit (rama spike)**

```bash
git add scripts/spike/codex-probe.ts scripts/spike/fixtures
git commit -m "spike: probe Codex backend for image generation and parameters"
```

---

### Task 3: Sonda de Anthropic con token OAuth

**Files:**
- Create: `scripts/spike/claude-probe.ts`
- Output (no commiteado): `spike-out/claude-probe.json`

**Interfaces:**
- Consumes: `loadAccounts()` de `src/config/manager.ts`; `needsRefresh`, `refreshAccountToken` de `src/proxy/token-refresher.ts`; `spike-out/fingerprints/claude-code.json`; `scripts/spike/fixtures/red-square.png`.
- Produces: `spike-out/claude-probe.json` = `Array<{ case: string; model: string; status: number; outcome: "ok" | "rejected"; unifiedHeaders: boolean; error?: string }>`.

- [ ] **Step 1: Escribir `scripts/spike/claude-probe.ts`**

Toma la primera cuenta habilitada y la refresca si hace falta (aborta si falla). Peticiones sin streaming a `/v1/messages`, `max_tokens: 64`. `unifiedHeaders` = existe alguna cabecera que empiece por `anthropic-ratelimit-unified-`. "Identidad" = cabeceras capturadas (sin `authorization`, que se sustituye por el token) y primer bloque de `system` igual al prefijo capturado.

| case | variación | modelos |
|---|---|---|
| `identity_full` | identidad completa | haiku, sonnet, opus del descubrimiento |
| `minimal_oauth_beta` | solo `authorization`, `anthropic-version`, `anthropic-beta: oauth-2025-04-20` | ídem |
| `headers_no_prefix` | cabeceras de identidad sin el prefijo de sistema | ídem |
| `prefix_plus_client_system` | prefijo + segundo bloque `system` "Eres un asistente de correos." | sonnet |
| `image_base64` | bloque `image` base64 de `red-square.png` | sonnet |
| `image_url` | bloque `image` con fuente `url` | sonnet |
| `tool_web_search` | herramienta de búsqueda web de Anthropic | sonnet |
| `thinking_tool_roundtrip_signed` | turno 1 con `thinking` + herramienta; turno 2 reenvía thinking firmado + `tool_result` | sonnet |
| `thinking_tool_roundtrip_unsigned` | turno 2 sin el bloque de thinking | sonnet |
| `forced_tool_json` | `tool_choice: { type: "tool", name: "responder" }` con esquema `{ saludo: string }` | sonnet |

- [ ] **Step 2: Ejecutar la sonda**

Run: `npx tsx scripts/spike/claude-probe.ts`
Expected: tabla `case | model | status | outcome | unified`, `spike-out/claude-probe.json` escrito, `identity_full` `ok` con `unified: true` en sonnet. Si no, parar y revisar la captura.

- [ ] **Step 3: Commit (rama spike)**

```bash
git add scripts/spike/claude-probe.ts
git commit -m "spike: probe Anthropic OAuth requirements"
git push -u origin spike/codex-imagegen-identity
```

---

### Task 4: Documento de hallazgos y decisión

**Files:**
- Create (en `develop`): `docs/superpowers/spikes/2026-11-30-gateway-spike-findings.md`

**Interfaces:**
- Consumes: `spike-out/fingerprints/*.json`, `spike-out/codex-probe.json`, `spike-out/claude-probe.json`.
- Produces: el documento que leen los planes de las fases 2–6. Sus secciones son la fuente de los valores que esos planes fijan.

- [ ] **Step 1: Escribir el documento con estas secciones exactas**

1. **Veredicto** — una línea por pregunta, sí/no con el caso que lo prueba:
   generación de imágenes vía Codex · edición · máscara · imágenes en el chat sin forzar herramienta · instrucciones cortas aceptadas (confirma la opción 2 del diseño) · prefijo de sistema obligatorio en Claude y para qué modelos · cabeceras unificadas presentes con identidad completa y ausentes sin ella · reenvío de razonamiento necesario (Claude y Codex).
2. **Huella de Claude Code** — nombres de cabecera, valores no secretos (user-agent, versión, lista de betas, `x-app`), texto exacto del prefijo de sistema, forma (no valor) de `metadata.user_id`.
3. **Huella de Codex CLI** — nombres de cabecera, `originator`, user-agent, `OpenAI-Beta`, forma de `session_id`, de dónde sale `chatgpt-account-id`, cómo declara la herramienta `image_generation`, modelo por defecto.
4. **Matriz de parámetros de Codex** — tabla `parámetro | aceptado/rechazado | mensaje de error`, que sustituye a la columna Codex "ignorado si el backend lo rechaza" del diseño.
5. **Matriz de Anthropic** — misma forma para los casos de la Tarea 3.
6. **Impacto en el diseño** — cada fila del diseño que el spike cambia y cómo. Si la generación de imágenes no es viable, se dice aquí y se para antes de planificar la fase 5.

- [ ] **Step 2: Verificar que no hay secretos**

Run: `grep -nE "sk-ant-|eyJ[A-Za-z0-9_-]{20,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}" docs/superpowers/spikes/2026-11-30-gateway-spike-findings.md`
Expected: sin coincidencias, salvo el `client_id` público de Claude Code si aparece (revisar a mano).

- [ ] **Step 3: Commit en `develop`**

```bash
git switch develop
git add docs/superpowers/spikes/2026-11-30-gateway-spike-findings.md
git commit -m "docs: findings from gateway identity and image generation spike"
git push origin develop
```

- [ ] **Step 4: Presentar el veredicto al propietario**

Resumir la sección 1 y la 6. Si algo contradice el diseño aprobado (imágenes no viables, instrucciones cortas rechazadas), es una decisión del propietario antes de seguir.

## Después de este plan

Con los hallazgos en `develop`: ejecutar el plan ya escrito de la fase 1 (`2026-08-31-keys-quota-store.md`) y escribir el de la fase 2 (identidad), que incluye la migración 2 con la columna `client_kind` (`cli` | `service`) en `api_keys`.
