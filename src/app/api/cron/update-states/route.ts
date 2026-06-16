import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { notificarPlataforma } from "@/lib/notificar-plataforma";

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = request.headers.get("authorization");
    if (auth !== `Bearer ${secret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const supabase = createAdminClient();
  const now = new Date();

  const todaySpain = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(now);
  const timeSpain  = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Madrid", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(now);
  const [h, m] = timeSpain.split(":").map(Number);
  const nowMins = h * 60 + m;

  // Incluir ayer para capturar reservas que terminaron después de la medianoche
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdaySpain = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(yesterday);

  const { data: reservas, error } = await supabase
    .from("reservas")
    .select("id, fecha, hora, horas_consumidas, estado, activo_id, horas_aplicadas")
    .in("estado", ["confirmada", "en_curso"])
    .gte("fecha", yesterdaySpain);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const toEnCurso:   number[] = [];
  const toCompletada: number[] = [];

  for (const r of reservas ?? []) {
    const [rH, rM]  = (r.hora ?? "09:00").split(":").map(Number);
    const startMins = rH * 60 + rM;
    const endMins   = startMins + (r.horas_consumidas ?? 4) * 60;

    if (r.estado === "confirmada") {
      if (r.fecha < todaySpain) {
        toCompletada.push(r.id);               // fecha pasada → completada directamente
      } else if (r.fecha === todaySpain && startMins <= nowMins) {
        toEnCurso.push(r.id);                  // hoy, hora de inicio alcanzada
      }
    } else if (r.estado === "en_curso") {
      if (r.fecha < todaySpain || (r.fecha === todaySpain && endMins <= nowMins)) {
        toCompletada.push(r.id);               // hora de fin alcanzada
      }
    }
  }

  if (toEnCurso.length > 0) {
    await supabase.from("reservas").update({ estado: "en_curso" }).in("id", toEnCurso);
  }
  if (toCompletada.length > 0) {
    await supabase.from("reservas").update({ estado: "completada" }).in("id", toCompletada);

    // Sumar horas de motor a cada activo — misma lógica que cambiarEstadoReserva().
    // El flag horas_aplicadas garantiza idempotencia si el cron corre dos veces o el
    // operario completa manualmente una reserva que el cron ya procesó.
    const sinAplicar = (reservas ?? []).filter(
      r => toCompletada.includes(r.id) && !r.horas_aplicadas && r.activo_id && r.horas_consumidas,
    );

    if (sinAplicar.length > 0) {
      // Agrupar horas por activo (un activo puede tener varias reservas que completan a la vez)
      const horasPorActivo = new Map<string, number>();
      for (const r of sinAplicar) {
        horasPorActivo.set(r.activo_id, (horasPorActivo.get(r.activo_id) ?? 0) + (r.horas_consumidas ?? 0));
      }

      // Leer contadores actuales y actualizar cada activo
      const activoIds = [...horasPorActivo.keys()];
      const { data: activos } = await supabase
        .from("activos")
        .select("id, horas_motor, horas_desde_servicio")
        .in("id", activoIds);

      await Promise.allSettled([
        ...( activos ?? []).map(a =>
          supabase.from("activos").update({
            horas_motor:        (a.horas_motor        ?? 0) + (horasPorActivo.get(a.id) ?? 0),
            horas_desde_servicio: (a.horas_desde_servicio ?? 0) + (horasPorActivo.get(a.id) ?? 0),
          }).eq("id", a.id),
        ),
        // Marcar todas las reservas como horas ya aplicadas
        supabase.from("reservas").update({ horas_aplicadas: true }).in("id", sinAplicar.map(r => r.id)),
      ]);
    }
  }

  // Auto-vencimiento: cualquier reserva pendiente (externa o Manual) cuyo horario ya pasó y
  // nadie atendió → se cancela. Incluye las de hoy cuya hora de fin ya terminó, no solo días
  // anteriores. Se reutiliza 'cancelada' (ya en el CHECK constraint de la DB).
  const { data: vencidas } = await supabase
    .from("reservas")
    .select("id, fecha, hora, horas_consumidas, fuente, id_externo")
    .eq("estado", "pendiente")
    .lte("fecha", todaySpain);

  const caducadasObjs = (vencidas ?? [])
    .filter(r => {
      if (r.fecha < todaySpain) return true;            // día anterior → vencida
      const [rH, rM]  = (r.hora ?? "09:00").split(":").map(Number);
      const endMins   = rH * 60 + rM + (r.horas_consumidas ?? 4) * 60;
      return endMins <= nowMins;                          // hoy, pero su franja ya terminó
    });
  const caducadas = caducadasObjs.map(r => r.id);
  if (caducadas.length > 0) {
    await supabase
      .from("reservas")
      .update({ estado: "cancelada", notas: "Caducada automáticamente: pendiente no atendida" })
      .in("id", caducadas);

    // Avisar a la plataforma de origen (Click&Boat / SamBoat) de las externas que caducan,
    // para que no sigan considerándolas una solicitud viva. Las internas no tienen id_externo.
    await Promise.allSettled(
      caducadasObjs
        .filter(r => r.id_externo)
        .map(r => notificarPlataforma("reject", r.id_externo, r.fuente ?? "SamBoat")),
    );
  }

  return NextResponse.json({
    ok: true,
    en_curso:        toEnCurso.length,
    completada:      toCompletada.length,
    caducadas:       caducadas.length,
    horas_aplicadas: (reservas ?? []).filter(r => toCompletada.includes(r.id) && !r.horas_aplicadas).length,
    timestamp:       now.toISOString(),
  });
}
