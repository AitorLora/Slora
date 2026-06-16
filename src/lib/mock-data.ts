// Catálogo de negocio: tipos, tarifas y duraciones. Los datos reales (activos,
// reservas, sociedades) viven en Supabase; aquí solo queda la configuración estática.

export type AssetType = "moto" | "barco";
export type BookingStatus = "pendiente" | "confirmada" | "en_curso" | "completada" | "cancelada";
export type BarcoCategoria = "con_licencia" | "sin_licencia_6" | "sin_licencia_7";

export interface Booking {
  id: number;
  activo_id: string;
  activo_nombre: string;
  sociedad_id: string;
  sociedad_nombre: string;
  tipo: AssetType;
  cliente: string;
  fecha: string;
  hora: string;
  duracion: string;
  horas_consumidas: number;
  ingreso_neto: number;
  fuente: string;
  estado: BookingStatus;
  notas?: string;
}

// ── Tarifas motos (por horas) ─────────────────────────────────────────
export const TARIFAS_MOTO: Record<string, number> = {
  "2h": 100,
  "4h": 150,
  "6h": 200,
  "8h": 250,
};

export const DURACIONES_MOTO = ["2h", "4h", "6h", "8h"];

export const HORAS_CONSUMIDAS: Record<string, number> = {
  "2h": 2, "4h": 4, "6h": 6, "8h": 8,
  "Medio día": 4, "Día completo": 8,
};

// ── Tarifas barcos (por periodo) ──────────────────────────────────────
export interface TarifaBarco {
  label: string;
  capacidad: number;
  licencia: boolean;
  medio_dia: number;
  dia_completo: number;
  descripcion: string;
}

export const TARIFAS_BARCO: Record<BarcoCategoria, TarifaBarco> = {
  con_licencia:   { label: "Con licencia",      capacidad: 7, licencia: true,  medio_dia: 300, dia_completo: 500, descripcion: "Con licencia · 7 personas" },
  sin_licencia_6: { label: "Sin licencia · 6p", capacidad: 6, licencia: false, medio_dia: 250, dia_completo: 400, descripcion: "Sin licencia · 6 personas" },
  sin_licencia_7: { label: "Sin licencia · 7p", capacidad: 7, licencia: false, medio_dia: 300, dia_completo: 450, descripcion: "Sin licencia · 7 personas" },
};

export const DURACIONES_BARCO = ["Medio día", "Día completo"];

export const FUENTES = [
  "Manual",
  "Teléfono",
  "WhatsApp",
  "Directo",
  "Airbnb",
  "GetYourGuide",
  "Viator",
];
