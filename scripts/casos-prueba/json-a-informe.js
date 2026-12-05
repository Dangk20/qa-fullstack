#!/usr/bin/env node
/**
 * json-a-informe.js — Genera el INFORME DE DISEÑO (.md) de una entrega de casos de prueba
 * (skill `casos-de-prueba`, comando `/generar-casos`), a partir del MISMO JSON que alimenta
 * el .xlsx. Se genera SIEMPRE junto al .xlsx y queda en la carpeta del módulo; el QA lo abre
 * solo si quiere revisar el porqué del diseño (cobertura por capas, riesgo, calidad de la HU,
 * preguntas). No se edita a mano: se regenera con cada corrida.
 *
 * Uso:  node scripts/casos-prueba/json-a-informe.js <in.json> <out.md>
 *
 * Forma del JSON (objeto; guía §"Informe de diseño"):
 * {
 *   modulo, fecha,
 *   hus: [{
 *     id, titulo, estado, funcionalidad,
 *     criterios:  [{ id, texto, estado: 'comprobable'|'ambiguo', nota }],
 *     capas:      [{ capa, items: [{ texto, casos: [CASO-ID] }], fuera_de_alcance }],
 *     hallazgos:  [{ severidad: 'alta'|'media'|'baja', texto }],
 *     preguntas:  [{ para: 'Analista'|'Dev', texto, casos: [CASO-ID] }],
 *     no_cubierto:[{ texto, razon }]
 *   }],
 *   casos: [{ id, nombre, proposito, hus, funcionalidad, criterios: ['CA1'], riesgo,
 *             tecnica, depende_de: [CASO-ID], ...campos del .xlsx }]
 * }
 * Un JSON viejo (array de casos) también sirve: el informe sale solo con lo que se puede
 * derivar de los casos y avisa qué secciones faltan.
 */
const fs = require('fs');
const path = require('path');

const TIPOS = ['Feliz', 'Negativo', 'Alterno', 'Integración'];
const RIESGOS = ['Alto', 'Medio', 'Bajo'];
const ICONO_SEV = { alta: '🔴 alta', media: '🟡 media', baja: '⚪ baja' };

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const tabla = (enc, filas) =>
  filas.length
    ? [`| ${enc.join(' | ')} |`, `|${enc.map(() => '---').join('|')}|`, ...filas.map((f) => `| ${f.map(esc).join(' | ')} |`)].join('\n')
    : '_Nada que reportar._';

function normalizar(data) {
  if (Array.isArray(data)) return { modulo: '', fecha: '', hus: [], casos: data, legado: true };
  return { modulo: data.modulo || '', fecha: data.fecha || '', hus: data.hus || [], casos: data.casos || [], legado: false };
}

function tipoDe(c) {
  const m = String(c.nombre || '').match(/^\[(Feliz|Negativo|Alterno|Integraci[oó]n)\]/i);
  if (!m) return 'Sin tipo';
  const t = m[1].toLowerCase();
  return t.startsWith('integ') ? 'Integración' : t[0].toUpperCase() + t.slice(1);
}

function riesgoDe(c) {
  if (c.riesgo) return String(c.riesgo).replace(/^Riesgo-/i, '').replace(/^./, (x) => x.toUpperCase());
  const m = String(c.proposito || '').match(/Riesgo-(Alto|Medio|Bajo)/i);
  return m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : 'Sin riesgo';
}

const autoDe = (c) => (String(c.proposito || '').match(/Auto-[A-D]/) || ['—'])[0];
const casosDeHu = (casos, hu) => casos.filter((c) => (c.hus || []).some((h) => String(h).startsWith(String(hu.id))));

/**
 * De qué casos depende uno: `depende_de` si viene; si no, los IDs de otros casos del lote que
 * nombra su `[PRECONDICIÓN]` («Depende de: FIC-CIERRE-01 (crea …)»).
 */
function dependenciasDe(c, todos) {
  if ((c.depende_de || []).length) return c.depende_de;
  const txt = String(c.preconditions || '');
  if (!/depende de/i.test(txt)) return [];
  return todos.map((o) => o.id).filter((id) => id !== c.id && new RegExp(`\\b${id}\\b`).test(txt));
}

