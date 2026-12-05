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
 * Precondiciones = casos de otro (o del mismo) módulo, vistos desde quien los consume.
 * El caso PRODUCTOR es la única fuente: declara `produce: { estado, siembra:[fn] }` (qué deja y con
 * qué siembra por API se reproduce). El caso CONSUMIDOR declara
 * `precondiciones:[{ caso, estado, seleccion, como }]`: `caso` es el ID del productor, y sin `caso`
 * la precondición es una BRECHA (`{ estado, modulo, hu, accion }`) que se resuelve diseñando el feliz
 * productor. El estado (✅ api · 🟡 ui · 🟡 caso · ❌ brecha) NO se escribe aquí: lo mide
 * grafo-casos.js contra el repo (tags @CASO en specs, siembras en src/).
 * No existe «puede preexistir» (hay borrados de BD): lo que se elige en un combo se marca
 * `seleccion: true` y igual necesita su productor y su siembra.
 */
const wiki = (id) => `[[${id}]]`;
const textoPre = (p) => `${p.estado || '—'}${p.seleccion ? ' · se elige en un combo' : ''}`;
const brechaTexto = (p) => `${p.modulo ? `${p.modulo} · ` : ''}${p.estado || '—'}${p.hu ? ` (HU ${p.hu})` : ''}${p.siembra ? ` · siembra: ${p.siembra}` : ''}`;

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
    hu: huIds, hu_nombre: c.hus || [], criterios: c.criterios || [], depende_de: depende,
    produce: c.produce?.estado, siembra: c.produce?.siembra || [],
    necesita: (c.precondiciones || []).filter((p) => p.caso).map((p) => p.caso),
    sin_productor: (c.precondiciones || []).filter((p) => !p.caso).map(brechaTexto),
    tags: ['caso', `tipo/${slug(tipoDe(c))}`, `riesgo/${slug(riesgoDe(c))}`, ...huIds.map((h) => `hu/${h}`)],
  });
  out.push(`# ${c.id} · ${String(c.nombre || '').replace(/^\[[^\]]+\]\s*/, '')}`);
  out.push(`[← Índice](README.md) · **${tipoDe(c)}** · Riesgo **${riesgoDe(c)}** · ${autoDe(c)} · Técnica: ${c.tecnica || '—'}`);
  out.push(`HU: ${(c.hus || []).join(' ; ') || '—'} · Funcionalidad: ${c.funcionalidad || '—'}`);
  out.push('## Qué verifica');
  out.push(tabla(['Criterio', 'Enunciado'], criterios.map((ca) => [ca.id + (ca.estado === 'ambiguo' ? ' ⚠️ ambiguo' : ''), ca.texto])));
  if (capas.length) { out.push(''); out.push(tabla(['Capa', 'Qué cubre'], capas)); }
  out.push('## Dependencias');
  if (c.produce?.estado) {
    out.push(`**Produce:** ${c.produce.estado} · se reproduce por API con ${(c.produce.siembra || []).map((f) => `\`${f}\``).join(', ') || '— (sin siembra aún)'}`);
  }
  if ((c.precondiciones || []).length) {
    out.push(tabla(['Precondición', 'Caso que la produce', 'Cómo se genera'], c.precondiciones.map((p) =>
      [textoPre(p), p.caso ? wiki(p.caso) : `❌ sin caso productor${p.hu ? ` — diseñar el feliz de la HU ${p.hu}` : ''}`, p.como || p.accion || '—'])));
    out.push('_Estado de cada una (API / UI / sin automatizar / brecha): `npm run casos:grafo`._');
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
  const pres = d.casos.flatMap((c) => (c.precondiciones || []).map((p) => ({ ...p, de: c.id })));
  if (pres.length) {
    out.push('## Precondiciones del lote');
    out.push('_Cada precondición es un caso productor. El estado medido contra el repo y el orden de construcción entre módulos los da `npm run casos:grafo`._');
    out.push(tabla(['Caso', 'Necesita', 'Caso que la produce', 'Cómo se genera'], pres.map((p) =>
      [ln(p.de), textoPre(p), p.caso ? (carpeta ? wiki(p.caso) : p.caso) : `❌ brecha${p.hu ? ` · HU ${p.hu}` : ''}`, p.como || p.accion || '—'])));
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
  console.log(`Informe: ${outPath}/README.md + ${d.casos.length} escenarios`);
}

if (require.main === module) main();
module.exports = { armarInforme, armarCaso, dependenciasDe, tipoDe, riesgoDe, coberturaCriterios };
