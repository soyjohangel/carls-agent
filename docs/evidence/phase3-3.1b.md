# Evidencia — Rebanada 3.1b: campañas en el runtime y CLI

Fecha: 2026-11-04. Base: `main` `829d8f7`. Rama `phase-3/3.1b-campaign-runtime`.

## 1. Seguridad pendiente de 3.1a

| Punto | Acción | Estado |
| --- | --- | --- |
| Clave ShareLLM expuesta en el chat | El operador indicó que **aún no la ha rotado** y que lo hará él. No se usó en esta tarea. | **Excepción ABIERTA** |
| Copia del token gh en el host remoto | Eliminada por SSH (`shred`), verificado: `hosts.yml` ausente, `.git-credentials` ausente, helper vacío, `gh auth status` → *not logged into any GitHub hosts* | **Cerrado** |
| Token gh en este host | Migrado a `GH_CONFIG_DIR=/tmp/.carls-gh` (0600), **fuera de la ruta persistida**; `~/.config/gh/hosts.yml` destruido | **Cerrado** |
| Anexo ShareLLM | Corregido: `usage.cost` es la fuente de verdad; el contador de cuenta no es autoritativo; los dos casos de `finish=length` con salida inservible pasan de «inconcluso» a **FALLA** | **Cerrado** |

**Hallazgo nuevo del entorno, declarado:** el reinicio del sandbox **no preservó
permisos**. `~/.config/gh/hosts.yml` reapareció en **0644** (legible por todos) y
`scripts/verify-clean.sh` perdió el bit de ejecución (`100755 → 100644`). No fue
una acción mía: es cómo el snapshot restaura el árbol. Por eso la credencial se
movió a `/tmp`, que no se persiste, en lugar de confiar en `chmod 600` dentro del
workspace. También se restauró `.git/config`, que el reinicio había vaciado.

## 2. Gates ejecutados (en secuencia, nunca solapados)

| Gate | Resultado |
| --- | --- |
| `pnpm lint` | **PASS** |
| `pnpm typecheck` | **PASS** |
| `pnpm test` (suite completa, incluye checkout limpio anidado) | **183/183 PASS**, 23 archivos, 108 s |
| `pnpm acceptance:all` | **124/124 PASS, 0 FAIL** — sin regresión de Fase 2 |
| Gate de checkout limpio sobre `0743172` | **PASS**, 158 s, **183/183** en una sola corrida (`verify-clean-0743172-20261104T201120Z.log`) |

Memoria disponible antes/después de la suite: **1511 → 1345 MiB**. No hubo
agotamiento. Los gates pesados se ejecutaron **uno a uno**, y ahora el lock lo
impone estructuralmente.

Tests nuevos: **23** (16 de ciclo de vida/plan/presupuesto + 7 de integración
daemon/CLI). Total 183 frente a 160 en 3.1a.

## 3. Matriz de aceptación de 3.1b

| Criterio | Prueba | Estado |
| --- | --- | --- |
| El coordinador se invoca desde el agent loop existente como una tarea más | `the coordinator runs as an ordinary run in PLAN mode...` | **Verificado** |
| El coordinador no puede escribir ni ejecutar | Modo `plan` forzado en el motor + `ROLE_TOOL_CEILING` | **Verificado** |
| Crear campaña → plan de olas → tareas hijas en `tasks` | Misma prueba: 3 tareas, olas 0/0/1 | **Verificado** |
| Claims del scheduler existente, sin cola nueva | Arista de dependencia real entre olas comprobada | **Verificado** |
| Topes contados desde `leases` persistidos | `restart preserves both the caps and the campaign state` | **Verificado** |
| Campaña pausada no admite claims | `a paused campaign admits no claims, and its tasks stay pending` | **Verificado** |
| Cancelar detiene hijas | `cancel stops children...` + prueba de integración con coordinador en vuelo | **Verificado** |
| Reanudar propaga a las hijas | `a paused campaign...` (reanudar vuelve a admitir) | **Verificado** |
| Presupuesto agregado de sus tareas | `usage is aggregated across every member run` | **Verificado** |
| Agotamiento pausa con motivo | `exhaustion is detected and pausing records the reason` | **Verificado** |
| Coste desconocido no es cero | `unpriced rows keep the campaign cost unknown, never zero` | **Verificado** |
| Reinicio conserva topes y estado | Prueba de reinicio con nuevo scheduler/registry/lifecycle | **Verificado** |
| Plan inválido no se ejecuta a medias | `an invalid coordinator plan fails the campaign with a visible reason` | **Verificado** |
| Estados honestos sin sandbox | `isolation capability is reported honestly on the campaign view` | **Verificado** |
| CLI con JSON estable y versionado | `campaign start and status emit a stable versioned JSON envelope` | **Verificado** |

