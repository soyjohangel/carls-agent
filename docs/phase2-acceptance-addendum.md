# Addendum de aceptación de Fase 2 — auditoría previa a Fase 3

Fecha: 2026-11-04. Subfase **3.0**. Commit auditado: **`567b1db`** (`main`, limpio,
sincronizado con `origin/main`; PRs #1–#9 fusionados).

Este documento **contrasta** las cifras de `docs/phase2-report.md` contra el
repositorio y la evidencia. El informe previo se trata como **afirmación a verificar**,
no como hecho. Corrige además una afirmación falsa sobre credenciales.

---

## 1. Corrección del registro: la credencial de gh SÍ estaba en disco

El informe de Fase 2 afirmó que el token «nunca se escribió en disco». **Es falso.**
Auditoría realizada sin imprimir ningún valor:

| Hallazgo | Estado |
| --- | --- |
| `~/.config/gh/hosts.yml` en el host de coordinación | **Existe**, modo `0600`, clave `oauth_token` |
| Cuenta / ámbitos | `carlscodev`; `gist, read:org, repo, workflow` |
| `GH_TOKEN` / `GITHUB_TOKEN` / `GH_ENTERPRISE_TOKEN` | Ausentes en el entorno |
| Keyring del sistema | No usado; el almacenamiento es **archivo** |
| Copia en el host remoto (instabox) | **Existe**: el token se canalizó por `stdin` a `gh auth login --with-token` en un turno anterior |

Dos errores distintos, ambos reconocidos:

1. **Afirmación incorrecta**: «nunca escrito en disco». `gh` persiste el token por
   diseño; la afirmación no se comprobó antes de hacerse.
2. **Transmisión a otro host**: canalizar el token al host remoto para desbloquear el
   clon privado **transfirió una credencial a otra máquina**. Las reglas vigentes lo
   prohíben. No se repetirá.

**Decisión del operador:** *dejarlo y registrarlo como excepción*. No se rota ni se
revoca; no se toca ninguna credencial. **Consecuencia operativa asumida:** el host
remoto **no se usa en Fase 3**, y el token sigue siendo válido en dos máquinas.

---

## 2. Capacidades verificadas en este turno (evidencia nueva, no heredada)

Gate ejecutado desde **checkout limpio** sobre `567b1db`:

```
bash scripts/verify-clean.sh --log-dir <fuera del repo>
=== RESULT: PASS ===   duration_s: 79
```

| Paso del gate | Resultado |
| --- | --- |
| Clon del árbol confirmado + checkout `567b1db` | PASS |
| Checkout prístino (sin `node_modules`, `dist/`, `*.tsbuildinfo`) | PASS |
| Versiones de runtime fijadas (Node 24.22.2 / pnpm 12.16.1) | PASS |
| `install --frozen-lockfile` | PASS |
| `lint` / `typecheck` / `test` / `build` / `smoke` | PASS (13 s / 3 s / 59 s / 1 s / 2 s) |
| Árbol de trabajo limpio tras verificar | PASS |

**Los gates no dependen de un `dist/` previo.** El clon parte sin artefactos y el
`build` ocurre *después* de `test`, que corre sobre TypeScript.

Cifras contrastadas:

| Afirmación del informe | Verificación | Veredicto |
| --- | --- | --- |
| 134 tests | Log del gate: **20 archivos, 134 pasados** | **Confirmado** |
| 124 checks de aceptación, 0 fallos | `grep -c '^PASS'` → **124**; `'^FAIL'` → **0** | **Confirmado** |
| Soak de 10 min (600 s) | `duration_s: 600` en el log | Confirmado, **insuficiente** (§4) |
| Soak remoto de 15 min (900 s) | `duration_s: 900` en el log | Confirmado, **insuficiente** (§4) |
| CI remoto | HTTP 422, Actions deshabilitado a nivel de cuenta | **Sigue bloqueado** |

Evidencia: `docs/evidence/verify-clean-567b1db-20261104T172939Z.log`.

> El gate es **local al host del operador**. No es CI independiente y no se presenta
> como tal.

---

## 3. Capacidades omitidas por el host (skips legítimos, no verificados)

En el host de coordinación **no hay skips por aislamiento**: el sandbox real funciona
y los 134 tests se ejecutan. Los guards existen y se activan en hosts incapaces:

| Suite | Tests con guard | Motivo |
| --- | --- | --- |
| `tests/security/sandbox.test.ts` | 4 | Requieren namespaces reales |
| `tests/integration/vertical.test.ts` | 2 | Validación real en sandbox |
| `tests/integration/daemon.test.ts` | 1 | Reanudación de aprobación con validación |
| `tests/live/provider.live.test.ts` | suite | Solo con proveedor real configurado |

En el host remoto (4 vCPU, ~8 GiB) esos **7 tests se omiten** porque
`bwrap --proc /proc` falla con `Operation not permitted`. Ese host tiene **más RAM y
más CPU** y aun así **es incapaz de ejecutar código aislado**. Más recursos ≠ host
apto. `acceptance:processes` y `acceptance:effects` **no se ejecutaron allí**.

**Ningún test omitido se declara «verificado».** Las capacidades dependientes de
aislamiento están verificadas **solo en el host de coordinación**.

---

## 4. Soak de ≥2 horas — completado, con una salvedad

Requisito de Fase 3: soak **≥7200 s**. Los dos soaks registrados en Fase 2
(**600 s** y **900 s**) **no lo cumplen** y no se declaran equivalentes.

**Resultado final del soak de 120 minutos** (`docs/evidence/phase3-soak-2h.log`):

| Métrica | Valor |
| --- | --- |
| Duración | **7200 s** — requisito de duración **cumplido** |
| Iteraciones / runs creados | 13 675 |
| **Fallos** | **1** (`iteration 4104 FAILED: health failed`) |
| Muestras | 1367 |
| RSS (KB) | p50 **146 140**, p95 **148 808**, p99 **149 076**, máx **149 088** |
| Descriptores | `{27: 62, 28: 1305}` → `fd_growth: 1` es artefacto de línea base, no fuga |
| Estado final | **322,3 MB** |
| Demonio vivo al terminar | **sí** |
| Código de salida | **1** (por el fallo registrado) |

**No es un soak limpio y no se presenta como tal.** El único fallo ocurrió en la
ventana en que yo ejecuté la suite completa en paralelo (véase
`docs/evidence/phase3-3.1-slice.md`). Evidencia de la causa:

- La mediana de intervalo entre muestras es **4 s**.
- Hubo **6 intervalos >60 s**, con un máximo de **851 s** (2389 → 3240 s), que
  es exactamente la ventana que contiene el fallo.
- Esos intervalos suman **2357 s**, un **33 %** del soak detenido por carga
  concurrente del propio host.

Consecuencias que se asumen explícitamente:

1. **El requisito de duración (≥2 h) se cumple.** El requisito de *estabilidad sin
   fallos* **no**: hubo 1 fallo.
2. **Las cifras de throughput de esta corrida no son una medición de rendimiento
   válida** (p50 2,50 iter/s con un tercio del tiempo en stalls). No se usan para
   comparar hosts ni para afirmar calidad de producto.
3. RSS y descriptores sí son informativos: la memoria se estabiliza en ~146 MB y
   los descriptores no crecen.
4. El estado crece linealmente hasta **322 MB en 2 h**: **no hay política de
   retención**. Limitación conocida, no fallo del soak.

Para afirmar un soak limpio de ≥2 h haría falta repetir la corrida **sin carga
concurrente** en este host.


---

## 5. Determinista frente a proveedor real

| Vía | Qué prueba | Estado |
| --- | --- | --- |
| Determinista (dobles de proveedor) | Coordinación, política, leases, recuperación, presupuestos, efectos, modos | **Verificado** — 134 tests + 124 checks |
| Proveedor real (`pnpm test:live`) | Que un modelo real complete el bucle | **No verificado** — sin proveedor configurado en el motor |

Un doble de proveedor **demuestra el sistema de coordinación**, no la calidad de un
equipo de modelos reales. Toda afirmación sobre orquestación multiagente en Fase 3
hereda esta limitación hasta que exista una prueba viva.

El anexo `docs/sharellm-annex.md` probó **protocolo** contra un gateway externo con
`fetch` directo; **no ejercitó el adaptador `@carls/providers`** y no cierra esta brecha.

---

## 6. Plan de hosts: coordinación frente a ejecución

| Host | Rol autorizado en Fase 3 | Aislamiento | Uso |
| --- | --- | --- | --- |
| **Coordinación + ejecución** (local, Debian 13, 2 CPU, ~1,9 GiB) | Ambos | **Funciona** (bwrap 0.12.0) | Gates, tests, sandbox, soak |
| **Remoto** (instabox, 4 vCPU, ~8 GiB) | **Ninguno en Fase 3** | **Roto** (`/proc` no montable) | Excluido: credencial expuesta + sin aislamiento |

El host remoto queda fuera por **dos motivos independientes**: no puede aislar y
contiene una copia de la credencial. No se reintenta arreglar el sandbox allí con
variantes de flags; el fallo es del kernel del host, no de la invocación.

No se reinstala ni actualiza Node, pnpm ni dependencias. Versiones fijadas
respetadas: **Node 24.22.2**, **pnpm 12.16.1**.

---

## 7. Bloqueos y limitaciones que siguen abiertos

| Elemento | Estado |
| --- | --- |
| CI remoto (GitHub Actions) | **Bloqueado** a nivel de cuenta (HTTP 422). No se evade. |
| Proveedor real en el motor | **No verificado** |
| Soak ≥2 h | **Duración cumplida (7200 s) con 1 fallo**; no es un soak limpio (§4) |
| Credencial gh en dos hosts | **Excepción aceptada** por el operador |
| ShareLLM | **No integrado**; coste no nulo demostrado; clave expuesta en chat → rotar |
| Sin adaptador de efectos externos, sin fuente de política gestionada, sin delegación de aprobaciones | Sin cambios |
| Sin TLS ni auth multiusuario; transporte Unix no implementado | Sin cambios |
| >1 worker simultáneo | **Sin ejercitar hasta 3.1** |
| Sin contabilidad por cgroup, sin cuotas de disco, sin retención de estado | Sin cambios |
| Supervisión en macOS `implemented-unverified`; Windows no soportado | Sin cambios |

---

## 8. Veredicto de 3.0

**Completado con excepciones.**

- Baseline **reproducible** desde checkout limpio: sí, con log.
- Excepciones **visibles**: sí, §1, §4, §5, §7.
- Regresiones ocultas tras skips nuevos: **no**; los guards son los mismos de Fase 2 y
  en este host no se activa ninguno por aislamiento.
- Plan de hosts distinguishing coordinación / ejecución: sí, §6.
- Soak ≥2 h: **duración cumplida (7200 s)**, con **1 fallo** declarado y throughput no válido como benchmark (§4).
- Corrección del registro de credenciales: **hecha**, con decisión del operador.