const archivoCaso = (id) => `${id}.md`;
const slug = (t) => String(t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Propiedades YAML al inicio del .md. Obsidian las muestra como «Properties» y sus `tags` sirven
 * para filtrar y colorear la vista de grafo (p. ej. color por riesgo/alto).
 */
function frontmatter(props) {
  const val = (v) => (Array.isArray(v) ? `[${v.map((x) => JSON.stringify(String(x))).join(', ')}]` : JSON.stringify(String(v)));
  const lineas = Object.entries(props).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length));
  return `---\n${lineas.map(([k, v]) => `${k}: ${val(v)}`).join('\n')}\n---\n\n`;
}
const enlaceCaso = (id) => `[${id}](${archivoCaso(id)})`;

/**
 * Precondiciones como nodos compartidos entre módulos. Cada caso declara en `precondiciones` qué
 * necesita que exista antes y cómo se genera; el nodo vive en `Casos de Prueba/_precondiciones/`
 * (fuera del informe del módulo) para que Obsidian conecte los grafos de TODOS los módulos: el
 * mismo nodo «LDC · Comisión liquidada» lo enlazan los casos de LDC y los de FyC.
 *
 * estado: 'api' (siembra por API lista) · 'ui' (solo hay un spec/POM por UI: migrar a API) ·
 *         'caso' (hay caso diseñado, sin automatizar) · 'brecha' (no hay nada: se genera el caso
 *         desde la HU productora y se automatiza).
 * No existe un estado «puede preexistir»: los borrados de base de datos dejan sin piso a quien da por
 * hecho un registro. Lo que se elige de un combo se marca con `seleccion: true` y su estado sigue
 * diciendo cómo se genera (si no hay siembra por API, es brecha). El legado `insumo` se lee como brecha.
 */
const ESTADO_PRE = {
  api: '✅ automatizada por API',
  ui: '🟡 automatizada solo por UI — migrar a API',
  caso: '🟡 caso diseñado, sin automatizar',
  brecha: '❌ brecha — generar el caso y automatizarlo',
};
const normalizarPre = (p) => (p.estado === 'insumo' ? { ...p, estado: 'brecha', seleccion: true } : p);
const etiquetaPre = (p) => `${ESTADO_PRE[p.estado] || p.estado}${p.seleccion ? ' · se elige en un combo' : ''}`;
const archivoPre = (p) => `${p.id}.md`;
const RUTA_PRE = '../../_precondiciones';
const enlacePre = (p) => `[${p.nombre || p.id}](${RUTA_PRE}/${archivoPre(p)})`;

const RUTA_MOD = '../../_modulos';
const archivoModulo = (m) => `${slug(m)}.md`;

/**
 * Orden de construcción: topológico por `requiere` (raíces primero). En un repo sin nada, todo es
 * brecha y este orden dice por dónde empezar (p. ej. terceros → negocios → cálculos → facturación).
 * Un ciclo no rompe: lo que quede se agrega al final marcado.
 */
function ordenConstruccion(pres) {
  const porId = new Map(pres.map((p) => [p.id, p]));
  const hecho = new Set();
  const orden = [];
  let avanzo = true;
  while (orden.length < pres.length && avanzo) {
    avanzo = false;
    for (const p of pres) {
      if (hecho.has(p.id)) continue;
      const req = (p.requiere || []).filter((r) => porId.has(r));
      if (req.every((r) => hecho.has(r))) {
        const nivel = req.length ? Math.max(...req.map((r) => orden.find((o) => o.p.id === r).nivel)) + 1 : 1;
        orden.push({ p, nivel });
        hecho.add(p.id);
        avanzo = true;
      }
    }
  }
  for (const p of pres) if (!hecho.has(p.id)) orden.push({ p, nivel: '⚠️ ciclo' });
  return orden;
}

/** Junta las precondiciones del lote por id (una misma precondición la piden varios casos). */
function precondicionesDelLote(d) {
  const mapa = new Map();
  for (const c of d.casos) {
    for (const p of (c.precondiciones || []).map(normalizarPre)) {
      const prev = mapa.get(p.id) || { ...p, casos: [] };
      prev.casos.push(c.id);
      mapa.set(p.id, { ...prev, ...p, casos: prev.casos });
    }
  }
  return [...mapa.values()];
}

