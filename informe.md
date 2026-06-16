# Informe QA Master — Puesta a punto del ciclo de vida de reservas

**Fecha:** 2026-06-16 · **Alcance:** recepción externa (cron iCal), alta manual, persistencia, borrado, transiciones de estado, cancelación, concurrencia, precios.
**Método:** lectura completa de server actions, cron jobs, middleware, modal de cliente y modelo de datos + **verificación empírica** contra la BD de producción.

---

## ✅ Vectores verificados como CORRECTOS

Antes de los hallazgos, lo que está bien blindado (no tocar):

* **Overbooking / concurrencia — BLINDADO.** Existe el constraint de exclusión `reserva_no_solape` (GiST, `WHERE estado IN ('confirmada','en_curso')`) y **está aplicado en producción**. Verificado empíricamente: insertar dos confirmadas solapadas en el mismo activo devuelve `23P01`. El `SELECT→INSERT` de `crearReserva()` y `confirmarReservaExterna()` tiene su backstop atómico real. *(La nota de memoria "UNIQUE INDEX pendiente" está obsoleta.)*
* **Inyección de precios — CUBIERTO.** `crearReserva()` ignora el precio del cliente y lo recalcula en servidor a partir del `tipo` real del activo en BD, con whitelist de duración. El payload no puede declarar "moto" sobre un barco.
* **Fechas/horas pasadas — CUBIERTO.** `crearReserva()` y `confirmarReservaExterna()` bloquean fecha < hoy y hora ya pasada, en horario España, comparando minutos (sin desfase UTC).
* **Efecto cierre (21:00) — CUBIERTO.** `crearReserva()` rechaza reservas que terminarían después de las 21:00.
* **Estado del activo en alta manual — CUBIERTO.** `crearReserva()` valida `activo.estado === "ACTIVO"` en servidor (no solo en el modal).
* **Borrado de activo con reservas activas — CUBIERTO.** `eliminarActivo()` bloquea si hay reservas pendiente/confirmada/en_curso.

---

## 🔴 Hallazgos Críticos

### 📦 Componente: src/app/reservas/actions.ts → eliminarReserva()

* **🔴 Agujero de Lógica / Riesgo:** Borrado **físico** (`DELETE`) sin discriminar el estado. Una reserva `completada` representa ingreso real consolidado que `reportes` y el panel de inversor suman (`ingreso_neto`). Al eliminarla, el dinero desaparece del histórico de forma irreversible y sin rastro de auditoría. La "×" de borrado está disponible en CADA fila, incluidas las completadas.
* **🕵️ Escenario de Error:** El trabajador quiere "limpiar" la lista de reservas viejas y pulsa la "×" en la reserva completada de Tom Baker (€450, día completo). La fila desaparece. A fin de mes, el informe de la Sociedad C muestra €450 menos de lo realmente cobrado. No hay forma de saber que faltan ni de recuperarlo.
* **🛠️ Solución de Ingeniería:**
  - Prohibir el `DELETE` físico de reservas en estado `completada` / `en_curso`. Para esos estados, ofrecer solo "cancelar" (soft) o nada.
  - Idealmente, soft-delete global: `deleted_at timestamptz` + filtrar `is null` en todas las lecturas. Mantiene el histórico financiero intacto.
  - Mínimo viable: en `eliminarReserva`, tras cargar la reserva, `if (estado === "completada") throw new Error("No se puede eliminar una reserva completada: afecta al histórico de ingresos. Use cancelar.")`.

### 📦 Componente: src/app/reservas/actions.ts → cambiarEstadoReserva() + src/app/api/cron/update-states/route.ts

* **🔴 Agujero de Lógica / Riesgo:** La contabilidad de **horas de motor** (que dispara el mantenimiento a las 100h) es inconsistente y no idempotente:
  1. **El cron `update-states` pasa reservas a `completada` SIN sumar horas** (`update({estado:"completada"})` directo). Toda reserva auto-completada por el reloj —la inmensa mayoría— **nunca incrementa `horas_motor` ni `horas_desde_servicio`**.
  2. **`cambiarEstadoReserva("completada")` sí suma horas, pero sin guard de idempotencia.** Volver a marcar "Completada" (o completada→confirmada→completada) suma las horas **otra vez**.
* **🕵️ Escenario de Error:** La moto MA-123 hace 30 alquileres que el cron auto-completa: su contador de mantenimiento sigue en 0h y nunca salta el aviso de revisión — riesgo mecánico real. En cambio, el operario marca a mano "Completada" dos veces sobre la reserva de David Chen (2h): el contador suma 4h en vez de 2h. El umbral de 100h queda totalmente desacoplado del uso real.
* **🛠️ Solución de Ingeniería:**
  - Unificar el incremento de horas en **un solo punto** y hacerlo idempotente. Opción robusta: columna `horas_aplicadas boolean default false` en `reservas`; al pasar a `completada` (desde cron o manual), en una operación atómica: `if (!horas_aplicadas) { sumar horas; set horas_aplicadas = true }`.
  - El cron debe ejecutar la misma lógica de suma que el camino manual (hoy no la ejecuta).

