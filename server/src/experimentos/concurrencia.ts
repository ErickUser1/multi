import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readTool, writeTool } from "../agent/tools/fs.js";
import type { ToolContext } from "../agent/tools/base.js";
import { localRunner } from "../engine/runner.js";

/**
 * Experimento: ¿se pierden cambios cuando varios agentes editan el mismo
 * archivo a la vez? Con y sin el control de concurrencia de Multti.
 *
 * Uso:
 *   npm run experimento:concurrencia
 *   npm run experimento:concurrencia -- --agentes 2,4,8 --cambios 20 --repeticiones 10
 *   npm run experimento:concurrencia -- --pensar 10-60 --semilla 7 --salida ../experimentos
 *
 * Cada agente simulado hace `cambios` modificaciones a UN archivo compartido.
 * Cada modificación sigue el ciclo de un agente de verdad:
 *   1. lee el archivo,
 *   2. "piensa" un rato (la latencia del modelo, al azar dentro de --pensar ms),
 *   3. escribe el archivo completo con su cambio agregado.
 * Entre 1 y 3 otros agentes pueden haber escrito: ahí nace la pérdida de
 * actualizaciones.
 *
 * Dos condiciones:
 * - SIN control: leer y escribir directo al disco, sin candado ni validación.
 * - CON control: las tools reales de Multti (read_file / write_file), con el
 *   candado por archivo y la escritura condicional. Si la escritura se rechaza
 *   porque el archivo cambió desde que el agente lo leyó, el rechazo vuelve al
 *   agente, que relee, vuelve a "pensar" y reintenta, como hace el modelo.
 *
 * Al final se cuenta, en el archivo, cuántos de los cambios sobrevivieron.
 *
 * Los agentes son simulados (sin modelo de lenguaje): lo que se mide es el
 * mecanismo de coordinación, que es lo mismo para un agente real, y así el
 * experimento es reproducible (--semilla) y no gasta API.
 */

// ── Parámetros ──────────────────────────────────────────────────────────────

