import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runAgent } from "../agent/loop.js";
import { crearProveedorVertex } from "../agent/providers/vertex.js";
import type { Message, ModelProvider, StreamCallbacks, StreamEvent, StreamParams } from "../agent/providers/types.js";
import { localRunner } from "../engine/runner.js";

/**
 * Experimento de concurrencia con agentes DE VERDAD (modelo de lenguaje).
 *
 * El experimento simulado (concurrencia.ts) mide el mecanismo. Este mide lo que
 * el simulado no puede: si un modelo real, al recibir el rechazo de una
 * escritura, entiende el mensaje, relee y vuelve a aplicar su cambio sin borrar
 * el de los demás, y cuánto cuesta eso en vueltas, tokens y tiempo.
 *
 * Uso (en el VPS, que tiene las credenciales de Vertex en .env):
 *   npm run experimento:concurrencia-real                       # solo estima, no gasta
 *   npm run experimento:concurrencia-real -- --confirmar        # corre de verdad
 *   npm run experimento:concurrencia-real -- --agentes 2,4 --tareas 5 --repeticiones 3 --modos libre,completo
 *   npm run experimento:concurrencia-real -- --modos completo --condiciones con,sin --agentes 2,4,8 --repeticiones 5
 *   npm run experimento:concurrencia-real -- --simulado         # modelo de mentira, para probar el cableado
 *
 * Cada agente recibe `tareas` pedidos seguidos, uno por turno, cada uno con
 * historial nuevo: "agrega tal entrada a la lista de src/cambios.ts". Todos los
 * agentes trabajan a la vez sobre el mismo archivo, con las tools reales de
 * Multti (candado por archivo y escritura condicional).
 *
 * Dos modos de pedido:
 * - libre: el agente decide cómo hacerlo (en la práctica, edit_file).
 * - completo: se le pide reescribir el archivo entero con write_file, el caso
 *   en que la escritura condicional tiene que rechazar.
 *
 * Dos condiciones (--condiciones con,sin), con el mismo modelo, el mismo pedido
 * y las mismas tools:
 * - con: el agente tiene identidad y la escritura condicional está activa.
 * - sin: el agente corre sin identidad (agentId), y entonces write_file escribe
 *   directo, sin comprobar si el archivo cambió. Es lo único que cambia.
 * "sin" solo se permite en modo completo: edit_file relee y valida dentro de la
 * propia tool aunque no haya identidad, así que en modo libre no sería "sin".
 *
 * Los resultados se guardan después de cada corrida: si se corta, queda lo que iba.
 *
 * Al final se revisa el archivo: entradas presentes, perdidas y duplicadas.
 */

// ── Parámetros ──────────────────────────────────────────────────────────────