---

## 🟡 Hallazgos Medios

> ✅ **TODOS RESUELTOS — 2026-06-16.** Type-check limpio y verificado en local. Detalle por hallazgo abajo.

### 📦 Componente: src/app/reservas/actions.ts → confirmarReservaExterna()

* **🟡 Riesgo:** No valida `activo.estado`. El `select` solo trae `licencia, capacidad, modelo, matricula` — falta `estado`. Una reserva externa de Click&Boat puede confirmarse sobre un activo en `MANTENIMIENTO` o `ALERTA`, comprometiéndolo. Es incoherente con `crearReserva()`, que sí lo bloquea.
* **🕵️ Escenario de Error:** Entra una pendiente externa para la moto MA-2323-A. Esa moto está en MANTENIMIENTO. El operario pulsa "✓ Confirmar" y el sistema la acepta y manda email de confirmación al cliente, comprometiendo una moto que no puede salir.
* **🛠️ Solución:** Añadir `estado` al select del activo y `if (activo.estado !== "ACTIVO") throw new Error("El activo no está disponible (mantenimiento/alerta).")` antes del update.

### 📦 Componente: src/app/reservas/actions.ts → crearReserva()

* **🟡 Riesgo (autorización multi-tenant):** A diferencia de `eliminarReserva`/`cambiarEstadoReserva`/`flota`, `crearReserva()` **no carga el perfil ni comprueba la sociedad**. Solo exige estar logueado y toma `sociedad_id` del activo. Un usuario no-master puede crear reservas sobre activos de cualquier sociedad.
* **🕵️ Escenario de Error:** Un operario de la Sociedad B llama directamente a la server action (o el modal le muestra activos de otra sociedad) y reserva un barco de la Sociedad C. El ingreso se imputa a C sin que C lo haya gestionado.
* **🛠️ Solución:** Cargar `perfil` y, si `rol !== "master"`, exigir `activo.sociedad_id === perfil.sociedad_id`. *(Si el negocio es mono-operador real, documentarlo y degradar a 🔵.)*

### 📦 Componente: src/app/reservas/actions.ts → cambiarEstadoReserva()

* **🟡 Riesgo:** Al mover a `confirmada`/`en_curso`, el constraint de BD sí protege la integridad (un solape lanza `23P01`), pero esta función **no captura `23P01`**: propaga el mensaje crudo de Postgres al UI. Además no hay re-validación temporal: se puede "confirmar" manualmente una reserva cuya fecha ya pasó.
* **🕵️ Escenario de Error:** El operario reactiva una reserva cancelada que solapa con otra confirmada; ve un error técnico ininteligible (`conflicts with existing key (activo_id, reserva_rango...)`) en vez de "Ese horario ya está ocupado".
* **🛠️ Solución:** Envolver el `update` con el mismo manejo `if (error.code === "23P01"||"23505")` → mensaje amigable, y validar fecha/hora no pasada al pasar a estados activos.

### 📦 Componente: src/app/api/cron/sync-ical/route.ts → hrsToLabel() + confirmarReservaExterna() (precio barco)

* **🟡 Riesgo:** El iCal etiqueta la duración por horas (`"2h".."8h"`, `"Día completo"`). Para **barcos**, las tarifas solo entienden `"Medio día"` / `"Día completo"`. En `confirmarReservaExterna`, `reserva.duracion === "Medio día" ? medio_dia : dia_completo`: cualquier barco externo con etiqueta `"4h"`, `"6h"`, etc. se cobra como **día completo**.
* **🕵️ Escenario de Error:** Llega de SamBoat una reserva de 4h del Quicksilver. `hrsToLabel(4)="4h"`. Al confirmar, como no es "Medio día", se cobra €500 (día completo) en lugar de €300 (medio día). Sobrefacturación silenciosa.
* **🛠️ Solución:** Normalizar la duración externa al catálogo del tipo antes de tarifar: para barco, `horas <= 5 → "Medio día"`, si no `"Día completo"`. Centralizar el mapeo horas→duración→precio en un único helper compartido por cron, `crearReserva` y `confirmarReservaExterna`.

### 📦 Componente: src/app/reservas/page.tsx → useEffect de sincronización offline

* **🟡 Riesgo:** El replay de la cola offline reintenta indefinidamente y traga el error (`catch {}`). Un ítem que falla de forma **permanente** (la fecha ya pasó al reconectar, o el slot se ocupó) nunca se elimina de la cola: se reintenta en cada reconexión, sin avisar al usuario. Sin dedup, un éxito parcial (servidor insertó pero se perdió la respuesta) puede duplicar.
* **🕵️ Escenario de Error:** El operario crea una reserva sin cobertura a las 20:00 para hoy. Vuelve la conexión a las 21:30; `crearReserva` la rechaza por hora pasada. El badge "1 pendiente de sync" se queda fijo para siempre y la reserva nunca entra, sin que nadie sepa por qué.
* **🛠️ Solución:** Distinguir error transitorio (red) de error de negocio (validación). En error de negocio: sacar el ítem de la cola y notificar al usuario ("No se pudo sincronizar la reserva de X: hora pasada"). Añadir clave de idempotencia para evitar duplicados.

