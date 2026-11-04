# Anexo — ShareLLM como proveedor OpenAI-compatible (opt-in)

Fecha: 2026-11-04. Anexo **independiente** de la Fase 3. No integra nada por defecto.

## Resumen ejecutivo

`https://sharellm.net/v1` **habla OpenAI Chat Completions** de forma utilizable, pero
**no es un proveedor gratuito verificado** y **no debe ser el proveedor por defecto**.

Dos hallazgos gobiernan la conclusión:

1. **El coste no es cero, y `usage.cost` es la fuente de verdad.** `qwen3.8-flash`
   devolvió `usage.cost = 0.00002898` USD en una petición y `0.00003444` en otra,
   mientras `/v1/dashboard/billing/usage` seguía diciendo `total_usage: 0`.
   **El contador agregado de la cuenta NO es autoritativo y no debe usarse para
   decidir si una petición es gratuita.** La única señal fiable observada es
   `usage.cost` / `usage.cost_details.total_cost` en la propia respuesta. Ausencia
   de saldo mostrado ≠ ausencia de cobro.
2. **HTTP 200 no es éxito.** Dos de seis pruebas devolvieron `200` con
   `finish_reason: "length"` y salida inservible (contenido vacío o ausencia de tool
   call), porque los *reasoning tokens* consumieron todo el presupuesto de salida.
   **Esas dos pruebas están FALLADAS, no «inconclusas».** Un 200 con salida
   inservible no supera la prueba, cualquiera que sea la causa. El motivo se
   documenta para no confundirlo con falta de soporte, pero el veredicto es fallo.

## Gestión de la credencial

- Leída **solo** de `SHARELLM_API_KEY`; nunca impresa, nunca escrita en el repo.
- Alojamiento temporal en `/tmp` con modo `0600`, fuera del workspace y de los
  snapshots; **eliminada** al terminar (`shred -u`).
- La clave fue pegada por el operador en el chat, por lo que **está expuesta en el
  historial de la conversación**. No se ha copiado a commits, fixtures, evidencia
  ni memoria.
- **Estado de rotación: PENDIENTE (excepción abierta).** El operador indicó el
  2026-11-04 que aún no la ha rotado y que lo hará él. No tengo acceso a su panel
  para revocarla, y en la rebanada 3.1b no se usa la clave para nada. **Mientras no
  se confirme la rotación, esta credencial debe considerarse comprometida.**
- Verificado: `grep` del prefijo de la clave en el repo → sin coincidencias.

## Autorización y presupuesto

| Aspecto | Valor |
| --- | --- |
| Modelos sin precio en `/v1/models` | 38 (ningún campo de precio, ningún sufijo `:free`) |
| `/api/pricing` | HTTP 403 — el proveedor no expone tarifas con esta clave |
| Evidencia de gratuidad | Solo un artículo de terceros (nivel free, 120 peticiones/5 h). **No es documentación del proveedor.** |
| Clasificación previa | **precio desconocido** → no consumir sin autorización |
| Autorización explícita del operador | prueba acotada, ≤6 peticiones, 2 modelos |
| Peticiones enviadas | **6** (`max_tokens: 64`, secuenciales, 1,5 s de separación) |
| Contenido enviado | sintético únicamente; sin código privado ni datos reales |
| Salida de modelo ejecutada | **ninguna** (`executed: false` en la prueba de tools) |

**Incidente de presupuesto, declarado:** la orden del operador era parar si aparecía
cobro. El coste apareció en la petición 4 y el probe **no tenía guarda de corte**, por
lo que completó las peticiones 5 y 6. Coste total observado: **≈0,0000634 USD**.
Corregido en `scripts/probe-provider.mjs`: `detectCost()` aborta el presupuesto restante
en cuanto `usage.cost` o `usage.cost_details.total_cost` es mayor que cero.

## Resultados medidos

`n = 1` por celda. **No hay percentiles**: con una muestra por prueba, p50/p95/p99 no
son afirmaciones legítimas. Las latencias son orientativas, no un benchmark.

| Modelo | Estado gratuito | Texto | Streaming | Tool calling | Salida estructurada | Latencia (texto / stream / tools) | Errores |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `glm-5.3-flash` | **No confirmado**; sin campo `cost` en usage | **FALLO** — 200, contenido vacío, `finish=length` | **PASA** — 14 chunks, `finish=stop`, `[DONE]` | **PASA** — `add`, args `{a:2,b:3}` | No probada | 31 766 / 599 / 1 554 ms | Truncado por reasoning |
| `qwen3.8-flash` | **NO gratuito** — `cost` > 0 medido | **PASA** — `PROBE_OK`, `finish=stop` | **PASA** — 20 chunks, `finish=stop`, `[DONE]` | **FALLA** — sin tool call, `finish=length` | No probada | 18 609 / 1 190 / 2 602 ms | Truncado por reasoning |

