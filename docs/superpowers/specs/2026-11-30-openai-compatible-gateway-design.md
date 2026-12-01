# Gateway compatible con OpenAI (estilo OpenRouter)

Fecha: 2026-11-30
Estado: pendiente de aprobación del propietario
Rama base: `develop`
Relación: reutiliza el sistema de keys con cuota de
`2026-08-31-keys-quotas-web-panel-design.md` (fase 1, plan
`docs/superpowers/plans/2026-08-31-keys-quota-store.md`). El panel web de esa
spec queda aplazado; no forma parte de este documento.

## Intención

Que cualquier servicio interno que hable el formato de la API de OpenAI pueda
usar las suscripciones de Claude Max y ChatGPT conectadas a CC-Router, eligiendo
el destino solo con el campo `model`, igual que se hace con OpenRouter. Cada
servicio recibe su propia key, con cuota y revocable.

Hoy CC-Router solo entiende `/v1/messages` (formato Anthropic) y `/v1/responses`
(formato Responses, y solo hacia Codex: con un modelo de Claude devuelve 501,
`src/proxy/responses-server.ts`). El formato que habla casi todo el ecosistema,
`/v1/chat/completions`, no existe. Además, los traductores actuales descartan
las imágenes (`src/protocol/openai-to-anthropic.ts` solo copia texto).

## Para quién

Solo servicios internos del propietario. Un único administrador, una key por
servicio. Sin usuarios externos, sin multi-tenancy, sin aislamiento entre
clientes más allá de la cuota por key.

## Objetivos

1. `POST /v1/chat/completions` con compatibilidad completa con el SDK oficial
   `openai` (Node y Python), hacia Claude y hacia Codex, con y sin streaming.
2. Entrada de imágenes en el chat (`image_url` con URL http(s) o `data:` base64),
   hacia ambos proveedores.
3. Generación de imágenes con la suscripción de ChatGPT, emulada a través de
   Codex: `POST /v1/images/generations`, `POST /v1/images/edits` y salida de
   imágenes dentro del chat (`modalities: ["image", "text"]`, formato OpenRouter).
4. `GET /v1/models` en formato OpenAI con ids estilo OpenRouter
   (`anthropic/claude-sonnet-4-5`, `openai/gpt-5`, …).
5. Toda petición que sale hacia un proveedor lleva la identidad del cliente
   oficial: Claude Code hacia Anthropic, Codex CLI hacia ChatGPT, sea cual sea el
   cliente que la originó.
6. Lo que un proveedor no soporta de forma nativa se emula cuando es posible; si
   no, se rechaza con un error explícito en formato OpenAI.

## No objetivos

- Embeddings, audio (TTS/STT), moderaciones, fine-tuning, Assistants, Batch,
  Realtime y `/v1/completions` heredado. Responden 404 con error en formato
  OpenAI (`type: "unsupported_endpoint"`). Ninguna suscripción los ofrece.
- Panel web (aplazado, spec anterior).
- Acceso para terceros externos.

## Anti-objetivos (fracaso aunque "funcione")

- **Descartar contenido en silencio.** Una imagen, una herramienta o un parámetro
  que se pierde sin avisar es peor que un 400. Todo parámetro ignorado se
  declara en la cabecera de respuesta `x-cc-router-ignored-params`.
- **Una petición que sale sin la identidad del cliente oficial.** Es el camino a
  que se facture como API o a que se marque la cuenta.
- **Un servicio que agota todas las cuentas.** La cuota por key lo impide.
- **Romper lo que ya funciona:** `/v1/messages`, `/v1/responses`, el
  `proxySecret` heredado y el uso actual desde Claude Code y Codex.

## Restricciones

- Node `>=22.5` (`node:sqlite`, ya adelantado en el plan de la fase 1). Express,
  TypeScript, Vitest, como el resto del repo.
- El endpoint de Codex (`chatgpt.com/backend-api/codex/responses`) es privado y
  puede cambiar sin aviso. Siempre en streaming, `store: false` y con
  `instructions` obligatorias (`src/providers/openai/codex-transport.ts`).
- Los tokens OAuth de Claude exigen el beta `oauth-2025-04-20` y el prefijo de
  sistema de Claude Code para modelos Sonnet/Opus.
- La facturación por suscripción en Anthropic es verificable: las respuestas
  imputadas a la suscripción traen `anthropic-ratelimit-unified-*`
  (`extractRateLimits`, `src/proxy/server.ts`).
- Riesgo aceptado por el propietario: usar las suscripciones desde clientes que
  no son los oficiales puede incumplir los términos de Anthropic y de OpenAI.