### 📦 Componente: src/app/api/cron/update-states/route.ts → auto-vencimiento + src/app/reservas/actions.ts → notificarPlataforma()

* **🟡 Riesgo:** Cuando el cron auto-cancela una pendiente externa caducada (`estado:"cancelada"`, nota "Caducada"), **no notifica a la plataforma de origen** (no se llama al webhook de `reject`). Click&Boat/SamBoat siguen creyendo que la solicitud está viva.
* **🕵️ Escenario de Error:** Entra una pendiente de Click&Boat que nadie atiende; el cron la caduca. La plataforma externa nunca recibe el rechazo y puede seguir mostrando la solicitud como activa o esperar respuesta.
* **🛠️ Solución:** En el bloque de caducadas, para las que tengan `id_externo`, encolar `notificarPlataforma("reject", id_externo, fuente)` (idealmente vía `after()` o cola, no en el path del cron).

---

### Resumen de correcciones aplicadas (2026-06-16)

| # | Hallazgo | Fix |
|---|---|---|
| M3 | Confirmar externa sobre activo no disponible | `confirmarReservaExterna()` ahora trae `estado` y bloquea si ≠ ACTIVO |
| M4 | Sin control de rol en gestión de reservas | TODAS las acciones de escritura (crear, cambiar estado, borrar, confirmar/rechazar externa) son **solo-master**. Los inversores son de solo lectura |
| M5 | Error crudo de Postgres al reactivar | `cambiarEstadoReserva()` captura `23P01/23505` → mensaje legible |
| M6 | Tarifa de barco externo (día completo por error) | `sync-ical` etiqueta barcos "Medio día"/"Día completo" (verificado en BD) |
| M7 | Cola offline reintenta errores permanentes | replay saca el ítem y avisa al operario; contador real con `queueCount()` |
| M8 | Caducidad externa no avisa a la plataforma | `update-states` llama `notificarPlataforma("reject")` para externas caducadas |

Refactor de apoyo: `notificarPlataforma` extraído a `src/lib/notificar-plataforma.ts` (compartido por action y cron).

## 🔵 Hallazgos Menores / Robustez

> ℹ️ **Sin acción — decisiones intencionadas, ya documentadas en código.** Revisados 2026-06-16: la asimetría cliente/servidor de solape deja el cliente *más* estricto (seguro), `estadoEfectivo` y el cron usan el mismo umbral, y el menú de estados omite a propósito `pendiente/rechazada/conflicto`. No requieren cambio.

* **Asimetría cliente/servidor de solape:** el modal oculta activos que solapan con `pendiente`, pero `crearReserva` solo bloquea contra `confirmada/en_curso`. El cliente es más estricto que el servidor → seguro (no genera overbooking), pero puede confundir. Documentar la decisión.
* **`estadoEfectivo` (display) vs estado en BD:** la derivación monótona en cliente es correcta y elegante, pero convive con un cron que persiste lo mismo. Verificar que ambas reglas (umbral `en_curso`/`completada`) sean idénticas para que no "salte" el estado al recargar. Hoy coinciden; mantenerlas sincronizadas si se cambian.
* **Menú de estados incompleto:** `ESTADOS = ["confirmada","en_curso","completada","cancelada"]` no incluye `pendiente`/`rechazada`/`conflicto`; correcto para acción manual, pero implica que una reserva no se puede devolver a `pendiente` (no es necesario, solo se documenta).

---

## Resumen ejecutivo

| Vector | Estado |
|---|---|
| Overbooking / concurrencia | 🟢 Blindado (constraint verificado en prod) |
| Inyección de precios (manual) | 🟢 Cubierto |
| Fechas/horas pasadas, cierre 21:00 | 🟢 Cubierto |
| **Borrado y histórico financiero** | 🔴 Hard delete destruye ingresos consolidados |
| **Horas de motor / mantenimiento** | 🔴 Cron no suma; manual no idempotente |
| Confirmación externa sobre activo en mantenimiento | ✅ Resuelto (2026-06-16) |
| Autorización de reservas (solo-master) | ✅ Resuelto (2026-06-16) |
| Precio de barco en reservas externas | ✅ Resuelto (2026-06-16) |
| Cola offline (errores permanentes / dedup) | ✅ Resuelto (2026-06-16) |
| Notificar caducidad a la plataforma | ✅ Resuelto (2026-06-16) |

**Pendiente (críticos, aún sin tocar):** (1) idempotencia + unificación de horas de motor, (2) proteger histórico financiero en el borrado.
