# Hallazgos del spike de identidad y generación de imágenes

Fecha: 2026-11-30
Rama del código: `spike/codex-imagegen-identity` (desechable, no se fusiona)
Plan: `docs/superpowers/plans/2026-11-30-gateway-phase0-spike.md`
Diseño: `docs/superpowers/specs/2026-11-30-openai-compatible-gateway-design.md`

Entorno probado: Claude Code `claude-cli/2.1.332`, Codex `codex_exec/0.172.0`, macOS
arm64, Node 24. Tokens leídos (sin refrescar) del Llavero de Claude Code y de
`~/.codex/auth.json`. Ninguna cuenta local de CC-Router estaba viva.

## 1. Veredicto

| Pregunta | Resultado | Prueba |
|---|---|---|
| Generar imágenes vía Codex | **Sí** | `imagegen_tool_generate`, `images_endpoint_generate` |
| Editar imágenes vía Codex | **Sí** | `imagegen_tool_edit`, `images_endpoint_edit_json` (cuadrado rojo→verde, correcto) |
| Edición con máscara | **No útil** | `imagegen_tool_edit_mask` e `..._mask_json` aceptan la máscara pero el resultado es idéntico al de sin máscara; la máscara se ignora |
| Imágenes dentro del chat sin forzar herramienta | **Sí** | `imagegen_in_chat`: salen `message` + `image_generation_call` + `message` |
| Instrucciones cortas aceptadas por Codex (opción 2 del diseño) | **Sí** | `instructions_empty` e `instructions_short` → 200. **Confirma la opción 2.** |
| Prefijo de sistema obligatorio en Claude | **Sí, MANDATORIO** | sin system → 429 siempre; con system → 200 siempre (ver §5) |
| Cabeceras unificadas (facturación a la suscripción) | Presentes solo con el prefijo; ausentes sin él | todos los casos `identity_*` → `unified=true(allowed)` |
| Reenvío de razonamiento necesario (Claude) | **No reproducido** | el turno 1 no emitió bloques de thinking; firmado y sin firmar dieron 200 |
| Reenvío de razonamiento necesario (Codex) | **No reproducido** | el modelo devolvió 0 items de razonamiento cifrado |

**Resumen:** el objetivo de generación de imágenes es viable. Dos hallazgos
obligan a cambiar el diseño (§6): el prefijo de sistema de Claude es la clave
de facturación, no un detalle inocuo, y la emulación de `json_schema` en Claude
mediante herramienta forzada **no funciona** en suscripción.

## 2. Huella de Claude Code (captura real, entorno limpio)

- `User-Agent: claude-cli/2.1.332 (external, sdk-cli)` con `claude -p`
  (modo no-SDK/no-interactivo). El sufijo (`sdk-cli`, `t3-code`, `cli`) depende
  del punto de entrada; CC-Router debe fijar uno estable.
- Cabeceras: `anthropic-version: 2023-06-01`; `anthropic-beta` con una lista
  larga encabezada por `claude-code-20250219,oauth-2025-04-20,…`; `x-app: cli`;
  `anthropic-dangerous-direct-browser-access: true`; varias `x-stainless-*`
  (SDK JS) y `x-claude-code-*`.
- `system[0]` = bloque `x-anthropic-billing-header: cc_version=…; cc_entrypoint=…;
  cch=<5 hex>; …` (**NO obligatorio**, ver §5).
- `system[1]` = `"You are a Claude agent, built on Anthropic's Claude Agent SDK."`
  (**este es el bloque que habilita la facturación a la suscripción**).
- `metadata.user_id`: cadena larga opaca, estable por cuenta (redactada).
- El cuerpo trae además `thinking`, `output_config.effort`, `context_management`,
  `thread`, `data_flow` — específicos del cliente, no de la identidad.

## 3. Huella de Codex CLI (captura real, entorno limpio)

- `user-agent: codex_exec/0.172.0 (Mac OS 27.0.0; arm64) dumb (codex_exec; 0.172.0)`,
  `originator: codex_exec`, `version: 0.172.0`.