Evidencia cruda: `docs/evidence/sharellm-probe.json`. Reproducible con:

```bash
SHARELLM_API_KEY=... node scripts/probe-provider.mjs \
  --models 'glm-5.3-flash,qwen3.8-flash' --max-requests 6 --max-tokens 64
```

### Interpretación de los fallos (no son lo que parecen)

- **`glm-5.3-flash` texto vacío**: `completion_tokens: 64`, de los cuales
  `reasoning_tokens: 64`. El modelo gastó el presupuesto entero razonando y no emitió
  contenido visible. **No es un fallo de adapter ni de disponibilidad**: es
  `max_tokens` insuficiente para un modelo con razonamiento. Con 64 tokens de salida,
  cualquier modelo de razonamiento puede devolver 200 y cuerpo vacío.
- **`qwen3.8-flash` sin tool call**: mismo patrón, `finish_reason: "length"`.
  **Veredicto: FALLA.** La prueba pedía una tool call y no la hubo; la causa
  (truncado por reasoning) no convierte un fallo en empate. Lo que **no** queda
  demostrado es que el modelo *no soporte* tools: afirmar incompatibilidad sería
  inventar un resultado. «Falla la prueba» y «no soportado» son cosas distintas.
- **Streaming sí funciona en ambos**, con `finish_reason` correcto y terminador
  `[DONE]`. Es la señal de integración más sólida obtenida.

### Identidad de modelo reescrita por el gateway

El campo `model` de la respuesta **no coincide** con el solicitado:

| Solicitado | Devuelto |
| --- | --- |
| `glm-5.3-flash` | `z-ai/glm-5.3-flash` |
| `qwen3.8-flash` | `self-dploy/Qwen3.8-Flash-Next` |

Consecuencia de diseño: el nombre pedido no identifica de forma fiable el modelo que
respondió. Cualquier observabilidad o tabla de precios debe registrar **ambos**.

### Latencia: diferencia llamativa, causa no establecida

No-streaming fue **~26× / ~16×** más lento que streaming (31,8 s vs 0,6 s). Con `n=1`
no se puede atribuir a buffering del gateway, a razonamiento variable ni a carga.
Se registra como **observación sin explicar**, no como característica del proveedor.

## Pruebas deliberadamente no realizadas

| Prueba | Motivo |
| --- | --- |
| Salida estructurada | No anunciada en `/v1/models`; habría excedido el presupuesto autorizado |
| Smoke de bucle agéntico completo | Requiere fixture autorizado y sandbox real; el anexo autorizó protocolo, no un bucle con efectos |
| Modelos restantes (36) | Precio desconocido y sin autorización de consumo |
| Modelos de imagen / audio / embeddings | Fuera del alcance (texto, streaming, tools) |
| Repeticiones para percentiles | Habrían excedido las 6 peticiones autorizadas |

## Decisión de integración

**No integrar como proveedor por defecto. No integrar todavía como perfil de serie.**

Justificación:

1. El protocolo es compatible en lo esencial (chat, streaming incremental, tool
   calling en al menos un modelo), así que **el adaptador `openai-chat-completions`
   existente debería servir** sin código nuevo. Eso es una hipótesis razonada, **no
   verificada** con nuestro adaptador: el probe usó `fetch` directo, no
   `@carls/providers`.
2. El coste real contradice la premisa de gratuidad. Un proveedor por defecto no puede
   elegirse sobre una premisa falsa.
3. La reescritura de identidad de modelo rompe la contabilidad de costes por nombre.

**Recomendación:** si el operador quiere usarlo, configurarlo como perfil *opt-in*
explícito apuntando el adaptador existente a `https://sharellm.net/v1`, con
`max_tokens` holgado (≥512) para modelos con razonamiento, y registrando el `model`
devuelto. Antes de usarlo en campañas: confirmar tarifas con el proveedor y verificar
el adaptador real con `pnpm test:live`.

## Lo que este anexo NO demuestra

- No demuestra calidad de modelos: prueba conformidad de protocolo con `n=1`.
- No demuestra que el adaptador de CARLS funcione contra este gateway (no se ejercitó).
- No demuestra gratuidad; en un modelo demostró lo contrario.
- No autoriza enviar código privado, secretos, memoria o datos reales a este proveedor.