/** .md del nodo de precondición; `previos` = casos de otros módulos que ya lo usaban. */
function armarPrecondicion(p, modulo, previos = []) {
  const usan = [...new Set([...previos, ...p.casos.map((id) => `${modulo}/${id}`)])].sort();
  const fm = frontmatter({
    precondicion: p.id, estado: p.estado, modulo_productor: p.modulo, hu_productora: p.hu, requiere: p.requiere || [],
    necesitada_por: usan,
    tags: ['precondicion', `estado/${p.estado}`, ...(p.modulo ? [`modulo/${slug(p.modulo)}`] : [])],
  });
  const out = [];
  out.push(`# ${p.nombre || p.id}`);
  out.push(`**${etiquetaPre(p)}** · Módulo que la produce: ${p.modulo ? `[${p.modulo}](../_modulos/${archivoModulo(p.modulo)})` : '—'} · HU productora: ${p.hu || '—'}`);
  if ((p.requiere || []).length) out.push(`**Requiere antes:** ${p.requiere.map((r) => `[${r}](${r}.md)`).join(', ')}`);
  out.push('## Cómo se genera');
  out.push(p.como || '—');
  if (p.caso) out.push(`Caso que la produce: \`${p.caso}\``);
  if (p.accion) { out.push('## Qué hacer con el vacío'); out.push(p.accion); }
  out.push('## La necesitan');
  out.push(usan.map((u) => {
    const i = u.lastIndexOf('/');
    const carpeta = u.slice(0, i);
    const id = u.slice(i + 1);
    return `- [${id}](../${carpeta}/${archivoCaso(id)}) · ${carpeta.split('/')[0]}`;
  }).join('\n'));
  out.push('---\n_Nodo compartido entre módulos; lo actualiza json-a-informe.js. No se edita a mano._');
  return fm + out.join('\n\n') + '\n';
}

/**
 * Nodo de módulo (Casos de Prueba/_modulos/<modulo>.md): qué precondiciones produce y de qué módulos
 * depende. Se fusiona entre corridas (cada lote aporta lo suyo) leyendo sus propiedades YAML.
 */
function armarModulo(nombre, { produce = [], dependeDe = [] }) {
  const fm = frontmatter({ modulo: nombre, produce, depende_de_modulos: dependeDe, tags: ['modulo'] });
  const out = [`# Módulo · ${nombre}`];
  out.push('## Depende de');
  out.push(dependeDe.map((m) => `- [${m}](${archivoModulo(m)})`).join('\n') || '_Ninguno registrado aún._');
  out.push('## Precondiciones que produce');
  out.push(produce.map((id) => `- [${id}](../_precondiciones/${id}.md)`).join('\n') || '_Ninguna registrada aún._');
  out.push('---\n_Nodo compartido; lo actualiza json-a-informe.js en cada lote. No se edita a mano._');
  return fm + out.join('\n\n') + '\n';
}

const leerLista = (txt, clave) => {
  const m = txt.match(new RegExp(`^${clave}:\\s*(\\[.*\\])\\s*$`, 'm'));
  return m ? JSON.parse(m[1]) : [];
};