- `chatgpt-account-id`: 36 chars; disponible en `~/.codex/auth.json` (`tokens.account_id`)
  y también en el claim `https://api.openai.com/auth`.`chatgpt_account_id` del JWT.
- **Transporte de chat: WebSocket**, no SSE. `/backend-api/codex/responses` se
  abre como WebSocket (`openai-beta: responses_websockets=2026-02-06`,
  `Upgrade: websocket`). El transporte actual de CC-Router usa POST+SSE sobre el
  mismo path; **funciona igual** (las sondas usaron POST+SSE y dieron 200), así
  que el WS es opcional, no obligatorio.
- Modelo por defecto observado: `gpt-6.2-astra` (vía `x-codex-routing-hint` y
  `x-codex-turn-metadata`). El modelo por defecto del proxy debe ser configurable.
- **Generación de imágenes**: Codex CLI usa un endpoint dedicado,
  `POST /backend-api/codex/images/generations`, con cuerpo
  `{ prompt, model: "gpt-image-2", size, quality, background }`. No usa la
  herramienta `image_generation` de Responses (aunque esa también funciona).

## 4. Matriz de parámetros de Codex (`/backend-api/codex/responses`)

| Caso | Resultado | Nota |
|---|---|---|
| identidad completa / sin identidad | ok / ok | el backend **no** exige cabeceras de identidad |
| instructions `""` / cortas | ok / ok | confirma opción 2 |
| `temperature` | **400** | `Unsupported parameter: temperature` |
| `top_p` | **400** | `Unsupported parameter: top_p` |
| `max_output_tokens` | ok | aceptado (el transporte actual lo elimina sin necesidad) |
| `parallel_tool_calls:false` + tool | ok | emite `function_call` |
| `text.format` json_schema | ok | **json_schema nativo funciona en Codex** |
| `reasoning.effort:high` + `include` encrypted | ok | pero devolvió 0 items de razonamiento |
| `web_search` | ok | `web_search_call` + `message` |
| `input_image` url / data | ok / ok | entrada de imágenes correcta |

### Imágenes por `/backend-api/codex/images/{generations,edits}`

- Respuesta JSON: `{ created, background, data:[{ b64_json, generation_id }],
  output_format, quality, safety_identifier, size, usage }`.
- `usage` desglosa `input_tokens_details.{image_tokens,text_tokens}` y
  `output_tokens_details.image_tokens` — sirve para contabilizar la cuota real.
- `edits` acepta `images:[{ image_url }]` (data URL) y edita correctamente.
- **`n` se ignora** (siempre 1 imagen). **`output_format` se ignora** (siempre
  PNG) y además, cuando se envía, **rompe `size`** (devuelve 1536x1024 en vez de
  lo pedido). `size` solo, sin `output_format`, se respeta (probado 1024x1536).
- `mask` se acepta pero no tiene efecto visible.

## 5. Matriz de Anthropic (`/v1/messages`, token OAuth de suscripción)

| Caso | Resultado | unified | Nota |
|---|---|---|---|
| identidad completa (sonnet/haiku/opus) | 200 | sí | facturado a la suscripción |
| solo `oauth` beta, sin system | **429** | no | `rate_limit_error` en los 3 modelos |
| cabeceras completas, sin system | **429** | no | lo que falta es el system, no las cabeceras |
| solo la línea SDK como system (sin billing block) | 200 | sí | **la línea SDK basta** |
| cabeceras mínimas + system de identidad | 200 | sí | **las cabeceras no deciden la facturación** |
| prefijo + system del cliente | 200 | sí | se puede añadir el system del servicio detrás |
| imagen base64 / url | 200 / 200 | sí | entrada de imágenes correcta, ambas fuentes |
| web_search | 200 | sí | emite thinking + server_tool_use + resultados |
| `tool_choice:{type:"tool"}` o `{type:"any"}` | **400** | no | `not supported for this model` (sonnet y opus) |
| `tool_choice:auto` / `none` / sin especificar | 200 | sí | solo estos modos se aceptan |
| thinking+tool, reenvío firmado / sin firmar | 200 / 200 | sí | inconcluso: el turno 1 no emitió thinking |