## Enfoques considerados

**A. Gateway nativo dentro de CC-Router (elegido).** Nuevas rutas en el proxy y
traductores directos de Chat Completions a cada formato de destino (Messages de
Anthropic, Responses de Codex) y de vuelta. Una sola traducción por petición,
identidad emulada en un único punto, todo en TypeScript con tests. Coste: hay
que escribir los traductores, en especial el de streaming con herramientas.

**B. LiteLLM delante (descartado).** Daba la API de OpenAI, keys y panel sin
trabajo, pero hacia Codex habría dos traducciones encadenadas (OpenAI →
Anthropic → Responses) con un traductor intermedio que hoy pierde las imágenes;
la generación de imágenes vía Codex habría que hacerla igualmente en CC-Router,
y obliga a Python y Docker. No sirve al objetivo de compatibilidad total.

Elegido por el propietario: **A**.

## Diseño

### Mapa de módulos

```
src/gateway/
  chat-route.ts            POST /v1/chat/completions
  images-route.ts          POST /v1/images/generations, /v1/images/edits
  models-route.ts          GET  /v1/models (sustituye a la actual en formato OpenAI)
  errors.ts                errores en formato OpenAI, mapeo de estados upstream
  ignored-params.ts        registro de parámetros ignorados → cabecera
src/protocol/chat/
  chat-types.ts            tipos de Chat Completions (petición, respuesta, chunks)
  chat-to-anthropic.ts     petición → Messages
  anthropic-to-chat.ts     respuesta y stream de Messages → Chat Completions
  chat-to-responses.ts     petición → Responses (Codex)
  responses-to-chat.ts     respuesta y stream de Responses → Chat Completions
  images.ts                normalización de image_url (http/data) para cada destino
src/identity/
  claude-code.ts           cabeceras y cuerpo de Claude Code
  codex.ts                 cabeceras y cuerpo de Codex CLI
  profile-store.ts         perfil de identidad aprendido + valores de reserva
```

Los traductores son funciones puras, sin red, para poder probarlos con
fixtures. Las rutas reutilizan los pools de cuentas existentes (`TokenPool`
para Anthropic, `OpenAIAccountPool` para Codex) y sus refrescos de token.

### Nombres de modelo

Se mantiene `parseModelRef` (`src/protocol/model-ref.ts`): `anthropic/<modelo>`
→ Claude, `openai/<modelo>` → Codex, alias configurables y nombres sin prefijo
→ Claude. Los modelos desconocidos se tratan como se describe en "Nombres de
modelo desconocidos". `/v1/models` lista los modelos
habilitados de ambos proveedores con el prefijo y `owned_by` = proveedor.

### Matriz de compatibilidad de Chat Completions

| Parámetro / función | Claude (Messages) | Codex (Responses) |
|---|---|---|
| `messages` system / developer | `system` (tras el prefijo de identidad) | `instructions` |
| user / assistant / tool | nativo | nativo (`function_call_output`) |
| texto + `image_url` (http o data) | bloque `image` (`url` o `base64`) | `input_image` |
| `tools`, `tool_choice` (auto/none/required/función) | nativo | nativo |
| `parallel_tool_calls: false` | `disable_parallel_tool_use` | nativo |
| `stream`, `stream_options.include_usage` | traducción SSE | traducción SSE |
| `max_tokens` / `max_completion_tokens` | `max_tokens` (por defecto el máximo del modelo) | ignorado (el backend lo rechaza) |
| `temperature`, `top_p`, `stop` | nativo | **ignorados y declarados** (`temperature`/`top_p` → 400 en Codex, spike §4) |
| `response_format: json_object` | emulado: instrucción + validación | `text.format` |
| `response_format: json_schema` | emulado: herramienta única + `tool_choice:auto` + instrucción + validación/reintento (tool_choice forzado da 400 en suscripción, spike §6) | `text.format` json_schema (nativo) |
| `reasoning_effort` | `thinking` con presupuesto por nivel | `reasoning.effort` |
| `n > 1` | emulado: n peticiones en paralelo, `choices` combinados | ídem |
| `web_search_options` | herramienta de búsqueda web de Anthropic | herramienta `web_search` |
| `modalities: ["image"]` | 400 (Claude no genera imágenes) | herramienta `image_generation` |
| `seed`, `user`, `presence_penalty`, `frequency_penalty`, `prediction`, `metadata`, `store` | ignorados y declarados | ignorados y declarados |
| `logprobs`, `top_logprobs`, `logit_bias`, `audio`, `modalities: ["audio"]` | 400 | 400 |