/** Un .md por escenario: lo que verifica, sus dependencias en ambos sentidos y sus pasos. */
function armarCaso(c, d) {
  const hus = d.hus.filter((h) => (c.hus || []).some((x) => String(x).startsWith(String(h.id))));
  const criterios = hus.flatMap((h) => (h.criterios || []).filter((ca) => (c.criterios || []).includes(ca.id)));
  const depende = dependenciasDe(c, d.casos);
  const loUsan = d.casos.filter((o) => dependenciasDe(o, d.casos).includes(c.id)).map((o) => o.id);
  const capas = hus.flatMap((h) => (h.capas || []).flatMap((cp) =>
    (cp.items || []).filter((i) => (i.casos || []).includes(c.id)).map((i) => [cp.capa, i.texto])));
  const preguntas = hus.flatMap((h) => (h.preguntas || []).filter((p) => (p.casos || []).includes(c.id)));
  const out = [];
  const huIds = (c.hus || []).map((h) => String(h).split(/\s*·\s*/)[0].trim());
  const fm = frontmatter({
    caso: c.id, tipo: tipoDe(c), riesgo: riesgoDe(c), automatizabilidad: autoDe(c), tecnica: c.tecnica,
    hu: huIds, criterios: c.criterios || [], depende_de: depende,
    precondiciones: (c.precondiciones || []).map((p) => p.id),
    tags: ['caso', `tipo/${slug(tipoDe(c))}`, `riesgo/${slug(riesgoDe(c))}`, ...huIds.map((h) => `hu/${h}`)],
  });
  out.push(`# ${c.id} · ${String(c.nombre || '').replace(/^\[[^\]]+\]\s*/, '')}`);
  out.push(`[← Índice](README.md) · **${tipoDe(c)}** · Riesgo **${riesgoDe(c)}** · ${autoDe(c)} · Técnica: ${c.tecnica || '—'}`);
  out.push(`HU: ${(c.hus || []).join(' ; ') || '—'} · Funcionalidad: ${c.funcionalidad || '—'}`);
  out.push('## Qué verifica');
  out.push(tabla(['Criterio', 'Enunciado'], criterios.map((ca) => [ca.id + (ca.estado === 'ambiguo' ? ' ⚠️ ambiguo' : ''), ca.texto])));
  if (capas.length) { out.push(''); out.push(tabla(['Capa', 'Qué cubre'], capas)); }
  out.push('## Dependencias');
  if ((c.precondiciones || []).length) {
    out.push(tabla(['Precondición', 'Estado', 'Cómo se genera'], c.precondiciones.map(normalizarPre).map((p) => [enlacePre(p), etiquetaPre(p), p.como || '—'])));
  }
  out.push(`- **Depende de:** ${depende.map(enlaceCaso).join(', ') || 'ninguno (siembra su propia data)'}`);
  out.push(`- **Lo usan:** ${loUsan.map(enlaceCaso).join(', ') || 'ninguno'}`);
  if (preguntas.length) {
    out.push('## Preguntas que lo afectan');
    out.push(tabla(['Para', 'Pregunta'], preguntas.map((p) => [p.para, p.texto])));
  }
  out.push('## Precondición');
  out.push(c.preconditions || '—');
  out.push('## Pasos');
  const filas = [];
  if (c.ruta) filas.push(['Ruta', c.ruta, c.ruta_expected || '']);
  (c.steps || []).forEach((st) => {
    const m = String(st.action || '').match(/^(\d+\.|\[[^\]]+\])\s*(.*)$/s);
    filas.push(m ? [m[1].replace(/\.$/, ''), m[2], st.expected || ''] : ['', st.action || '', st.expected || '']);
  });
  out.push(tabla(['#', 'Acción', 'Resultado esperado'], filas));
  out.push('---\n_Generado desde el mismo JSON del .xlsx. No se edita a mano._');
  return fm + out.join('\n\n') + '\n';
}

/** Cobertura de criterios: un criterio está cubierto si al menos un caso lo declara. */
function coberturaCriterios(hu, casos) {
  const criterios = hu.criterios || [];
  const filas = criterios.map((ca) => {
    const ids = casos.filter((c) => (c.criterios || []).includes(ca.id)).map((c) => c.id);
    return { ...ca, casos: ids };
  });
  return { filas, cubiertos: filas.filter((f) => f.casos.length).length, total: filas.length };
}

