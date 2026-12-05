#!/usr/bin/env node
/**
 * grafo-casos.js — Auditoría «lo existente vs lo necesario» y grafo módulo → caso productor → caso.
 *
 * Una precondición ES un caso de otro (o del mismo) módulo visto desde quien lo consume. Este script
 * no confía en lo que alguien escribió sobre el estado: lo MIDE contra el repo.
 *
 *   1. Lee los casos: los .md de escenario que deja json-a-informe.js (frontmatter `caso`, `produce`,
 *      `siembra`, `necesita`, `sin_productor`) y los .xlsx de 7 columnas (ID, nombre, HU), para que los
 *      casos existentes cuenten como productores sin regenerar nada.
 *   2. Indexa el código: tags `@<CASO-ID>` y `@HU-<id>` de los specs, y las funciones definidas
 *      (para saber si la siembra declarada existe).
 *   3. Clasifica cada caso productor que alguien necesita:
 *        ✅ api      — su siembra por API existe en el código
 *        🟡 ui       — hay spec con su tag @CASO, pero no siembra por API
 *        🟡 sin-tag  — hay spec de su HU sin el tag @CASO (deuda de trazabilidad)
 *        🟡 caso     — está diseñado, sin automatizar
 *        ❌ brecha   — nadie lo diseñó: diseñar el feliz de la HU productora
 *   4. Escribe <casos>/_grafo/ (generado, en .gitignore): README.md con el mapa y el ORDEN DE
 *      CONSTRUCCIÓN (raíces primero; en un repo vacío es el plan de arranque), un nodo por módulo y
 *      un nodo por brecha, enlazados con [[wikilinks]] para el grafo de Obsidian.
 *
 * Uso: node scripts/casos-prueba/grafo-casos.js [--casos "Casos de Prueba"] [--codigo tests,src]
 * Agnóstico de proyecto: solo supone la convención de tags @CASO / @HU y las carpetas que se le pasen.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const arg = (k, def) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : def; };
const slugBrecha = (b) => slug(String(b).replace(/ · siembra: \w+/, '').replace(/\s*\(HU [^)]*\)/, '')).slice(0, 80);
const slug = (t) => String(t).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();
const tabla = (enc, filas) => [`| ${enc.join(' | ')} |`, `|${enc.map(() => '---').join('|')}|`, ...filas.map((f) => `| ${f.map(esc).join(' | ')} |`)].join('\n');
const MARCA = '.generado-por-grafo-casos';

const ESTADO = {
  api: '✅ automatizado por API',
  ui: '🟡 solo por UI — migrar a siembra por API',
  'sin-tag': '🟡 hay spec de su HU sin tag @CASO',
  caso: '🟡 diseñado, sin automatizar',
  brecha: '❌ brecha — diseñar el feliz productor',
};
const QUE_HACER = {
  api: 'Reusar la siembra',
  ui: 'Capturar el contrato desde la UI (trace de red) y crear su siembra por API',
  'sin-tag': 'Poner el tag @CASO al spec; si ya siembra por API, declarar la siembra en el caso',
  caso: 'Automatizarlo y dejar su siembra por API',
  brecha: 'Leer la HU productora y diseñar su caso feliz (con `produce`) en su módulo',
};

function caminar(dir, filtro, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.') || e.name === '_grafo') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) caminar(p, filtro, out); else if (filtro(e.name)) out.push(p);
  }
  return out;
}

/** Frontmatter `clave: <JSON>` (el formato que escribe json-a-informe.js). */
function leerFrontmatter(txt) {
  const m = txt.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return null;
  const o = {};
  for (const l of m[1].split('\n')) {
    const k = l.match(/^([\w-]+):\s*(.*)$/);
    if (!k) continue;
    try { o[k[1]] = JSON.parse(k[2]); } catch { o[k[1]] = k[2]; }
  }
  return o;
}

const moduloDe = (raizCasos, archivo) => path.relative(raizCasos, archivo).split(path.sep)[0];
const familia = (t) => String(t).replace(/_V\d[\w.]*$/, '').toLowerCase();
const huFamilias = (v) => [].concat(v || []).flatMap((h) => (String(h).match(/\b[A-Z]{2,5}_(?:NF_)?HU\d{3,5}_[\wÀ-ÿ]+/g) || []).map(familia));
const huIds = (v) => [].concat(v || []).flatMap((h) => String(h).match(/\b\d{5,7}\b/g) || []);