function arg(nombre: string, porDefecto: string): string {
  const i = process.argv.indexOf(`--${nombre}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : porDefecto;
}

const AGENTES = arg("agentes", "2,4,8").split(",").map(Number);
const CAMBIOS = Number(arg("cambios", "20"));
const REPETICIONES = Number(arg("repeticiones", "10"));
const [PENSAR_MIN, PENSAR_MAX] = arg("pensar", "10-60").split("-").map(Number);
const SEMILLA = Number(arg("semilla", "2027"));
const SALIDA = resolve(arg("salida", "../experimentos"));
/** Tope de intentos por cambio, para que un error no deje el experimento colgado. */
const MAX_INTENTOS = 200;

// ── Azar reproducible ───────────────────────────────────────────────────────

/** mulberry32: un generador chico y con semilla, para poder repetir la corrida. */
function generador(semilla: number): () => number {
  let a = semilla >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── El archivo compartido ───────────────────────────────────────────────────

const ARCHIVO = "src/cambios.ts";
const INICIAL = "export const cambios = [\n];\n";

/** Agrega la marca de un cambio dentro de la lista, como lo haría un agente. */
function conCambio(contenido: string, marca: string): string {
  return contenido.replace(/\n\];\n$/, `\n  "${marca}",\n];\n`);
}

function marcaDe(agente: string, n: number): string {
  return `${agente} cambio ${n}`;
}

// ── Una corrida ─────────────────────────────────────────────────────────────

interface Resultado {
  condicion: "sin control" | "con control";
  agentes: number;
  repeticion: number;
  esperados: number;
  presentes: number;
  perdidos: number;
  porcentajePerdido: number;
  escrituras: number;
  rechazadas: number;
  reintentosPorCambio: number;
  maxIntentos: number;
  ms: number;
}

async function nuevaSala(raiz: string, nombre: string): Promise<string> {
  const dir = join(raiz, nombre);
  await mkdir(join(dir, "src"), { recursive: true });
  // Las tools consultan el historial de git para saber de quién es un archivo.
  execFileSync("git", ["init", "-q"], { cwd: dir });
  await writeFile(join(dir, ARCHIVO), INICIAL, "utf8");
  return dir;
}

async function corrida(
  condicion: Resultado["condicion"],
  nAgentes: number,
  repeticion: number,
  raiz: string,
): Promise<Resultado> {
  // La misma semilla para las dos condiciones: mismos tiempos de "pensar".
  const azar = generador(SEMILLA * 1000 + nAgentes * 100 + repeticion);
  const pensar = () => PENSAR_MIN + azar() * (PENSAR_MAX - PENSAR_MIN);
  const dir = await nuevaSala(raiz, `${condicion.replace(" ", "-")}-${nAgentes}-${repeticion}`);
  const ruta = join(dir, ARCHIVO);

  let escrituras = 0;
  let rechazadas = 0;
  let maxIntentos = 0;

  const agente = async (id: string) => {
    const ctx: ToolContext = { workspaceDir: dir, runner: localRunner(dir), agentId: id };
    for (let n = 1; n <= CAMBIOS; n++) {
      const marca = marcaDe(id, n);
      let intentos = 0;
      for (;;) {
        intentos++;
        if (condicion === "sin control") {
          const leido = await readFile(ruta, "utf8");
          await esperar(pensar());
          escrituras++;
          await writeFile(ruta, conCambio(leido, marca), "utf8");
          break;
        }
        // Con control: las tools de Multti. read_file registra lo que el agente
        // vio; write_file se rechaza si el archivo cambió desde entonces.
        await readTool.run({ path: ARCHIVO }, ctx);
        const leido = await readFile(ruta, "utf8");
        await esperar(pensar());
        escrituras++;
        try {
          await writeTool.run({ path: ARCHIVO, content: conCambio(leido, marca) }, ctx);
          break;
        } catch {
          rechazadas++;
          if (intentos >= MAX_INTENTOS) break;
        }
      }
      maxIntentos = Math.max(maxIntentos, intentos);
    }
  };

  const t0 = performance.now();
  await Promise.all(Array.from({ length: nAgentes }, (_, i) => agente(`agente-${i + 1}`)));
  const ms = performance.now() - t0;

  const final = await readFile(ruta, "utf8");
  const esperados = nAgentes * CAMBIOS;
  let presentes = 0;
  for (let a = 1; a <= nAgentes; a++) {
    for (let n = 1; n <= CAMBIOS; n++) if (final.includes(`"${marcaDe(`agente-${a}`, n)}"`)) presentes++;
  }
  return {
    condicion,
    agentes: nAgentes,
    repeticion,
    esperados,
    presentes,
    perdidos: esperados - presentes,
    porcentajePerdido: (100 * (esperados - presentes)) / esperados,
    escrituras,
    rechazadas,
    reintentosPorCambio: (escrituras - esperados) / esperados,
    maxIntentos,
    ms,
  };
}

// ── Resumen ─────────────────────────────────────────────────────────────────

function media(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}
function desv(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = media(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}
const f = (x: number, d = 1) => x.toFixed(d);
const mds = (xs: number[], d = 1) => `${f(media(xs), d)} ± ${f(desv(xs), d)}`;

async function main() {
  console.log("=== Experimento de concurrencia ===");
  console.log(
    `agentes ${AGENTES.join(", ")} · ${CAMBIOS} cambios por agente · ${REPETICIONES} repeticiones · ` +
      `pensar ${PENSAR_MIN}-${PENSAR_MAX} ms · semilla ${SEMILLA}\n`,
  );
  const raiz = await mkdtemp(join(tmpdir(), "multi-concurrencia-"));
  const resultados: Resultado[] = [];
  try {
    for (const n of AGENTES) {
      for (const condicion of ["sin control", "con control"] as const) {
        for (let r = 1; r <= REPETICIONES; r++) {
          const res = await corrida(condicion, n, r, raiz);
          resultados.push(res);
          process.stdout.write(
            `  ${condicion.padEnd(11)} ${n} agentes, rep ${String(r).padStart(2)}: ` +
              `${res.perdidos} perdidos de ${res.esperados}, ${res.rechazadas} rechazadas\n`,
          );
        }
      }
    }
  } finally {
    await rm(raiz, { recursive: true, force: true });
  }

  // Tabla resumen: media ± desviación estándar de las repeticiones.
  const filas: string[] = [
    "| Agentes | Condición | Cambios perdidos (%) | Escrituras rechazadas | Reintentos por cambio | Máx. intentos | Tiempo (s) |",
    "|---|---|---|---|---|---|---|",
  ];
  const csv: string[] = [
    "condicion,agentes,repeticion,esperados,presentes,perdidos,porcentaje_perdido,escrituras,rechazadas,reintentos_por_cambio,max_intentos,ms",
  ];
  for (const n of AGENTES) {
    for (const condicion of ["sin control", "con control"] as const) {
      const rs = resultados.filter((r) => r.agentes === n && r.condicion === condicion);
      filas.push(
        `| ${n} | ${condicion} | ${mds(rs.map((r) => r.porcentajePerdido))} | ${mds(rs.map((r) => r.rechazadas))} | ` +
          `${mds(rs.map((r) => r.reintentosPorCambio), 2)} | ${Math.max(...rs.map((r) => r.maxIntentos))} | ` +
          `${mds(rs.map((r) => r.ms / 1000), 2)} |`,
      );
    }
  }
  for (const r of resultados) {
    csv.push(
      [r.condicion, r.agentes, r.repeticion, r.esperados, r.presentes, r.perdidos, f(r.porcentajePerdido, 2),
        r.escrituras, r.rechazadas, f(r.reintentosPorCambio, 3), r.maxIntentos, Math.round(r.ms)].join(","),
    );
  }

  const encabezado =
    `Experimento de concurrencia (${new Date().toISOString().slice(0, 10)})\n\n` +
    `Agentes: ${AGENTES.join(", ")} · ${CAMBIOS} cambios por agente · ${REPETICIONES} repeticiones · ` +
    `tiempo de "pensar" ${PENSAR_MIN}-${PENSAR_MAX} ms · semilla ${SEMILLA}\n` +
    `Valores: media ± desviación estándar de las repeticiones.\n\n`;
  await mkdir(SALIDA, { recursive: true });
  await writeFile(join(SALIDA, "concurrencia.md"), encabezado + filas.join("\n") + "\n", "utf8");
  await writeFile(join(SALIDA, "concurrencia.csv"), csv.join("\n") + "\n", "utf8");

  console.log("\n" + filas.join("\n"));
  console.log(`\nResultados en ${join(SALIDA, "concurrencia.md")} y concurrencia.csv`);

  // Que la corrida falle si con control se perdió algo: es lo que el mecanismo
  // promete, y si un cambio rompe eso hay que verlo, no enterrarlo en un promedio.
  const perdidosConControl = resultados.filter((r) => r.condicion === "con control").reduce((a, r) => a + r.perdidos, 0);
  if (perdidosConControl > 0) {
    console.log(`\n[X] con control se perdieron ${perdidosConControl} cambios`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("el experimento falló:", err);
  process.exit(1);
});
