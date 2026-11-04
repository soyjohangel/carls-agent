# Evidencia — Rebanada 3.1c: la puerta de integración por evidencia

Fecha: 2026-11-04. Base: `main` `993ec3d`. Rama `phase-3/3.1c-result-gate`.

Cierra el hueco que 3.1b dejó explícitamente abierto: **la validación de
`WorkerResult` existía pero no estaba conectada al asentamiento**. Una tarea hija
se completaba solo con que su run terminase bien.

## 1. Qué cambia

Antes: `run.state === 'completed'` → `scheduler.complete(lease)`.

Ahora, para hijas de campaña:

```
run completado
  → recoger evidencia del diario de invocaciones
  → parsear el WorkerResult del mensaje final de la hija
  → validar forma + corroborar cada afirmación contra el diario
  → aceptado  → scheduler.complete
  → rechazado → tarea NO completada + campaña PAUSADA con motivo + veredicto persistido
```

El veredicto se guarda en `campaign_tasks.validation` (migración `005`), así que
«no integrado» es un **hecho durable**, no una línea de log que desaparece. Se
expone por API y CLI junto al recuento de evidencia que lo respalda.

## 2. De dónde sale la evidencia

`collectEvidence()` se alimenta **solo del diario del motor**:

| Afirmación de la hija | Fuente que la corrobora |
| --- | --- |
| «ejecuté esta invocación» | Invocaciones en estado `started`/`completed`/`failed`/`unknown`. Una propuesta nunca ejecutada o una llamada denegada **no** cuentan. |
| «modifiqué este archivo» | `fs.patch` en estado `completed` **con** `effects.path` registrado. |
| «pasaron los tests» | La última invocación `validation.run` con resultado. |

**Límite deliberado:** el motor atestigua que *la validación configurada por el
operador* pasó o falló; **no registra nombres de test individuales**. Por eso el
único nombre corroborable es `validation`. Una hija que informe «los 500 tests
unitarios pasaron» está haciendo una afirmación no verificada y se rechaza. Se
documenta en el prompt de la hija en lugar de dejar que lo descubra fallando.

## 3. Matriz de aceptación

| Criterio | Prueba | Estado |
| --- | --- | --- |
| Un resultado válido y con trabajo real se integra | `a valid WorkerResult is accepted and the campaign completes` | **Verificado** |
| Prosa confiada sin diario no integra y pausa la campaña | `prose alone is not proof...` | **Verificado** |
| Archivo no registrado rechazado | `claiming a file the journal never recorded is rejected...` | **Verificado** |
| Nombre de test no atestiguado rechazado | `claiming a test name the engine never attested is rejected` | **Verificado** |
| Un `partial` honesto no se promociona a `completed` | `an honest partial result is accepted as partial...` | **Verificado** |
| Propuestas y denegaciones no son evidencia | `a proposal that never executed is not evidence of work` | **Verificado** |
| Solo parches completados con efecto cuentan | `only completed patches with recorded effects count...` | **Verificado** |
| Validación fallida se registra, no se omite | `a failed validation is recorded as failed, never omitted` | **Verificado** |
| Diario vacío ⇒ evidencia vacía | `an empty journal produces empty evidence...` | **Verificado** |

## 4. Gates

| Gate | Resultado |
| --- | --- |
| `pnpm lint` | **PASS** |
| `pnpm typecheck` | **PASS** |
| `pnpm test` | **195/195 PASS**, 24 archivos, 69 s |
| `pnpm acceptance:all` | **124/124 PASS, 0 FAIL** — sin regresión |
| Gate de checkout limpio sobre `9f4db67` | **PASS**, 89 s (`verify-clean-9f4db67-20261104T203124Z.log`) |

Tests nuevos: **12** (7 de evidencia + 5 de integración de la puerta). Total 195
frente a 183 en 3.1b. Memoria antes/después de la suite: **1493 → 1366 MiB**; los
gates corrieron en secuencia bajo el lock.

## 5. Fallos encontrados y qué se corrigió

Tres pruebas de integración fallaron al activar la puerta. **La causa era que mis
propios tests eran incorrectos**, no el código: el resultado «válido» que había
escrito afirmaba `state: completed` con **diario vacío**, exactamente el caso que
la puerta debe rechazar. Se corrigieron haciendo que la hija ejecute un `fs.read`
real antes de informar. No se relajó ninguna comprobación.

También fue necesario exponer `evidence` en el contrato de la API: el veredicto
persistido lo incluía y el esquema estricto lo rechazaba. Se añadió al contrato en
lugar de descartar el dato, porque explica *por qué* se rechazó.

## 6. Detalle de implementación que importa

El prompt de la hija debe citar su `taskId` real, pero ese id **no existe** hasta
que el run se crea. Se resolvió creando el run con el objetivo simple y
reescribiendo su primer mensaje con las instrucciones **antes de admitirlo**, con
el daemon como único escritor. Así la comprobación anti-suplantación
(`task-mismatch`) sigue siendo real en lugar de relajarse.

## 7. Lo que sigue sin hacerse

- **Sin traspaso automatizado revisor → integrador.** La puerta decide si un
  resultado es integrable; todavía no hay un integrador que aplique el trabajo
  revisado.
- `commandsRun` exige `invocationId`, un identificador interno que un modelo real
  no conoce. En la práctica las hijas lo dejan vacío y la puerta usa el diario
  directamente. **Es una aspereza del contrato** que conviene cambiar a `callId`
  (identificador que sí genera el modelo) antes de una prueba viva.
- Sin presupuesto por hija; sin eventos con `campaignId`.
- **Todo es determinista con proveedor doble.** Prueba el sistema de coordinación,
  no la calidad de un equipo de modelos reales.
- El soak de ≥2 h **sigue sin ejecutarse**; el harness está listo y validado.
- 3.2–3.6 y Fase 4 sin empezar.