function seccionHu(hu, todos, ln = (id) => id) {
  const casos = casosDeHu(todos, hu);
  const cc = coberturaCriterios(hu, casos);
  const capas = hu.capas || [];
  const out = [];

  out.push(`## HU ${hu.id} · ${hu.titulo || ''}`);
  out.push(`Estado: ${hu.estado || '—'} · Funcionalidad: ${hu.funcionalidad || '—'}`);

  // 1. Resumen en una línea por capa: nunca "100 %" sin decir de qué.
  out.push('### Cobertura por capas');
  // Un criterio ambiguo con caso cuenta como cubierto, pero su resultado esperado espera respuesta:
  // se dice aparte para que el % no se lea como cobertura firme.
  const ambiguosConCaso = cc.filas.filter((f) => f.estado === 'ambiguo' && f.casos.length).map((f) => f.id);
  const filasCapa = [[
    'Criterios de aceptación',
    cc.total
      ? `${cc.cubiertos} de ${cc.total}${ambiguosConCaso.length ? ` (${ambiguosConCaso.length} esperan respuesta: ${ambiguosConCaso.join(', ')})` : ''}`
      : '—',
    cc.total ? `${pct(cc.cubiertos, cc.total)} %` : '—',
    cc.filas.filter((f) => !f.casos.length).map((f) => f.id).join(', ') || '—',
  ]];
  for (const cp of capas) {
    if (cp.fuera_de_alcance) { filasCapa.push([cp.capa, '—', 'no aplica', cp.fuera_de_alcance]); continue; }
    const items = cp.items || [];
    const ok = items.filter((i) => (i.casos || []).length);
    filasCapa.push([cp.capa, `${ok.length} de ${items.length}`, `${pct(ok.length, items.length)} %`,
      items.filter((i) => !(i.casos || []).length).map((i) => i.texto).join(' · ') || '—']);
  }
  out.push(tabla(['Capa', 'Con caso', '%', 'Falta'], filasCapa));
  if (!capas.length) out.push('\n> ⚠️ Esta HU no declara capas (datos inválidos, bordes, seguridad, no funcional): el % de criterios es lo único medido.');

  // 2. Calidad de la HU (paso 02 del método: revisar criterios antes de diseñar).
  out.push('### Calidad de la HU');
  const ambiguos = (hu.criterios || []).filter((c) => c.estado === 'ambiguo');
  out.push(`Criterios comprobables: ${(hu.criterios || []).length - ambiguos.length} de ${(hu.criterios || []).length}.`);
  if (ambiguos.length) out.push(tabla(['Criterio', 'Por qué es ambiguo'], ambiguos.map((a) => [a.id, a.nota || a.texto])));
  if ((hu.hallazgos || []).length) {
    out.push('');
    out.push(tabla(['Severidad', 'Hallazgo'], hu.hallazgos.map((h) => [ICONO_SEV[h.severidad] || h.severidad, h.texto])));
  }

  // 3. Trazabilidad criterio → casos.
  out.push('### Criterio → casos');
  out.push(tabla(['Criterio', 'Enunciado', 'Casos'], cc.filas.map((f) => [
    f.id, f.texto,
    (f.casos.map(ln).join(', ') || '❌ sin caso') + (f.estado === 'ambiguo' ? ' · ⚠️ ambiguo' : ''),
  ])));

  // 4. Casos con tipo, riesgo, técnica y automatizabilidad.
  out.push('### Casos');
  const orden = [...casos].sort((a, b) => RIESGOS.indexOf(riesgoDe(a)) - RIESGOS.indexOf(riesgoDe(b)));
  out.push(tabla(['Caso', 'Escenario', 'Tipo', 'Riesgo', 'Técnica', 'Criterios', 'Auto', 'Depende de'],
    orden.map((c) => [ln(c.id), String(c.nombre || '').replace(/^\[[^\]]+\]\s*/, ''), tipoDe(c), riesgoDe(c),
      c.tecnica || '—', (c.criterios || []).join(', ') || '—', autoDe(c), dependenciasDe(c, todos).map(ln).join(', ') || '—'])));

  // 5. Preguntas y lo que no se cubre.
  out.push('### Preguntas abiertas');
  out.push(tabla(['Para', 'Pregunta', 'Casos que dependen'], (hu.preguntas || []).map((p) => [p.para, p.texto, (p.casos || []).map(ln).join(', ') || '—'])));
  out.push('### Lo que no se cubre');
  out.push(tabla(['Qué', 'Por qué'], (hu.no_cubierto || []).map((n) => [n.texto, n.razon])));
  return out.join('\n\n');
}

