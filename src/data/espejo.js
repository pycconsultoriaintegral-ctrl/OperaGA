import { supabase } from '../lib/supabaseClient.js';
import { TABLAS, TABLAS_SYNCABLES } from '../lib/columnMap.js';

/* ══════════════════════════════════════════════════════════════════════════
   ESPEJO LOCAL · descargar de Supabase solo lo que cambió

   Antes cada refresco (cada 3 min, al volver a la pestaña y con cada cambio de
   otra persona) bajaba TODAS las tablas completas. Eso agotó la cuota de
   transferencia (egress) del proyecto y Supabase suspendió el servicio.

   Ahora la primera carga trae todo y se guarda aquí tal como llegó. Los
   refrescos siguientes piden, por tabla:
     1. las filas con `updated_at` posterior a la última conocida, y
     2. la cantidad total de filas (petición HEAD, sin cuerpo).
   Tras fusionar (1), el espejo contiene todas las filas del servidor más, a lo
   sumo, alguna ya borrada. Por eso, si la cantidad coincide, son iguales; y si
   no coincide, se vuelve a descargar esa tabla, y solo esa.

   El historial se sigue cargando completo a propósito: los compensatorios y la
   liquidación se calculan sobre él y recortarlo cambiaría los saldos.
   ══════════════════════════════════════════════════════════════════════════ */
const PAGINA = 1000;

/* La Data API corta toda respuesta en "Max rows" (1000 por defecto) sin avisar.
   Se pide por páginas hasta agotar la tabla, ordenando por `id` para que el
   paginado sea estable. Con `desdeFecha` trae solo lo modificado desde ahí. */
export async function traerTodo(tabla, columnas = '*', desdeFecha = null){
  const filas = [];
  for (let desde = 0; ; desde += PAGINA) {
    let q = supabase.from(tabla).select(columnas);
    if (desdeFecha) q = q.gte('updated_at', desdeFecha);
    const { data, error } = await q
      .order('id', { ascending: true }).range(desde, desde + PAGINA - 1);
    if (error) return { data: null, error };
    filas.push(...(data || []));
    if (!data || data.length < PAGINA) break;   // última página
  }
  return { data: filas, error: null };
}

// `updated_at` es la hora de INICIO de la transacción: una que empezó antes
// puede confirmarse después. El margen evita saltarse esas filas.
const MARGEN_MS = 2 * 60 * 1000;

export const EMPLEADOS_PUBLICO = 'empleadosPublico';
export const CLAVES = [...TABLAS_SYNCABLES, EMPLEADOS_PUBLICO];

const origen = clave => clave === EMPLEADOS_PUBLICO
  ? { table: 'empleados_publico', columnas: '*' }
  : { table: TABLAS[clave].table, columnas: TABLAS[clave].columnas || '*' };

export function crearEspejo(){
  const tablas = {};   // clave → Map(id → fila cruda)

  const marca = filas => {
    let max = 0;
    for (const f of filas.values()) max = Math.max(max, Date.parse(f.updated_at) || 0);
    return max ? new Date(max - MARGEN_MS).toISOString() : null;
  };

  async function descargar(clave){
    const { table, columnas } = origen(clave);
    const { data, error } = await traerTodo(table, columnas);
    if (error) throw error;
    tablas[clave] = new Map(data.map(f => [f.id, f]));
    return true;
  }

  /** Pone al día una tabla. Devuelve true si algo cambió en el espejo. */
  async function actualizar(clave){
    const desde = tablas[clave] && marca(tablas[clave]);
    if (!desde) return descargar(clave);

    const { table, columnas } = origen(clave);
    let cambio = false;
    // Segundo intento: alguien pudo insertar justo entre las dos peticiones.
    for (let intento = 0; intento < 2; intento++) {
      const { data, error } = await traerTodo(table, columnas, desde);
      if (error) throw error;
      const filas = tablas[clave];
      for (const f of data) {
        if (filas.get(f.id)?.updated_at === f.updated_at) continue;
        filas.set(f.id, f);
        cambio = true;
      }
      const { count, error: errorCuenta } = await supabase.from(table)
        .select('id', { count: 'exact', head: true });
      if (errorCuenta) throw errorCuenta;
      if (count === filas.size) return cambio;
    }
    return descargar(clave);   // hubo borrados que no nos avisaron
  }

  return {
    actualizar,
    /** Borrado avisado por Realtime: evita volver a bajar la tabla completa. */
    quitar(clave, id){ return !!tablas[clave]?.delete(id); },
    filas(clave){
      const { fromRow } = TABLAS[clave === EMPLEADOS_PUBLICO ? 'empleados' : clave];
      return [...(tablas[clave]?.values() || [])].map(fromRow);
    }
  };
}
