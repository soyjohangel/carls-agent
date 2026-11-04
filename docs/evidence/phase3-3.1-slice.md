# Evidencia — Fase 3.0 + rebanada de 3.1

Fecha: 2026-11-04. Rama `phase-3/3.0-baseline-3.1-contracts`. PR #10.
Commit de la subfase: `ddc962f`. Base auditada: `567b1db`.

## Gates ejecutados

| Gate | Resultado | Nota |
| --- | --- | --- |
| `verify-clean.sh` sobre `567b1db` (base) | **PASS**, 79 s | Checkout prístino, sin `dist/` previo |
| `pnpm lint` | **PASS** | Tras corregir 3 errores reales de lint |
| `pnpm typecheck` | **PASS** | Incluye `tsconfig.test.json` |
| Suite sin el test anidado de checkout | **159/159 PASS**, 17,3 s | 20 archivos |
| `tests/integration/fresh-checkout.test.ts` | **PASS**, 122 s | Verificado por separado |
| `tests/unit/migration.test.ts` | **5/5 PASS** | Actualizado junto a la migración 003 |
| `pnpm acceptance:all` | **124/124 PASS, 0 FAIL** | Sin regresión respecto a Fase 2 |
| Tests nuevos de orquestación | **26/26 PASS** | Incluido en los 159 |

Total de tests: **160** (159 + el de checkout limpio). El desglose se debe a la
contención de recursos descrita abajo, no a un test omitido por incapacidad.

Evidencia: `docs/evidence/phase3-acceptance-all.log`,
`docs/evidence/verify-clean-567b1db-20261104T172939Z.log`.

## Matriz de aceptación de la rebanada 3.1

| Criterio | Prueba | Estado |
| --- | --- | --- |
| Una tarea rápida no crea equipo | `a straightforward task takes the fast path and creates no team` | **Verificado** |
| Una sola señal de complejidad no basta | `one complexity signal alone still does not justify a team` | **Verificado** |
| Override explícito del operador | `an explicit operator override wins and is recorded as overridden` | **Verificado** |
| 4 tareas listas nunca dan 4 workers simultáneos | `four ready tasks never produce four simultaneous workers` | **Verificado** |
| El límite sobrevive al reinicio | `the limit still holds after a restart...` (nuevo scheduler + registry sobre el mismo SQLite) | **Verificado** |
| Tope global adicional entre campañas | `an additional global cap binds across independent campaigns` | **Verificado** |
| El límite incluye descendientes | `descendants consume the same campaign budget as their parent` | **Verificado** |
| Sin delegación recursiva ilimitada | `delegation cannot recurse without bound` | **Verificado** |
| El coordinador no es un cuarto implementador | `the coordinator is not a hidden fourth implementer` | **Verificado** |
| El worker limitado no hereda privilegios del padre | `a limited worker does not inherit the full privileges of its parent` | **Verificado** |
| El worker no puede autoaprobarse | `a worker cannot self-approve even in the most permissive mode` | **Verificado** |
| Cambio de modo se propaga | `a run-level mode change propagates on the next check` | **Verificado** |
| Denegaciones del operador ganan al spec | `operator denials win over the task spec` | **Verificado** |
| Traversal rechazado en el contrato | `the contract rejects traversal and absolute paths...` | **Verificado** |
| Resumen sin evidencia no prueba ejecución | `a confident summary with an empty journal is not proof of execution` | **Verificado** |
| Modificación no registrada rechazada | `claiming a file the journal never recorded is rejected` | **Verificado** |
| Modificación fuera de alcance rechazada | `a modification outside the effective write scope is rejected` | **Verificado** |
| Test contradictorio rechazado | `reporting a test result that contradicts the journal is rejected` | **Verificado** |
| Invocación inventada rechazada | `an invented invocation id is rejected` | **Verificado** |
| Resulto malformado no se integra | `a malformed result is rejected and never integrated` | **Verificado** |
| Contenido externo no cambia rol ni tarea | `external content cannot change the role or the task identity` | **Verificado** |
| Salida que viola el schema queda incompleta | `output that violates the declared schema keeps the result incomplete` | **Verificado** |

**Todo lo anterior es determinista.** No demuestra calidad de un equipo de modelos
reales: no hay proveedor real ejercitado en el motor.

## Incidente de contención de recursos (declarado)

Lancé el soak de 2 h **en paralelo** con la suite completa, tal como permite el
enunciado. En este host (**2 CPU, 1982 MiB**) eso fue un error de planificación mío:

- El test de checkout limpio instala y ejecuta **otra suite completa anidada**.
- Con ambas cosas corriendo, la memoria disponible cayó a **15 MiB** y la carga
  subió a **4,45** sobre 2 CPU.
- La suite completa superó los **1200 s** (frente a 202 s antes) y tuve que
  terminarla.
- **El soak registró 1 fallo**: `iteration 4104 FAILED: health failed`, en la
  ventana **2389 → 3240 s**, un intervalo de **851 s** entre muestras cuando la
  mediana es **4 s**. Es exactamente la ventana de presión de memoria.

No se oculta ni se atribuye al producto sin más: la causa inmediata fue la
sobresuscripción del host por mi propia concurrencia. Tras terminar el árbol de
tests, la memoria volvió a **733 MiB** disponibles y el soak siguió sin nuevos
fallos. La suite se reejecutó después en **17,3 s**.

**Lección registrada:** en un host de 2 GB, el soak y el test de checkout limpio
**no deben correr a la vez**. Un host con más RAM no es automáticamente un host
apto: el host remoto tiene 8 GiB y ni siquiera puede aislar.

## Soak de ≥2 horas — resultado final

`docs/evidence/phase3-soak-2h.log`: **7200 s**, **13 675 iteraciones**,
**1367 muestras**, **1 fallo**, demonio vivo al terminar, salida 1.

| Métrica | Valor |
| --- | --- |
| RSS (KB, n=1367) | p50 146 140 · p95 148 808 · p99 149 076 · máx 149 088 |
| Descriptores | `{27: 62, 28: 1305}` — sin fuga |
| Estado final | 322,3 MB (crecimiento lineal, sin retención) |

**Duración cumplida; estabilidad no.** El único fallo es atribuible a la
contención descrita arriba. Hubo **6 intervalos >60 s** que suman **2357 s**
(**33 %** del soak) frente a una mediana de **4 s**, por lo que **el throughput de
esta corrida no es una medición de rendimiento válida** y no se usa para comparar
hosts. Un soak limpio de ≥2 h requiere repetir la corrida sin carga concurrente.

## Lo que esta rebanada NO incluye

- Las campañas **no están conectadas al bucle de ejecución del daemon** ni tienen
  superficie CLI. Son contratos, admisión, routing, permisos y validación.
- No hay ejecución de campaña de extremo a extremo con modelos reales.
- No hay revisión ni integración automatizada entre roles todavía.
- 3.2–3.6 no se han empezado. Fase 4 no se ha empezado.