function armarInforme(data, { carpeta = false } = {}) {
  const d = normalizar(data);
  const ln = carpeta ? enlaceCaso : (id) => id;
  const out = [];
  out.push(`# Informe de diseño de casos${d.modulo ? ` · ${d.modulo}` : ''}`);
  out.push(`> Generado${d.fecha ? ` el ${d.fecha}` : ''} con \`scripts/casos-prueba/json-a-informe.js\` junto al .xlsx. **No se edita a mano**: se regenera en cada \`/generar-casos\`. Es opcional leerlo; el entregable es el .xlsx.`);

  // Resumen global: por tipo y por riesgo.
  out.push('## Resumen');
  const porTipo = [...TIPOS, 'Sin tipo'].map((t) => [t, d.casos.filter((c) => tipoDe(c) === t).length]).filter(([t, n]) => n || t !== 'Sin tipo');
  porTipo.push(['**Total**', d.casos.length]);
  out.push(tabla(['Tipo', 'Casos'], porTipo));
  out.push('');
  const porRiesgo = [...RIESGOS, 'Sin riesgo'].map((r) => [r, d.casos.filter((c) => riesgoDe(c) === r).length]).filter(([r, n]) => n || r !== 'Sin riesgo');
  out.push(tabla(['Riesgo', 'Casos'], porRiesgo));
  out.push('\n_Riesgo = probabilidad de que falle × daño si falla. Se automatiza primero lo de riesgo alto._');

  if (d.legado || !d.hus.length) {
    out.push('> ⚠️ El JSON no trae el bloque `hus` (criterios, capas, calidad, preguntas): el informe solo muestra el resumen. Ver guía §"Informe de diseño".');
  }
  if (carpeta && d.casos.length) out.push(`> Cada escenario tiene su propio documento con sus dependencias: ${d.casos.map((c) => enlaceCaso(c.id)).join(' · ')}`);
  for (const hu of d.hus) out.push(seccionHu(hu, d.casos, ln));
  const pres = precondicionesDelLote(d);
  if (pres.length) {
    out.push('## Mapa de precondiciones');
    out.push('_Lo que tiene que existir antes y cómo se genera. Cada vacío (🟡/❌) es trabajo, no una nota: se genera el caso desde la HU productora y se automatiza su siembra por API._');
    const orden = ['brecha', 'caso', 'ui', 'api'];
    pres.sort((a, b) => orden.indexOf(a.estado) - orden.indexOf(b.estado));
    out.push(tabla(['Precondición', 'Estado', 'Produce', 'Cómo se genera', 'La necesitan'],
      pres.map((p) => [carpeta ? enlacePre(p) : (p.nombre || p.id), etiquetaPre(p),
        `${p.modulo || '—'}${p.hu ? ` · ${p.hu}` : ''}`, p.como || '—', p.casos.map(ln).join(', ')])));
    out.push('### Orden de construcción (raíces primero)');
    out.push('_Lo que no existe se construye en este orden: cada nivel solo necesita lo de los niveles anteriores. En un repo vacío, este es el plan de arranque._');
    out.push(tabla(['Nivel', 'Precondición', 'Estado', 'Requiere', 'Qué hacer'],
      ordenConstruccion(pres).map(({ p, nivel }) => [nivel, carpeta ? enlacePre(p) : (p.nombre || p.id),
        etiquetaPre(p), (p.requiere || []).join(', ') || '—',
        p.estado === 'api' ? 'Reusar la siembra' : (p.accion || 'Generar el caso desde la HU productora y su siembra por API')])));
  }
  return out.join('\n\n') + '\n';
}