"Ignorados y declarados" significa que la petición sigue adelante y el nombre
del parámetro aparece en `x-cc-router-ignored-params`. Los mapeos de
`reasoning_effort` a presupuesto de thinking y la lista exacta de lo que el
backend de Codex rechaza los fija el constructor con pruebas reales.

La respuesta reproduce el formato OpenAI completo: `id` `chatcmpl-…`,
`object`, `created`, `model` (el id público pedido), `choices` con
`finish_reason` mapeado (`end_turn`→`stop`, `max_tokens`→`length`,
`tool_use`→`tool_calls`, rechazo→`content_filter`), `usage` con
`prompt_tokens`, `completion_tokens` y `prompt_tokens_details.cached_tokens`.
En streaming, los deltas de herramientas usan `index` estable por llamada y la
última trama antes de `[DONE]` lleva `usage` si se pidió.

### Razonamiento entre turnos de herramientas

Los clientes OpenAI estándar no devuelven el razonamiento de turnos
anteriores. Sin embargo, Anthropic exige reenviar los bloques de thinking firmados
cuando hay `thinking` y resultados de herramientas, y Codex con
`store: false` necesita reenviar los items de razonamiento cifrados. Para que
`reasoning_effort` + `tools` funcione sin que el cliente haga nada:

- Caché en memoria (LRU, TTL de 1 h, tope configurable) que guarda, por cada
  `tool_call_id` emitido, los bloques de thinking firmados (Claude) o los items
  de razonamiento cifrados (Codex) del turno que lo produjo, junto con la key
  que lo pidió.
- Al recibir un turno con `role: "tool"`, el traductor reinyecta lo que haya en
  caché para esos `tool_call_id`, solo si coincide la key.
- Si no está en caché (reinicio, TTL vencido), ese turno sale sin thinking y
  se declara en `x-cc-router-ignored-params` (`reasoning_effort`). Nunca 400.

### Nombres de modelo desconocidos

No se valida contra el descubrimiento antes de llamar. El nombre se resuelve
con `parseModelRef` y los alias (los ids sin fecha como `claude-sonnet-4-5`
se aceptan) y se envía al proveedor. Si el proveedor responde que el modelo no
existe, el gateway devuelve 404 `model_not_found`. Así un fallo del
descubrimiento nunca bloquea peticiones. Esto sustituye la validación previa
descrita en "Nombres de modelo".

### Imágenes de entrada

`images.ts` normaliza cada `image_url`. Hacia Claude, URL http(s) → fuente
`url`; `data:` → fuente `base64` con su media type; se rechazan con 400 los
formatos que Claude no admite (fuera de jpeg/png/gif/webp). Hacia Codex, se pasa
como `input_image` con la URL o la data URL tal cual. `detail` se respeta en
Codex y se ignora (declarado) en Claude. Límite de cuerpo de las rutas nuevas:
50 MB.

### Generación de imágenes vía Codex

Viable: Codex CLI genera imágenes con `gpt-image-2` contra el plan de ChatGPT,
mediante la herramienta `image_generation` de Responses sobre el mismo endpoint
privado. Confirmar con un spike antes de construir (fase 0).

- `/v1/images/generations`: se construye una petición Responses con el prompt
  como entrada, `tools: [{ type: "image_generation", size, quality,
  background, output_format, … }]` y `tool_choice` forzando la herramienta. El
  resultado `image_generation_call` (base64) se devuelve como `data[].b64_json`.
  Se usa el endpoint dedicado `/backend-api/codex/images/generations` con
  `gpt-image-2` (spike §6), no la herramienta Responses. `n > 1` se emula con
  peticiones en paralelo (el backend ignora `n`). `response_format: "url"` →
  400 (solo base64; no se alojan ficheros). No se envía `output_format` al
  backend (rompe `size`): la conversión de formato se hace en el gateway. La
  contabilidad usa `usage.output_tokens_details.image_tokens` real.
- `/v1/images/edits` (multipart, como OpenAI): imágenes de entrada como
  `input_image`, máscara como `input_image_mask` si el spike confirma que el
  backend la acepta; si no, la máscara se rechaza con 400.
- Chat con `modalities` que incluya `"image"` y modelo `openai/…`: se añade la
  herramienta `image_generation` y las imágenes se devuelven en
  `choices[].message.images[]` como `{ type: "image_url", image_url: { url:
  "data:image/png;base64,…" } }` (formato OpenRouter); en streaming, en
  `delta.images`.
- El modelo de chat que orquesta la herramienta en las rutas `/v1/images/*` es
  configurable (`imageGeneration.hostModel`); por defecto el modelo OpenAI por
  defecto de la configuración.