async function leerCasos(raiz) {
  const casos = new Map();
  for (const f of caminar(raiz, (n) => n.endsWith('.md') && n !== 'README.md')) {
    const fm = leerFrontmatter(fs.readFileSync(f, 'utf8'));
    if (!fm || !fm.caso) continue;
    const h1 = (fs.readFileSync(f, 'utf8').match(/^# (.*)$/m) || [])[1] || fm.caso;
    casos.set(fm.caso, {
      id: fm.caso, nombre: h1.replace(/^\S+\s·\s/, ''), modulo: moduloDe(raiz, f), hu: [...huIds(fm.hu), ...huFamilias(fm.hu_nombre)], origen: 'md',
      produce: fm.produce || '', siembra: [].concat(fm.siembra || []), necesita: [].concat(fm.necesita || []),
      sinProductor: [].concat(fm.sin_productor || []),
    });
  }
  let ExcelJS = null;
  try { ExcelJS = require('exceljs'); } catch { console.warn('[GRAFO] exceljs no instalado: no se leen los .xlsx'); }
  if (ExcelJS) {
    for (const f of caminar(raiz, (n) => n.endsWith('.xlsx') && !n.startsWith('~$'))) {
      const wb = new ExcelJS.Workbook();
      try { await wb.xlsx.readFile(f); } catch { continue; }
      const ws = wb.worksheets[0];
      if (!ws) continue;
      ws.eachRow((r, i) => {
        const id = String(r.getCell(1).value || '').trim();
        if (i === 1 || !id || /casos de prueba id/i.test(id) || casos.has(id)) return;
        casos.set(id, { id, nombre: String(r.getCell(2).value || ''), modulo: moduloDe(raiz, f), hu: [...huIds(r.getCell(5).value), ...huFamilias(r.getCell(5).value)],
          origen: 'xlsx', archivo: path.relative(raiz, f), produce: '', siembra: [], necesita: [], sinProductor: [] });
      });
    }
  }
  return casos;
}

function indexarCodigo(dirs) {
  const tagCaso = new Map(); const huSpec = new Map(); const definidas = new Set();
  const agregar = (m, k, v) => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(v); };
  for (const d of dirs) {
    for (const f of caminar(d, (n) => /\.(ts|js|mjs|cjs)$/.test(n))) {
      const t = fs.readFileSync(f, 'utf8');
      const rel = path.relative(process.cwd(), f);
      for (const m of t.matchAll(/(?:export\s+)?(?:async\s+)?function\s+(\w+)|(?:export\s+)?(?:const|let)\s+(\w+)\s*=/g)) definidas.add(m[1] || m[2]);
      if (!/\.spec\.[tj]s$/.test(f)) continue;
      for (const m of t.matchAll(/['"`]@HU-(\d+)['"`]/g)) agregar(huSpec, m[1], rel);
      for (const m of t.matchAll(/\bHU\b[\s:#_-]{0,3}0*(\d{5,7})\b/g)) agregar(huSpec, m[1], rel);
      // Familia de HU sin versión (FYC_HU0025_Registro_De_Resoluciones_Crear): un spec de una versión
      // anterior de la misma HU cuenta como «spec de su HU».
      for (const m of t.matchAll(/\b[A-Z]{2,5}_(?:NF_)?HU\d{3,5}_[\wÀ-ÿ]+/g)) agregar(huSpec, familia(m[0]), rel);
      for (const m of t.matchAll(/['"`]@((?!HU-)[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)['"`]/g)) agregar(tagCaso, m[1], rel);
    }
  }
  return { tagCaso, huSpec, definidas };
}

function clasificar(c, idx) {
  if (!c) return { estado: 'brecha' };
  const faltan = c.siembra.filter((f) => !idx.definidas.has(f));
  if (c.siembra.length && !faltan.length) return { estado: 'api', donde: c.siembra.join(', ') };
  const nota = faltan.length ? `siembra declarada que no existe: ${faltan.join(', ')}` : '';
  if (idx.tagCaso.has(c.id)) return { estado: 'ui', donde: [...idx.tagCaso.get(c.id)].join(', '), nota };
  const specs = c.hu.flatMap((h) => [...(idx.huSpec.get(h) || [])]);
  if (specs.length) return { estado: 'sin-tag', donde: [...new Set(specs)].slice(0, 3).join(', '), nota };
  return { estado: 'caso', nota };
}

/** Orden topológico de productores por lo que ellos mismos necesitan (raíces = nivel 1). */
function ordenConstruccion(nodos, requiere) {
  const nivel = new Map(); let cambio = true;
  for (const n of nodos) if (!(requiere.get(n) || []).filter((r) => nodos.includes(r)).length) nivel.set(n, 1);
  while (cambio) {
    cambio = false;
    for (const n of nodos) {
      if (nivel.has(n)) continue;
      const req = (requiere.get(n) || []).filter((r) => nodos.includes(r));
      if (req.every((r) => nivel.has(r))) { nivel.set(n, Math.max(...req.map((r) => nivel.get(r))) + 1); cambio = true; }
    }
  }
  return nodos.map((n) => [n, nivel.get(n) ?? '⚠️ ciclo']).sort((a, b) => (+a[1] || 99) - (+b[1] || 99));
}

async function main() {
  const raiz = path.resolve(arg('--casos', 'Casos de Prueba'));
  const codigo = arg('--codigo', 'tests,src').split(',').map((d) => path.resolve(d.trim()));
  const casos = await leerCasos(raiz);
  const idx = indexarCodigo(codigo);

  // Aristas consumidor → productor (por ID) y brechas (sin productor).
  const aristas = []; const brechas = new Map(); const requiere = new Map();
  for (const c of casos.values()) {
    for (const p of c.necesita) aristas.push({ de: c.id, a: p });
    for (const b of c.sinProductor) { if (!brechas.has(b)) brechas.set(b, []); if (!brechas.get(b).includes(c.id)) brechas.get(b).push(c.id); }
    requiere.set(c.id, [...c.necesita]);
  }
  const productores = [...new Set(aristas.map((e) => e.a))];
  const info = new Map(productores.map((id) => [id, clasificar(casos.get(id), idx)]));
  const lo = (id) => [...new Set(aristas.filter((e) => e.a === id).map((e) => e.de))];

  const out = [];
  out.push('---\ntipo: "grafo"\ntags: ["grafo"]\n---\n');
  out.push('# Grafo de casos — lo existente contra lo necesario');
  out.push(`> Generado con \`scripts/casos-prueba/grafo-casos.js\` el ${new Date().toISOString().slice(0, 10)}. **No se edita ni se versiona**: se regenera con \`npm run casos:grafo\`. El estado se mide contra el código (${codigo.map((d) => path.relative(process.cwd(), d) || '.').join(', ')}), no se declara.`);
  const conteo = Object.keys(ESTADO).map((e) => [ESTADO[e], e === 'brecha' ? productores.filter((p) => info.get(p).estado === 'brecha').length + brechas.size : productores.filter((p) => info.get(p).estado === e).length]);
  out.push('## Resumen');
  out.push(tabla(['Estado', 'Precondiciones'], conteo));
  out.push(`_${casos.size} casos leídos (${[...casos.values()].filter((c) => c.origen === 'md').length} con .md, el resto de .xlsx) · ${aristas.length} dependencias entre casos._`);

  const todos = [...productores, ...[...brechas.keys()].map((b) => `brecha:${b}`)];
  const req = new Map([...requiere, ...[...brechas.keys()].map((b) => [`brecha:${b}`, []])]);
  out.push('## Orden de construcción (raíces primero)');
  out.push('_Cada nivel solo necesita lo de los niveles anteriores. En un repo sin nada, todo sale ❌ y esta tabla es el plan de arranque._');
  out.push(tabla(['Nivel', 'Caso productor', 'Módulo', 'Estado', 'Dónde', 'Lo necesitan', 'Qué hacer'],
    ordenConstruccion(todos, req).map(([n, nivel]) => {
      if (n.startsWith('brecha:')) {
        const b = n.slice(7);
        const fn = (b.match(/siembra: (\w+)/) || [])[1];
        const donde = fn ? (idx.definidas.has(fn) ? `✅ ya hay siembra por API: ${fn}` : `siembra declarada que no existe: ${fn}`) : '—';
        return [nivel, `[[brecha-${slugBrecha(b)}|${b.replace(/ · siembra: \w+/, '')}]]`, '—', ESTADO.brecha, donde, brechas.get(b).map((x) => `[[${x}]]`).join(', '), QUE_HACER.brecha];
      }
      const c = casos.get(n); const i = info.get(n);
      return [nivel, `[[${n}]]${c ? ` ${c.nombre.slice(0, 60)}` : ' (ID no encontrado)'}`, c?.modulo || '—', ESTADO[i.estado],
        [i.donde, i.nota].filter(Boolean).join(' · ') || '—', lo(n).map((x) => `[[${x}]]`).join(', '), QUE_HACER[i.estado]];
    })));

  // Módulos: A depende de B si un caso de A necesita un caso de B.
  const dep = new Map();
  for (const e of aristas) {
    const ma = casos.get(e.de)?.modulo; const mb = casos.get(e.a)?.modulo;
    if (ma && mb && ma !== mb) { if (!dep.has(ma)) dep.set(ma, new Set()); dep.get(ma).add(mb); }
  }
  // Las brechas también conectan módulos: «Usuarios · …» que necesita un caso de FyC.
  for (const [b, usan] of brechas) {
    const mb = (b.match(/^([^·]+?) · /) || [])[1];
    for (const u of usan) {
      const ma = casos.get(u)?.modulo;
      if (ma && mb && slug(ma) !== slug(mb)) { if (!dep.has(ma)) dep.set(ma, new Set()); dep.get(ma).add(mb); }
    }
  }
  if (dep.size) {
    out.push('## Dependencias entre módulos');
    out.push(tabla(['Módulo', 'Depende de'], [...dep].map(([m, s]) => [`[[modulo-${slug(m)}|${m}]]`, [...s].map((x) => `[[modulo-${slug(x)}|${x}]]`).join(', ')])));
  }
  const sinTag = productores.filter((p) => info.get(p).estado === 'sin-tag');
  if (sinTag.length) {
    out.push('## Deuda de trazabilidad');
    out.push(`Productores con spec de su HU pero sin tag \`@CASO\`: ${sinTag.map((p) => `[[${p}]]`).join(', ')}.`);
  }

  // Escritura: la carpeta es 100 % generada; solo se borra si trae la marca.
  const dir = path.join(raiz, '_grafo');
  if (fs.existsSync(dir)) {
    if (!fs.existsSync(path.join(dir, MARCA))) { console.error(`[GRAFO] ${dir} existe y no lo generó este script: no se toca.`); process.exit(1); }
    fs.rmSync(dir, { recursive: true });
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, MARCA), '');
  fs.writeFileSync(path.join(dir, 'README.md'), out.join('\n\n') + '\n');
  const modulos = new Set([...casos.values()].filter((c) => productores.includes(c.id) || c.necesita.length || c.sinProductor.length).map((c) => c.modulo));
  for (const set of dep.values()) for (const m of set) modulos.add(m);
  const vistos = new Set();
  for (const m of modulos) {
    if (vistos.has(slug(m))) continue; vistos.add(slug(m));
    const suyos = productores.filter((p) => slug(casos.get(p)?.modulo || '') === slug(m));
    const depM = new Set([...dep].filter(([k]) => slug(k) === slug(m)).flatMap(([, v]) => [...v]));
    fs.writeFileSync(path.join(dir, `modulo-${slug(m)}.md`), `---\nmodulo: ${JSON.stringify(m)}\ntags: ["modulo"]\n---\n\n# Módulo · ${m}\n\n## Depende de\n\n${[...depM].map((x) => `- [[modulo-${slug(x)}|${x}]]`).join('\n') || '_Ninguno._'}\n\n## Casos que otros necesitan\n\n${suyos.map((p) => `- [[${p}]] · ${ESTADO[info.get(p).estado]}`).join('\n') || '_Ninguno._'}\n`);
  }
  for (const [b, usan] of brechas) {
    fs.writeFileSync(path.join(dir, `brecha-${slugBrecha(b)}.md`), `---\ntags: ["brecha"]\n---\n\n# ❌ ${b.replace(/ · siembra: \w+/, '')}\n\n${(b.match(/^([^·]+?) · /) || [])[1] ? `Módulo: [[modulo-${slug(b.match(/^([^·]+?) · /)[1])}|${b.match(/^([^·]+?) · /)[1]}]]\n\n` : ''}Nadie diseñó el caso que produce esto. ${QUE_HACER.brecha}.\n\nLo necesitan: ${usan.map((x) => `[[${x}]]`).join(', ')}\n`);
  }
  // Productores que solo existen en .xlsx: nodo mínimo para que el [[wikilink]] resuelva en Obsidian.
  for (const p of productores) {
    const c = casos.get(p);
    if (c?.origen === 'xlsx') fs.writeFileSync(path.join(dir, `${p}.md`), `---\ncaso: ${JSON.stringify(p)}\ntags: ["caso", "origen/xlsx"]\n---\n\n# ${p} · ${c.nombre}\n\nSolo existe en \`${c.archivo}\`. ${ESTADO[info.get(p).estado]}.\n`);
  }
  console.log(`Grafo: ${path.relative(process.cwd(), dir)}/README.md · ${casos.size} casos · ${productores.length} productores · ${brechas.size} brechas`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { leerFrontmatter, clasificar, ordenConstruccion };
