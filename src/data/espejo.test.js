import { describe, it, expect, vi, beforeEach } from 'vitest';

/* Servidor falso con lo que usa el espejo: filtro por updated_at, paginado,
   conteo HEAD y selección de columnas. Registra cuántas filas "viajan". */
const servidor = {};
let descargadas = 0;
let alContar = null;

function query(tabla){
  let desdeFecha = null, rango = [0, 999], head = false, columnas = '*';
  const q = {
    select(c, o){ columnas = c; head = !!o?.head; return q; },
    gte(_, v){ desdeFecha = Date.parse(v); return q; },
    order(){ return q; },
    range(a, b){ rango = [a, b]; return q; },
    then(res, rej){
      let filas = [...(servidor[tabla] || [])].sort((a, b) => a.id < b.id ? -1 : 1);
      if (head) {
        const count = filas.length;
        return Promise.resolve({ data: null, count, error: null }).then(res, rej);
      }
      if (desdeFecha) filas = filas.filter(f => Date.parse(f.updated_at) >= desdeFecha);
      const data = filas.slice(rango[0], rango[1] + 1).map(f => columnas === '*' ? { ...f }
        : Object.fromEntries(columnas.split(',').map(c => [c, f[c]])));
      descargadas += data.length;
      const r = Promise.resolve({ data, error: null }).then(res, rej);
      if (alContar) { const f = alContar; alContar = null; f(); }   // cambio ajeno entre peticiones
      return r;
    }
  };
  return q;
}
vi.mock('../lib/supabaseClient.js', () => ({ supabase: { from: query } }));

const { crearEspejo } = await import('./espejo.js');
const { TABLAS } = await import('../lib/columnMap.js');

const t = min => new Date(Date.UTC(2026, 8, 1, 0, min)).toISOString();
const turno = (id, min, tur = 'DIA') =>
  ({ id, empleado_id: 'e1', fecha: '2026-09-01', turno_id: tur, updated_at: t(min) });
const ids = e => e.filas('horarios').map(h => h.id).sort();

describe('espejo · solo baja lo que cambió', () => {
  let espejo;
  beforeEach(async () => {
    servidor.horarios = Array.from({ length: 4008 }, (_, i) => turno(`h${String(i).padStart(5, '0')}`, i));
    alContar = null;
    espejo = crearEspejo();
    await espejo.actualizar('horarios');
    descargadas = 0;
  });

  it('sin cambios no vuelve a descargar la tabla', async () => {
    expect(await espejo.actualizar('horarios')).toBe(false);
    expect(descargadas).toBeLessThan(10);      // solo el margen de seguridad
    expect(espejo.filas('horarios')).toHaveLength(4008);
  });

  it('trae inserciones y ediciones ajenas', async () => {
    servidor.horarios[5] = { ...servidor.horarios[5], turno_id: 'NOC', updated_at: t(5000) };
    servidor.horarios.push(turno('nuevo', 5001));
    expect(await espejo.actualizar('horarios')).toBe(true);
    expect(espejo.filas('horarios').find(h => h.id === 'h00005').tur).toBe('NOC');
    expect(ids(espejo)).toContain('nuevo');
    expect(descargadas).toBeLessThan(10);
  });

  it('detecta un borrado que nadie avisó', async () => {
    servidor.horarios.splice(10, 1);
    expect(await espejo.actualizar('horarios')).toBe(true);
    expect(ids(espejo)).not.toContain('h00010');
  });

  it('detecta un borrado compensado por una inserción', async () => {
    servidor.horarios.splice(10, 1);
    servidor.horarios.push(turno('nuevo', 5001));
    await espejo.actualizar('horarios');
    expect(ids(espejo)).toEqual(servidor.horarios.map(h => h.id).sort());
  });

  it('un borrado avisado por Realtime no obliga a bajar la tabla', async () => {
    servidor.horarios.splice(10, 1);
    expect(espejo.quitar('horarios', 'h00010')).toBe(true);
    await espejo.actualizar('horarios');
    expect(descargadas).toBeLessThan(10);
    expect(espejo.filas('horarios')).toHaveLength(4007);
  });

  it('una inserción entre la descarga y el conteo no provoca descarga completa', async () => {
    alContar = () => servidor.horarios.push(turno('justo', 5001));
    await espejo.actualizar('horarios');
    expect(ids(espejo)).toContain('justo');
    expect(descargadas).toBeLessThan(20);
  });
});

describe('asistencia · la foto no se descarga ni se borra', () => {
  it('no viaja al cargar', async () => {
    servidor.asistencia = [{ id: 'a1', fecha: '2026-09-01', foto_url: 'data:image/jpeg;base64,AAAA', updated_at: t(1) }];
    const espejo = crearEspejo();
    await espejo.actualizar('asistencia');
    expect(espejo.filas('asistencia')[0].foto).toBeUndefined();
  });
  it('editar sin foto nueva no toca la guardada', () => {
    expect(TABLAS.asistencia.toRow({ id: 'a1', foto: undefined })).not.toHaveProperty('foto_url');
  });
  it('una foto nueva sí se guarda', () => {
    expect(TABLAS.asistencia.toRow({ foto: 'data:x' }).foto_url).toBe('data:x');
  });
});