### Identidad emulada

Un único punto de salida por proveedor aplica la identidad justo antes del
`fetch`/proxy, en todas las rutas, nuevas y existentes.

**Quién es un CLI real.** Las keys de la fase 1 ganan una columna `client_kind`:
`cli` (la usa el propio Claude Code o Codex CLI del propietario) o `service`
(por defecto). El `proxySecret` heredado cuenta como `cli`. Esto cambia el
esquema de `api_keys` del plan de la fase 1 (una columna y su migración).
- Peticiones `cli`: se conserva la identidad que trae el propio CLI y solo se
  sustituye la credencial. Son la única fuente de la que aprende el perfil.
- Peticiones `service`: se descarta la identidad del cliente y se aplica el
  perfil. Nunca alimentan el perfil.

**Corrección del comportamiento actual hacia Codex.** Hoy `codex-transport.ts`
solo envía `authorization`, `content-type` y `accept`, así que incluso el
tráfico de Codex CLI real sale sin su identidad. Con este diseño, el tráfico
`cli` reenvía las cabeceras de identidad del CLI y el tráfico `service` usa el
perfil. Es un cambio de comportamiento deliberado, no una regresión: acerca la
salida actual a la del cliente oficial.

**Modo LiteLLM.** Las rutas nuevas hablan siempre directamente con
`api.anthropic.com` y con el backend de Codex, aunque el proxy esté configurado
con `LITELLM_URL`. Ese modo sigue aplicándose solo al passthrough heredado de
`/v1/messages`. La verificación de facturación solo se evalúa en las
respuestas directas de Anthropic.

**Qué puede llevar el cuerpo.** La huella de identidad son las cabeceras y el
prefijo de sistema/instrucciones. El contenido del cuerpo puede usar
cualquier función que el CLI oficial también usa: imágenes, herramientas,
búsqueda web, thinking. Los betas de `anthropic-beta` necesarios para una
función se añaden al conjunto del perfil, nunca se sustituye.

**Prefijo de sistema de Claude = clave de facturación (spike §6).** Toda
petición a Claude debe llevar un bloque `system` cuyo primer elemento sea la
línea del agente de Claude Code; sin ella Anthropic responde 429 y no factura
a la suscripción. Es obligatoria, no opcional, y va antes del system del
cliente. Las cabeceras no deciden la facturación; el prefijo sí.

- **Claude Code.** Cabeceras `user-agent`, `x-app`, `anthropic-version`,
  `anthropic-beta` (incluye `claude-code-…` y `oauth-2025-04-20`) y
  `anthropic-dangerous-direct-browser-access`; `x-claude-code-session-id`
  estable por key; cuerpo con el primer bloque de `system` igual al prefijo de
  Claude Code, seguido del system del cliente; `metadata.user_id` con el
  formato de Claude Code, estable por cuenta. Se eliminan cabeceras del cliente
  que delaten otra identidad (`x-stainless-*` ajenas, `user-agent`, `openai-*`).
- **Codex CLI.** Cabeceras `originator`, `user-agent`, `version`,
  `chatgpt-account-id` (de la cuenta), `OpenAI-Beta`, `session_id` estable por
  key. **La identidad de Codex va solo en las cabeceras** (decisión del
  propietario): `instructions` son las del cliente (mensajes system/developer)
  tal cual, o una línea neutra si no envía ninguna. No se antepone el prompt
  de Codex CLI, para no sesgar la salida hacia un agente de programación. El
  spike de la fase 0 confirma que el backend acepta instrucciones cortas; si
  las rechazara, se vuelve a decidir con el propietario.
- **Perfil aprendido.** Las peticiones que hoy llegan de Claude Code y Codex
  reales a través del proxy contienen la huella vigente (versiones, betas,
  prefijo). `profile-store.ts` la captura de esas peticiones genuinas, la
  persiste y la usa; si nunca se ha visto una, usa valores de reserva fijados en
  el código. Así la huella no envejece cuando se actualizan los CLIs.
- **Verificación.** Toda respuesta de Anthropic sin cabeceras
  `anthropic-ratelimit-unified-*` se registra como incidencia de facturación,
  con la key y la cuenta, en el log y en `/cc-router/health`.

### Autenticación y cuota

Keys de la fase 1 (`Authorization: Bearer ccr_…` o `x-api-key`), con su cuota
de tokens por ventana. El uso se contabiliza a partir del `usage` real de cada
respuesta. Las imágenes generadas cuentan los tokens que devuelva el backend;
si no devuelve uso, una cifra fija configurable por imagen
(`imageGeneration.tokensPerImage`). El `proxySecret` heredado sigue funcionando.