**Todo es determinista con proveedor doble.** Prueba el sistema de coordinación,
no la calidad de un equipo de modelos reales.

## 4. Harness del soak (implementado, NO ejecutado en 2 h)

`scripts/lib/gate-lock.mjs` + `scripts/with-gate-lock.mjs` + `scripts/soak.mjs`.

| Requisito | Implementación | Validación ejecutada |
| --- | --- | --- |
| Precondición de host inactivo | `checkHostIdle()`: carga por CPU ≤0,5 y memoria disponible ≥700 MiB; si no, **rehúsa** | Con umbral imposible → `SOAK REFUSED`, salida 2, `validity: INVALID`, `outcome: NOT_RUN` persistido |
| Lock mutuo con gates pesados | Lock exclusivo en `tmpdir()/carls-host-gate.lock`; `verify-clean`, `test` y `acceptance:all` lo toman | Gate con lock ocupado → **salida 3** con mensaje; tras liberar → **salida 0** |
| Sin auto-bloqueo | Reentrancia por `CARLS_GATE_LOCK_HELD` | Gate anidado dentro de gate → **salida 0** |
| Lock huérfano | Solo se reclama si el pid dueño no existe | Implementado; no se robó ningún lock vivo |
| Detección de stalls | Intervalo esperado 5 s; stall >60 s; umbral de validez 5 % | Corrida corta: `stalled_seconds: 0`, `0.0% in 0 gaps` |
| Estado VALID/INVALID persistido | `--result FILE` con `measurementValidity`, `outcome`, `validity`, motivos y percentiles de gaps | Corrida corta de 1 min → **VALID / PASS**, JSON escrito |

La corrida de 1 minuto fue **solo para validar el harness**. **No** es el soak de
aceptación y **no** se usa para afirmar resistencia. El soak de ≥2 h **no se ha
ejecutado en esta rebanada**, por indicación explícita.

Se distingue a propósito `measurementValidity` (¿era el host lo bastante quieto
para creer las cifras?) de `outcome` (¿hubo fallos?). Una medición válida puede
revelar un fallo real, y una medición inválida no debe citarse nunca como
rendimiento. `validity` solo es `VALID` si ambas pasan.

## 5. Incidentes de esta rebanada

1. **Reinicio del sandbox al empezar**: se perdieron runtime, `pnpm`, `node_modules`,
   `dist`, `gh` y `.git/config`, y se alteraron permisos. Reprovisionado con las
   versiones fijadas (Node 24.22.2 verificado por SHA256, pnpm 12.16.1) sin
   actualizar nada.
2. **Seis tests fallaron tras conectar el ciclo de vida**: cuatro de topes de 3.1a
   porque las campañas ahora nacen en `planning` y no admitían hijas, uno de
   migración por la nueva `004`, y el de checkout limpio arrastraba esos fallos.
   Se corrigieron **los tests a la semántica nueva**, no el código.
3. **Carrera en la prueba de cancelación**: el proveedor doble terminaba antes de
   cancelar. Se corrigió reteniendo al coordinador con una puerta explícita para
   que la cancelación caiga con trabajo en vuelo.

## 6. Lo que esta rebanada NO incluye

- La validación de `WorkerResult` **no está conectada al asentamiento** de las
  hijas: hoy una hija se completa por estado del run. Es trabajo de 3.1c.
- Sin traspaso automatizado revisor → integrador.
- Sin presupuesto por hija (solo agregado).
- Sin prueba con proveedor real: si un modelo no devuelve JSON válido, la campaña
  **falla** en lugar de reintentar.
- Sin eventos con `campaignId` ni stream agregado por campaña.
- 3.2–3.6 y Fase 4 sin empezar. Ver `docs/ui-readiness.md` para el orden sugerido.
