// Notificación saliente a la plataforma de origen (Click&Boat / SamBoat) de una
// acción del operario sobre una reserva externa: confirmación o rechazo.
//
// Se extrae a un lib compartido para poder llamarlo tanto desde las server actions
// (confirmar/rechazar manualmente) como desde el cron de auto-vencimiento, que debe
// avisar a la plataforma de que una pendiente caducada queda rechazada.

export async function notificarPlataforma(
  action: "confirm" | "reject",
  id_externo: string | null,
  fuente: string,
): Promise<void> {
  if (!id_externo) return; // sin UID externo no hay nada que notificar (reserva interna)

  const webhookUrl = fuente === "Click&Boat"
    ? process.env.CLICKANDBOAT_WEBHOOK_URL
    : process.env.SAMBOAT_WEBHOOK_URL;
  const apiKey = fuente === "Click&Boat"
    ? process.env.CLICKANDBOAT_API_KEY
    : process.env.SAMBOAT_API_KEY;

  if (!webhookUrl) {
    console.warn(`[${fuente}] Webhook URL no configurada — ${action} omitido`);
    return;
  }

  await fetch(webhookUrl, {
    method:  "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ action, booking_uid: id_externo }),
  });
}
