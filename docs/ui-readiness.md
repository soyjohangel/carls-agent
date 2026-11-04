# Qué falta para conectar TUI y panel web (antes de Fase 4)

Fecha: 2026-11-04, tras la rebanada 3.1b. Este documento responde a la pregunta
«qué falta antes de Fase 4». **No autoriza ni empieza ningún trabajo de UI.**

## Lo que ya existe y sirve de base

| Capacidad | Estado | Superficie |
| --- | --- | --- |
| API HTTP versionada con bearer local | Verificado | `/v1/*`, `apiVersion: 1` |
| Eventos durables + SSE con cursor | Verificado | `/v1/runs/:id/events`, `/stream` |
| Adjuntarse/desadjuntarse sin perder estado | Verificado | `carls attach` |
| Aprobaciones pendientes que sobreviven al reinicio | Verificado | `/v1/approvals` |
| Presupuesto, modo, steering, control por run | Verificado | `/v1/runs/:id/*` |
| Campañas: crear, estado, tareas, pausa/reanudar/cancelar | **Nuevo, verificado deterministamente** | `/v1/campaigns/*` |
| Tokens de diseño y paleta | Existen | `@carls/design` |
| Saneamiento de ANSI/OSC hostil | Verificado | `sanitizeTerminal` |

Una UI puede construirse **solo como cliente** de esa API. No debe abrir SQLite.

## Bloqueantes reales para una TUI completa

1. **No hay evento de campaña.** Los eventos son por run (`run_id`). Una campaña
   tiene N runs, así que una TUI tendría que hacer *polling* de
   `/v1/campaigns/:id` y de `/tasks`, o suscribirse a N streams. Falta un
   `campaignId` en el sobre de evento y un stream agregado por campaña.
2. **No hay proyección de estado de campaña.** La vista actual se recalcula con
   varias consultas por petición. Para refresco continuo hace falta una
   proyección incremental o un `ETag`/versión, o el panel hará O(campañas×tareas)
   consultas por segundo.
3. **No hay política de retención.** El estado crece linealmente (322 MB en 2 h de
   soak). Una UI que liste histórico sin paginación ni poda degradará el daemon.
4. **Reconexión SSE a volumen sostenido no medida.** Está implementada con cursor,
   pero la pérdida bajo carga alta sigue sin cuantificar.
5. **Falta un contrato de errores de UI.** Los errores son `{code,message}`; no hay
   catálogo estable de códigos por el que una UI pueda decidir qué mostrar.

## Bloqueantes reales para un panel web

1. **El daemon rechaza cualquier `Origin`.** Es deliberado: una página no debe
   poder conducir el agente local. Un panel exige diseñar explícitamente un
   origen permitido, CSRF y el modelo de amenaza. **No se debe simplemente
   relajar el hook.**
2. **No hay TLS ni autenticación multiusuario.** El bearer es un secreto local de
   un solo operador. Exponerlo a un navegador o a una red requiere transporte
   cifrado, rotación y un modelo de identidad que hoy no existe.
3. **El transporte es solo `tcp-loopback`.** `endpointSchema` está estrechado a
   ese literal; Unix socket no está implementado.
4. **No hay autorización por acción para UI.** Hoy todo el que tiene el token
   puede hacer todo. Un panel con vistas de solo lectura necesita ámbitos.
5. **Aprobaciones desde navegador.** Aprobar efectos es la acción más sensible
   del sistema; falta definir cómo se prueba la presencia del operador (hoy basta
   el token) antes de permitirlo desde una página.

## Brechas de orquestación que una UI haría visibles

- ~~No hay traspaso automatizado revisor → integrador~~: **hecho en 3.1d**. El
  integrador solo se admite si cada dependencia de tipo worker tiene un veredicto
  favorable persistido, firmado por otra tarea y otro run. Sin veredicto la campaña
  **espera**. Los veredictos se exponen en `reviews` (autor, criterio, evidencia, fecha).
- ~~La validación de `WorkerResult` no está conectada al asentamiento~~: **hecho en
  3.1c**. Una hija solo se completa si su resultado pasa la puerta de evidencia; el
  veredicto y su recuento de pruebas quedan persistidos y visibles por API/CLI.
- ~~`commandsRun` exige un `invocationId` interno~~: **hecho en 3.1d**, ahora se
  reclama por `callId` y los resultados antiguos se migran de forma explícita.
- ~~No hay presupuesto por hija, solo agregado~~: **hecho en 3.1d**. Cada hija recibe
  una cuota acotada que aplica el motor; `childBudget` y `budgetNotes` son visibles
  por API/CLI.
- El coordinador depende de que el modelo devuelva JSON válido; un modelo real
  que no lo haga **falla la campaña** en lugar de reintentar. Sin prueba viva.

## Recomendación de orden

1. Cerrar el resto de 3.1. (Puerta de evidencia en 3.1c; traspaso revisor/integrador,
   `callId` y presupuesto por hija en 3.1d. Falta la prueba con modelo real.)
2. Eventos y proyección con `campaignId` (contrato aditivo, `API_VERSION` sigue en 1
   mientras sea compatible).
3. Retención de estado y medición de reconexión SSE.
4. Solo entonces TUI, que no necesita resolver origen ni TLS.
5. El panel web **al final**, porque es el que exige decisiones de seguridad
   nuevas (origen, TLS, identidad, ámbitos, presencia del operador).

Nada de lo anterior está empezado. Fase 4 no está empezada.