function arg(nombre: string, porDefecto: string): string {
  const i = process.argv.indexOf(`--${nombre}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : porDefecto;
}
const bandera = (nombre: string) => process.argv.includes(`--${nombre}`);

const AGENTES = arg("agentes", "2,4").split(",").map(Number);
const TAREAS = Number(arg("tareas", "5"));
const REPETICIONES = Number(arg("repeticiones", "3"));
const MODOS = arg("modos", "libre,completo").split(",") as Modo[];
const CONDICIONES = arg("condiciones", "con").split(",") as Condicion[];
const SALIDA = resolve(arg("salida", "../experimentos"));
const CONFIRMAR = bandera("confirmar");
const SIMULADO = bandera("simulado");
/** Precio en USD por millón de tokens, solo para la estimación. Opcional. */
const PRECIO_ENTRADA = Number(arg("precio-entrada", "0"));
const PRECIO_SALIDA = Number(arg("precio-salida", "0"));

type Modo = "libre" | "completo";
type Condicion = "con" | "sin";
for (const m of MODOS) {
  if (m !== "libre" && m !== "completo") throw new Error(`modo desconocido: ${m}`);
}
for (const c of CONDICIONES) {
  if (c !== "con" && c !== "sin") throw new Error(`condición desconocida: ${c}`);
}
if (CONDICIONES.includes("sin") && MODOS.includes("libre")) {
  throw new Error("la condición sin control solo aplica al modo completo: agrega --modos completo");
}

// ── El archivo compartido ───────────────────────────────────────────────────

const ARCHIVO = "src/cambios.ts";
const INICIAL = "export const cambios = [\n];\n";

const marcaDe = (agente: string, n: number) => `${agente} cambio ${n}`;

function pedido(modo: Modo, marca: string): string {
  const base =
    `En ${ARCHIVO} hay una lista llamada cambios. Agrega al final de la lista la entrada "${marca}" ` +
    `(un string, igual que las demás). Otros agentes están editando el mismo archivo al mismo tiempo: ` +
    `no borres ni modifiques sus entradas. No hagas nada más: no corras comandos ni toques otros archivos.`;
  return modo === "completo"
    ? `${base} Hazlo leyendo el archivo y reescribiéndolo completo con write_file (no uses edit_file).`
    : base;
}

// ── Proveedor que cuenta tokens ─────────────────────────────────────────────

interface Gasto {
  llamadas: number;
  entrada: number;
  salida: number;
  cache: number;
}

/** Envuelve al proveedor para sumar el usage de cada llamada (runAgent no lo devuelve). */
function contando(p: ModelProvider, gasto: Gasto): ModelProvider {
  return {
    name: p.name,
    defaultModel: p.defaultModel,
    async stream(params: StreamParams, cb?: StreamCallbacks) {
      const end = await p.stream(params, cb);
      gasto.llamadas++;
      gasto.entrada += end.usage?.inputTokens ?? 0;
      gasto.salida += end.usage?.outputTokens ?? 0;
      gasto.cache += end.usage?.cacheReadTokens ?? 0;
      return end;
    },
  };
}

// ── Modelo de mentira (--simulado) ──────────────────────────────────────────

/**
 * Un "modelo" con guion fijo para probar el cableado sin gastar: lee el archivo,
 * tarda un poco (como la latencia de un modelo), lo reescribe completo con su
 * entrada y, si la escritura se rechaza, vuelve a leer. Tiene el mismo hueco que
 * un modelo real: entre su lectura y su escritura otros pueden escribir.
 */
function proveedorSimulado(dir: string): ModelProvider {
  let n = 0;
  const visto = new Map<string, string>();
  return {
    name: "simulado",
    defaultModel: "simulado",
    async stream(params) {
      const ultimo = params.messages[params.messages.length - 1];
      const primero = params.messages[0];
      const texto = primero.content.find((b) => b.type === "text");
      const marca = texto?.type === "text" ? /"([^"]+)"/.exec(texto.text)?.[1] ?? "?" : "?";
      const resultado = ultimo.content.find((b) => b.type === "tool_result");
      const llamada = (name: string, input: Record<string, unknown>): Extract<StreamEvent, { type: "end" }> => ({
        type: "end",
        stopReason: "tool_use",
        message: { role: "assistant", content: [{ type: "tool_use", id: `t${++n}`, name, input }] },
        usage: { inputTokens: 1000, outputTokens: 50 },
      });
      // Arranque o rechazo: leer.
      if (!resultado || (resultado.type === "tool_result" && resultado.is_error)) {
        visto.set(marca, await readFile(join(dir, ARCHIVO), "utf8"));
        return llamada("read_file", { path: ARCHIVO });
      }
      const anterior = params.messages[params.messages.length - 2];
      const uso = anterior.content.find((b) => b.type === "tool_use");
      if (uso?.type === "tool_use" && uso.name === "read_file") {
        await new Promise((r) => setTimeout(r, 20 + Math.random() * 60));
        const contenido = (visto.get(marca) ?? INICIAL).replace(/\n\];\n$/, `\n  "${marca}",\n];\n`);
        return llamada("write_file", { path: ARCHIVO, content: contenido });
      }
      return {
        type: "end",
        stopReason: "end_turn",
        message: { role: "assistant", content: [{ type: "text", text: "listo" }] },
        usage: { inputTokens: 1000, outputTokens: 10 },
      };
    },
  };
}

// ── Una corrida ─────────────────────────────────────────────────────────────

/** Los rechazos del control de concurrencia (no cualquier error de tool). */
const RECHAZO = /cambió desde que lo leíste|que no has visto|lo modificó|lo modificaste/;

interface Resultado {
  modo: Modo;
  condicion: Condicion;
  agentes: number;
  repeticion: number;
  esperados: number;
  presentes: number;
  perdidos: number;
  /** De los perdidos, los que sí se escribieron y otro agente borró. */
  sobrescritos: number;
  duplicados: number;
  /** Tareas en las que el agente terminó su turno (no se cortó por error). */
  tareasTerminadas: number;
  rechazos: number;
  /** Tareas con al menos un rechazo, y de esas, en cuántas su entrada quedó. */
  tareasConRechazo: number;
  recuperadas: number;
  writeFile: number;
  editFile: number;
  readFile: number;
  otrasTools: number;
  vueltas: number;
  gasto: Gasto;
  /** Tokens de entrada de las tareas con rechazo y sin él, para ver el costo extra. */
  entradaConRechazo: number[];
  entradaSinRechazo: number[];
  errores: string[];
  ms: number;
}

async function nuevaSala(raiz: string, nombre: string): Promise<string> {
  const dir = join(raiz, nombre);
  await mkdir(join(dir, "src"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  await writeFile(join(dir, ARCHIVO), INICIAL, "utf8");
  return dir;
}

async function corrida(
  base: ModelProvider | null,
  modo: Modo,
  condicion: Condicion,
  nAgentes: number,
  repeticion: number,
  raiz: string,
): Promise<Resultado> {
  const dir = await nuevaSala(raiz, `${modo}-${condicion}-${nAgentes}-${repeticion}`);
  const r: Resultado = {
    modo, condicion, agentes: nAgentes, repeticion, esperados: nAgentes * TAREAS, presentes: 0, perdidos: 0,
    sobrescritos: 0, duplicados: 0,
    tareasTerminadas: 0, rechazos: 0, tareasConRechazo: 0, recuperadas: 0,
    writeFile: 0, editFile: 0, readFile: 0, otrasTools: 0, vueltas: 0,
    gasto: { llamadas: 0, entrada: 0, salida: 0, cache: 0 },
    entradaConRechazo: [], entradaSinRechazo: [], errores: [], ms: 0,
  };
  const conRechazo: string[] = [];
  const escritas = new Set<string>();

  const agente = async (id: string) => {
    const modelo = SIMULADO ? proveedorSimulado(dir) : base!;
    for (let n = 1; n <= TAREAS; n++) {
      const marca = marcaDe(id, n);
      const gasto: Gasto = { llamadas: 0, entrada: 0, salida: 0, cache: 0 };
      let rechazos = 0;
      try {
        const res = await runAgent({
          provider: contando(modelo, gasto),
          workspaceDir: dir,
          messages: [] as Message[],
          userMessage: pedido(modo, marca),
          agentId: condicion === "con" ? id : undefined,
          runner: localRunner(dir),
          callbacks: {
            onToolEnd: ({ name, result, isError }) => {
              if (name === "write_file") r.writeFile++;
              else if (name === "edit_file") r.editFile++;
              else if (name === "read_file") r.readFile++;
              else r.otrasTools++;
              if (isError && RECHAZO.test(result)) rechazos++;
              if (!isError && (name === "write_file" || name === "edit_file")) escritas.add(marca);
            },
          },
        });
        r.vueltas += res.turns;
        r.tareasTerminadas++;
      } catch (e) {
        r.errores.push(`${marca}: ${e instanceof Error ? e.message : String(e)}`);
      }
      r.rechazos += rechazos;
      for (const k of ["llamadas", "entrada", "salida", "cache"] as const) r.gasto[k] += gasto[k];
      if (rechazos > 0) {
        conRechazo.push(marca);
        r.entradaConRechazo.push(gasto.entrada);
      } else {
        r.entradaSinRechazo.push(gasto.entrada);
      }
    }
  };

  const t0 = performance.now();
  await Promise.all(Array.from({ length: nAgentes }, (_, i) => agente(`agente-${i + 1}`)));
  r.ms = performance.now() - t0;

  const final = await readFile(join(dir, ARCHIVO), "utf8");
  const veces = (marca: string) => final.split(`"${marca}"`).length - 1;
  for (let a = 1; a <= nAgentes; a++) {
    for (let n = 1; n <= TAREAS; n++) {
      const v = veces(marcaDe(`agente-${a}`, n));
      if (v > 0) r.presentes++;
      if (v > 1) r.duplicados += v - 1;
    }
  }
  r.perdidos = r.esperados - r.presentes;
  r.sobrescritos = [...escritas].filter((m) => veces(m) === 0).length;
  r.tareasConRechazo = conRechazo.length;
  r.recuperadas = conRechazo.filter((m) => veces(m) > 0).length;
  return r;
}

// ── Resumen ─────────────────────────────────────────────────────────────────

function media(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}
function desv(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = media(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}
const f = (x: number, d = 1) => x.toFixed(d);
const mds = (xs: number[], d = 1) => `${f(media(xs), d)} ± ${f(desv(xs), d)}`;
const miles = (x: number) => Math.round(x).toLocaleString("es-MX");

/** Estimación gruesa antes de gastar, con lo medido en la primera corrida (~37 a 66 mil tokens por tarea). */
function estimar(): { tareas: number; entrada: number; salida: number } {
  const tareas = AGENTES.reduce((a, n) => a + n, 0) * TAREAS * REPETICIONES * MODOS.length * CONDICIONES.length;
  // Casi todo es el prompt del sistema y las specs de las tools, que van en cada llamada.
  const porLlamada = 11_500;
  const llamadas = 4.7;
  return { tareas, entrada: tareas * llamadas * porLlamada, salida: tareas * llamadas * 100 };
}

/** Escribe la tabla y el CSV con lo que haya hasta ahora. */
async function guardar(resultados: Resultado[], base: ModelProvider | null) {
  const filas = [
    "| Modo | Control | Agentes | n | Perdidos (%) | Sobrescritos | Duplicados | Rechazos | Recuperadas tras rechazo | write_file / edit_file | Vueltas por tarea | Tokens entrada por tarea | Extra por rechazo | Tiempo (s) |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  const csv = [
    "modo,condicion,agentes,repeticion,esperados,presentes,perdidos,sobrescritos,duplicados,tareas_terminadas,rechazos,tareas_con_rechazo,recuperadas," +
      "write_file,edit_file,read_file,otras_tools,vueltas,llamadas,tokens_entrada,tokens_salida,tokens_cache,errores,ms",
  ];
  for (const modo of MODOS) {
    for (const n of AGENTES) for (const condicion of CONDICIONES) {
      const rs = resultados.filter((x) => x.modo === modo && x.condicion === condicion && x.agentes === n);
      if (!rs.length) continue;
      const conR = rs.reduce((a, x) => a + x.tareasConRechazo, 0);
      const rec = rs.reduce((a, x) => a + x.recuperadas, 0);
      const extra = media(rs.flatMap((x) => x.entradaConRechazo)) - media(rs.flatMap((x) => x.entradaSinRechazo));
      filas.push(
        `| ${modo} | ${condicion} | ${n} | ${rs.length} | ${mds(rs.map((x) => (100 * x.perdidos) / x.esperados))} | ` +
          `${rs.reduce((a, x) => a + x.sobrescritos, 0)} | ${mds(rs.map((x) => x.duplicados))} | ` +
          `${mds(rs.map((x) => x.rechazos))} | ${conR ? `${rec}/${conR}` : "—"} | ` +
          `${rs.reduce((a, x) => a + x.writeFile, 0)} / ${rs.reduce((a, x) => a + x.editFile, 0)} | ` +
          `${mds(rs.map((x) => x.vueltas / x.esperados), 2)} | ${miles(media(rs.map((x) => x.gasto.entrada / x.esperados)))} | ` +
          `${conR ? `+${miles(extra)}` : "—"} | ${mds(rs.map((x) => x.ms / 1000))} |`,
      );
    }
  }
  for (const x of resultados) {
    csv.push(
      [x.modo, x.condicion, x.agentes, x.repeticion, x.esperados, x.presentes, x.perdidos, x.sobrescritos, x.duplicados, x.tareasTerminadas,
        x.rechazos, x.tareasConRechazo, x.recuperadas, x.writeFile, x.editFile, x.readFile, x.otrasTools, x.vueltas,
        x.gasto.llamadas, x.gasto.entrada, x.gasto.salida, x.gasto.cache, x.errores.length, Math.round(x.ms)].join(","),
    );
  }

  const total = resultados.reduce(
    (a, x) => ({ entrada: a.entrada + x.gasto.entrada, salida: a.salida + x.gasto.salida }),
    { entrada: 0, salida: 0 },
  );
  const encabezado =
    `Experimento de concurrencia con agentes reales (${new Date().toISOString().slice(0, 10)})\n\n` +
    `Modelo: ${SIMULADO ? "simulado" : base!.defaultModel} · agentes ${AGENTES.join(", ")} · ${TAREAS} tareas por agente · ` +
    `${REPETICIONES} repeticiones\n` +
    `Tokens totales: ${miles(total.entrada)} de entrada, ${miles(total.salida)} de salida.\n` +
    `Valores: media ± desviación estándar de las repeticiones. "n": repeticiones que hay detrás de cada fila. ` +
    `"Sobrescritos": total de cambios que sí se escribieron y otro agente borró. "Extra por rechazo": tokens de entrada de una tarea ` +
    `con al menos un rechazo menos los de una sin rechazo.\n\n`;
  const nombre = SIMULADO ? "concurrencia-real-simulado" : "concurrencia-real";
  await mkdir(SALIDA, { recursive: true });
  await writeFile(join(SALIDA, `${nombre}.md`), encabezado + filas.join("\n") + "\n", "utf8");
  await writeFile(join(SALIDA, `${nombre}.csv`), csv.join("\n") + "\n", "utf8");
  return { filas, total, nombre };
}

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  console.log("=== Experimento de concurrencia con agentes reales ===");
  console.log(
    `agentes ${AGENTES.join(", ")} · ${TAREAS} tareas por agente · ${REPETICIONES} repeticiones · modos ${MODOS.join(", ")} · ` +
      `condiciones ${CONDICIONES.map((c) => `${c} control`).join(", ")}` +
      (SIMULADO ? " · MODELO SIMULADO" : "") + "\n",
  );

  let base: ModelProvider | null = null;
  if (!SIMULADO) {
    base = crearProveedorVertex();
    if (!base) {
      console.error("Falta configurar Vertex (VERTEX_PROJECT y GOOGLE_APPLICATION_CREDENTIALS en .env).");
      process.exit(1);
    }
    const e = estimar();
    console.log(`Modelo: ${base.defaultModel}`);
    console.log(`Estimación: ${e.tareas} tareas, ~${miles(e.entrada)} tokens de entrada y ~${miles(e.salida)} de salida.`);
    if (PRECIO_ENTRADA || PRECIO_SALIDA) {
      const usd = (e.entrada * PRECIO_ENTRADA + e.salida * PRECIO_SALIDA) / 1e6;
      console.log(`Costo estimado: ~${f(usd, 2)} USD (sin contar caché).`);
    }
    if (!CONFIRMAR) {
      console.log("\nNo se corrió nada. Para correrlo de verdad agrega --confirmar.");
      return;
    }
  }

  const raiz = await mkdtemp(join(tmpdir(), "multi-concurrencia-real-"));
  const resultados: Resultado[] = [];
  try {
    for (const modo of MODOS) {
      for (const n of AGENTES) {
        for (let rep = 1; rep <= REPETICIONES; rep++) {
          // Las condiciones van alternadas, no una tanda completa y luego la otra:
          // así un rato lento de la API les pega a las dos por igual.
          for (const condicion of CONDICIONES) {
            const res = await corrida(base, modo, condicion, n, rep, raiz);
            resultados.push(res);
            console.log(
              `  ${modo} ${condicion} control, ${n} agentes, rep ${rep}: ${res.perdidos} perdidos de ${res.esperados} ` +
                `(${res.sobrescritos} sobrescritos), ${res.duplicados} duplicados, ${res.rechazos} rechazos, ` +
                `${res.recuperadas}/${res.tareasConRechazo} recuperadas, ` +
                `${miles(res.gasto.entrada)} tokens entrada, ${f(res.ms / 1000)} s`,
            );
            for (const e of res.errores) console.log(`    error: ${e}`);
            await guardar(resultados, base);
          }
        }
      }
    }
  } finally {
    await rm(raiz, { recursive: true, force: true });
  }

  const { filas, total, nombre } = await guardar(resultados, base);
  console.log("\n" + filas.join("\n"));
  console.log(`\nTokens totales: ${miles(total.entrada)} de entrada, ${miles(total.salida)} de salida.`);
  console.log(`Resultados en ${join(SALIDA, `${nombre}.md`)} y .csv`);

  // Con el modelo simulado y el control activo no se debe perder nada: si pasa, es el mecanismo y que
  // truene en CI. Con un modelo real una pérdida también puede ser el modelo, y
  // eso es un resultado, no un error.
  const perdidos = resultados.filter((x) => x.condicion === "con").reduce((a, x) => a + x.perdidos, 0);
  if (SIMULADO && perdidos > 0) {
    console.error(`\nSe perdieron ${perdidos} entradas con el control activo.`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