Confirmación aparte (3 rondas alternando): sin system → 429 siempre; con system
→ 200 siempre. No es rate limiting transitorio; es la forma de la petición.

## 6. Impacto en el diseño

1. **Prefijo de sistema de Claude = clave de facturación (CRÍTICO).** El diseño
   decía que el prefijo es "una sola línea y no cambia el comportamiento". Es
   correcto que es una línea, pero es **obligatoria**: sin un bloque `system`
   que empiece por `"You are a Claude agent, built on Anthropic's Claude Agent
   SDK."`, Anthropic responde 429 y no factura a la suscripción. La fase 2
   (identidad) debe anteponer esta línea a **toda** petición a Claude
   (incluidas las de `/v1/chat/completions` y `/v1/messages` con key `service`),
   antes del system del cliente. El `x-anthropic-billing-header` no es necesario.
   La verificación de cabeceras unificadas pasa a ser la prueba de que el
   prefijo está bien puesto.

2. **`json_schema`/`json_object` en Claude NO se puede emular con herramienta
   forzada (CRÍTICO).** `tool_choice` forzado da 400 en suscripción. La fila
   correspondiente de la matriz del diseño cambia: la emulación será
   `tool_choice:auto` con una única herramienta cuyo esquema es el pedido, más
   una instrucción fuerte de usarla, y validación + un reintento si el modelo
   no la invoca; si aun así no cumple, error 422. La fase 3 planifica esto.
   (En Codex `json_schema` es nativo vía `text.format`, sin cambios.)

3. **`temperature` y `top_p` hacia Codex → 400.** Pasan de "ignorado si el
   backend lo rechaza" a **siempre ignorados y declarados** en
   `x-cc-router-ignored-params` (nunca reenviados). `max_output_tokens` sí se
   acepta: el transporte actual lo elimina innecesariamente; el gateway puede
   conservarlo.

4. **Generación de imágenes: usar el endpoint dedicado, no la herramienta.**
   La fase 5 llamará a `/backend-api/codex/images/{generations,edits}` con
   `gpt-image-2`. Consecuencias para la compatibilidad OpenAI:
   - `n>1` debe emularse con N llamadas en paralelo (el backend ignora `n`).
   - `response_format` y el formato de salida: el backend solo da PNG base64;
     `b64_json` es directo; `url` → 400 (no alojamos ficheros). No enviar
     `output_format` al backend (rompe `size`); si el cliente pide otro formato,
     convertir en el gateway tras recibir el PNG.
   - La edición con máscara no es fiable: documentar que `mask` se acepta pero
     puede no aplicarse, o rechazarla con 400 para no prometer algo que falla.
   - Contabilidad: usar `usage.output_tokens_details.image_tokens` real en vez
     de una cifra fija; mantener la cifra fija solo como reserva.

5. **Transporte de Codex.** El POST+SSE actual sigue siendo válido (las sondas
   lo usaron con 200). El WebSocket que usa Codex 0.172 es una optimización
   opcional; no es necesario para la paridad funcional. Sin cambios en el plan.

6. **Caché de razonamiento (fase 3/4).** No se pudo reproducir que Anthropic o
   Codex exijan reenviar el razonamiento firmado/cifrado (los modelos no
   emitieron items de razonamiento en las pruebas). La caché del diseño sigue
   siendo una cobertura segura, pero no está probado que sea obligatoria: la
   fase 3/4 puede empezar sin ella y añadirla si aparece el rechazo, en vez de
   construirla por adelantado.

Ningún hallazgo invalida el diseño aprobado. Procede ejecutar la fase 1
(`2026-08-31-keys-quota-store.md`) y planificar la fase 2 con el prefijo de
Claude como requisito duro.