function main() {
  const [inPath, outPath] = process.argv.slice(2);
  if (!inPath || !outPath) {
    console.error('Uso: node scripts/casos-prueba/json-a-informe.js <in.json> <carpeta-de-salida | archivo.md>');
    process.exit(1);
  }
  const raw = fs.readFileSync(inPath, 'utf8').trim().replace(/^```(json)?/i, '').replace(/```$/, '').trim();
  const data = JSON.parse(raw);
  if (/\.md$/i.test(outPath)) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, armarInforme(data), 'utf8');
    console.log(`Informe: ${outPath}`);
    return;
  }
  // Carpeta: se regenera completa para que no queden .md de casos que ya no existen.
  // Guarda: solo se borra una carpeta que contenga únicamente .md (la de un informe previo), nunca
  // una ruta equivocada como «Casos de Prueba/».
  if (fs.existsSync(outPath)) {
    const ajenos = fs.readdirSync(outPath).filter((f) => !f.endsWith('.md'));
    if (ajenos.length) {
      console.error(`[INFORME] ${outPath} tiene archivos que no son .md (${ajenos.slice(0, 3).join(', ')}): no se sobrescribe.`);
      process.exit(1);
    }
    for (const f of fs.readdirSync(outPath)) fs.rmSync(path.join(outPath, f));
  }
  fs.mkdirSync(outPath, { recursive: true });
  const d = normalizar(data);
  const fmIndice = frontmatter({ tipo: 'indice', modulo: d.modulo, hu: d.hus.map((h) => String(h.id)), tags: ['indice', ...d.hus.map((h) => `hu/${h.id}`)] });
  fs.writeFileSync(path.join(outPath, 'README.md'), fmIndice + armarInforme(data, { carpeta: true }), 'utf8');
  for (const c of d.casos) fs.writeFileSync(path.join(outPath, archivoCaso(c.id)), armarCaso(c, d), 'utf8');
  // Nodos de precondición compartidos: <Casos de Prueba>/_precondiciones/, junto a las carpetas de módulo.
  const pres = precondicionesDelLote(d);
  if (pres.length) {
    // Clave del informe relativa a «Casos de Prueba/»: <Módulo>/<Módulo>-Informe-Diseno.
    const carpetaModulo = path.relative(path.resolve(outPath, '../..'), path.resolve(outPath)).split(path.sep).join('/');
    const dirPre = path.resolve(outPath, RUTA_PRE);
    fs.mkdirSync(dirPre, { recursive: true });
    for (const p of pres) {
      const f = path.join(dirPre, archivoPre(p));
      const viejo = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      const m = viejo.match(/^necesitada_por:\s*(\[.*\])\s*$/m);
      // Se conservan los casos de OTROS módulos; los de este módulo se recalculan.
      const previos = (m ? JSON.parse(m[1]) : []).filter((u) => !u.startsWith(`${carpetaModulo}/`));
      fs.writeFileSync(f, armarPrecondicion(p, carpetaModulo, previos), 'utf8');
    }
    console.log(`Precondiciones: ${pres.length} nodos en ${dirPre}`);

    // Nodos de módulo: el del lote depende de los módulos que producen sus precondiciones.
    const dirMod = path.resolve(outPath, RUTA_MOD);
    fs.mkdirSync(dirMod, { recursive: true });
    const escribirModulo = (nombre, aporte) => {
      const f = path.join(dirMod, archivoModulo(nombre));
      const viejo = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      const union = (clave, nuevos) => [...new Set([...leerLista(viejo, clave), ...nuevos])].sort();
      fs.writeFileSync(f, armarModulo(nombre, {
        produce: union('produce', aporte.produce || []),
        dependeDe: union('depende_de_modulos', aporte.dependeDe || []),
      }), 'utf8');
    };
    const productores = [...new Set(pres.map((p) => p.modulo).filter(Boolean))];
    if (d.modulo) escribirModulo(d.modulo, { dependeDe: productores.filter((m) => m !== d.modulo) });
    for (const m of productores) {
      const suyas = pres.filter((p) => p.modulo === m);
      const otros = [...new Set(suyas.flatMap((p) => (p.requiere || []).map((r) => pres.find((x) => x.id === r)?.modulo)).filter((x) => x && x !== m))];
      escribirModulo(m, { produce: suyas.map((p) => p.id), dependeDe: otros });
    }
    console.log(`Módulos: ${productores.length + (d.modulo ? 1 : 0)} nodos en ${dirMod}`);
  }
  console.log(`Informe: ${outPath}/README.md + ${d.casos.length} escenarios`);
}

if (require.main === module) main();
module.exports = { ordenConstruccion, armarInforme, armarCaso, dependenciasDe, tipoDe, riesgoDe, coberturaCriterios };