### Selección de cuenta y reintentos

Round-robin existente por proveedor. Si el proveedor devuelve 429, 529 u
`overloaded` **antes del primer byte** enviado al cliente, se reintenta con la
siguiente cuenta del mismo proveedor (máximo una vez por cuenta). Una vez
empezado el stream, el error se transmite al cliente.

### Errores

Siempre en formato OpenAI: `{ error: { message, type, param, code } }`. Mapeo:
400 parámetro no soportado (`param` = nombre), 401 key inválida, 404 modelo o
endpoint, 429 cuota de key (con `retry-after`) o todas las cuentas limitadas,
502 fallo del proveedor, 503 sin cuentas. Un error a mitad de stream se envía
como trama `data: {"error": …}` y se cierra la conexión.

## Pruebas

- Traductores: fixtures de petición/respuesta y de streams SSE reales
  capturados de cada proveedor (texto, herramientas paralelas, imágenes,
  thinking, json_schema, errores a mitad de stream).
- Compatibilidad: tests que usan el SDK oficial `openai` de npm contra el
  gateway con el upstream simulado, incluyendo `chat.completions.stream`,
  herramientas, `images.generate` e `images.edit`.
- Identidad: test de que ninguna petición saliente lleva cabeceras del cliente
  original y de que el prefijo de sistema y las cabeceras de Claude Code/Codex
  están presentes.
- Regresión: `/v1/messages`, `/v1/responses` y `proxySecret` intactos.
- Humo manual con cuentas reales (script en `scripts/`), no en CI.

## Fases (una rama sobre `develop` por fase, PR, commits convencionales)

0. `spike/codex-imagegen-identity` — desechable. Confirma generación y edición
   (con máscara) vía Codex, y captura la huella real de Claude Code y Codex
   CLI. Si la generación de imágenes no es viable, se replantean el objetivo 3
   y sus fases.
1. `feat/keys-quota-store` — el plan ya escrito.
2. `feat/identity-emulation` — módulo de identidad, perfil aprendido,
   verificación de facturación.
3. `feat/chat-completions-claude` — ruta y traductores hacia Claude, texto,
   herramientas, streaming, imágenes de entrada, json_schema, `n`.
4. `feat/chat-completions-codex` — ídem hacia Codex.
5. `feat/images-codex` — `/v1/images/*` y `modalities` en el chat.
6. `feat/openai-models-and-docs` — `/v1/models`, README con ejemplos para el
   SDK `openai`, CHANGELOG.

## Riesgos conocidos

| Riesgo | Mitigación |
|---|---|
| Baneo de cuentas por uso fuera de los clientes oficiales | Identidad emulada, perfil aprendido, cuota por key, verificación de facturación. Riesgo aceptado. |
| OpenAI cambia el endpoint privado de Codex | Transporte aislado en `codex-transport.ts`; tests de contrato con fixtures. |
| La huella de los CLIs cambia | Perfil aprendido del tráfico real. |
| Traducción imperfecta del streaming con herramientas | Fixtures reales y tests con el SDK oficial. |

## Decidido por el propietario

Gateway estilo OpenRouter; endpoint Chat Completions con compatibilidad total,
imágenes incluidas; emulación de lo no soportado; identidad de Claude Code y
Codex en todas las peticiones salientes; generación de imágenes vía Codex; uso
solo por servicios internos; enfoque A; identidad de Codex solo en cabeceras,
sin anteponer el prompt de Codex CLI.

## Llamadas del diseñador (revisables)

Matriz de parámetros ignorados frente a rechazados; formato OpenRouter para
imágenes en el chat; solo `b64_json` en imágenes; reintento solo antes del
primer byte; perfil de identidad aprendido; límite de cuerpo de 50 MB;
contabilidad de imágenes por tokens con cifra fija de reserva; el panel queda
fuera; columna `client_kind` (`cli`/`service`) en las keys; tráfico `cli` hacia Codex
reenvía su identidad propia; rutas nuevas siempre directas, también en modo
LiteLLM; caché de razonamiento por `tool_call_id`; modelos desconocidos
validados por el proveedor, no por el descubrimiento; el cuerpo puede usar
cualquier función que el CLI oficial use.

## Dejado al constructor

Presupuestos de thinking por nivel de `reasoning_effort`; lista exacta de
parámetros que el backend de Codex rechaza; estructura interna de los
traductores de streaming; formato concreto del almacenamiento del perfil de
identidad.
