import express, { Request, Response } from "express";
import { randomUUID } from "node:crypto"; // Para valores aleatorios
import { Worker } from "node:worker_threads";
import path from "node:path";
import { contarPrimos } from "./calculo";
import { medirLatencia, resumenMetricas } from "./metricas";
import { contarPrimosEnPool, estadoPool } from "./pool";
import {llamarConReintentos, aHttp} from "./inventario-grcp";

const PORT = Number(process.env.PORT ?? 3000);
const INVENTARIO_URL = process.env.INVENTARIO_URL ?? "http://localhost:3001";
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 500);
const REPORTE_N = Number(process.env.REPORTE_N ?? 8_000_000);

interface Pedido {
  id: string;
  sku: string;
  cantidad: number;
  creadoEn: string;
}

const pedidos: Pedido[] = [];
const app = express();
const porClave = new Map<string, Pedido>();
const enProceso = new Set<string>();

app.use(express.json());
app.use(medirLatencia); // Interceptor registrado aquí

app.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", servicio: "pedidos" });
});

app.get("/health/ready", async (_req: Request, res: Response) => {
  const inicio = performance.now();
  try {
    const r = await fetch(`${INVENTARIO_URL}/health`, { signal: AbortSignal.timeout(1000) });
    const ms = Math.round(performance.now() - inicio);
    if (!r.ok) {
      res.status(503).json({ status: "no-listo", inventario: "respondió HTTP " + r.status, ms });
      return;
    }
    res.json({ status: "listo", inventario: "ok", ms });
  } catch (error) {
    const ms = Math.round(performance.now() - inicio);
    const e = error as Error & { cause?: { code?: string } };
    const motivo = e.name === "TimeoutError"
      ? "timeout: no contestó en 1000ms"
      : "no se pudo conectar (" + (e.cause?.code ?? e.message) + ")";
    res.status(503).json({ status: "no-listo", inventario: motivo, ms });
  }
});

app.get("/pedidos", (_req: Request, res: Response) => {
  res.json(pedidos);
});

app.post("/pedidos", async (req: Request, res: Response) => {
  const { sku, cantidad } = req.body ?? {};
  if (typeof sku !== "string" || !Number.isInteger(cantidad) || cantidad <= 0 || cantidad > 2147483647) {
    res.status(400).json({ error: "tipos de datos incorrectos o cantidad negativa" });
    return;
  }
  const inicio = performance.now(); // para tomar el tiempo de inicio
  const clave = req.header("Idempotency-Key")?.trim() || randomUUID();

  const previo = porClave.get(clave);
  if (previo) {
    if (previo.sku !== sku || previo.cantidad !== cantidad) {
     res.status(422).json({ error: "clave ya usada con otros datos" });
      return;
    }
    res.set("Idempotent-Replayed", "true").status(201).json(previo);
    return;
  }
  if (enProceso.has(clave)) {
    res.status(409).json({ error: "pedido con esta clave en proceso" });
    return;
  }
  enProceso.add(clave);

  try {
    await llamarConReintentos("Reservar", { sku, cantidad, clave });
   const pedido: Pedido = { id: randomUUID(), sku, cantidad, creadoEn: new Date().toISOString() };
   pedidos.push(pedido);
   porClave.set(clave, pedido);
   res.status(201).json(pedido);
  } catch (error) {
    const duracionMS = Math.round(performance.now() - inicio);
   const { status, cuerpo } = aHttp(error);
   console.error("[pedidos] " + cuerpo.error + ": " + cuerpo.motivo);
   res.status(status).json({ ...cuerpo, duracionMS });
  } finally {
    enProceso.delete(clave);
  }

/*
  // nueva llamada por gpc
  try{
    const id = randomUUID();
    await llamarConReintentos<{sku:string;reservado:number;restante:number}>("Reservar", {sku, cantidad, clave: id});    
    const pedido: Pedido = { id, sku, cantidad, creadoEn: new Date().toISOString() };

    //const pedido: Pedido = { id: randomUUID(), sku, cantidad, creadoEn: new Date().toISOString() };

    pedidos.push(pedido);
    res.status(201).json(pedido);
  } catch(error){
      const duracionMS = Math.round(performance.now() - inicio);
      const {status, cuerpo} = aHttp(error);
      console.error("[pedidos]"+ cuerpo.error + ":"+ cuerpo.motivo);
      res.status(status).json({...cuerpo,duracionMS});
    }
*/

/*
  try {
    const r = await fetch(`${INVENTARIO_URL}/stock/${encodeURIComponent(sku)}/reservar`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cantidad }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 404) {
      res.status(404).json({ error: "sku no existe en inventario" });
      return;
    }
    if (r.status === 409) {
      const detalle = await r.json().catch(() => null);
      res.status(409).json({ error: "stock insuficiente", detalle });
      return;
    }
    if (!r.ok) {
      const detalle = await r.json().catch(() => null);
      res.status(r.status).json({ error: "inventario rechazó la reserva", detalle });
      return;
    }
    const pedido: Pedido = { id: randomUUID(), sku, cantidad, creadoEn: new Date().toISOString() };
    pedidos.push(pedido);
    res.status(201).json(pedido);
  } catch (error) {
    const duracionMS = Math.round(performance.now() - inicio);
    const e = error as Error & { cause?: { code?: string } };
    const motivo = e.name === "TimeoutError"
      ? "Inventario no contestó en " + TIMEOUT_MS + "ms"
      : "no se pudo conectar con inventario (" + (e.cause?.code ?? e.message) + ")";
    console.error("pedido sku=" + sku + ": " + motivo);
    res.status(503).json({ error: "inventario no disponible: " + motivo, duracionMS });
  }
*/
});


function leerN(req: Request): number {
  const n = Number(req.query.n ?? REPORTE_N);
  return Number.isInteger(n) && n > 0 && n <= 50_000_000 ? n : REPORTE_N;
}

// Un worker nuevo por petición, sin límite (para comparar con el pool)
function contarPrimosEnWorker(n: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const archivo = path.join(__dirname, "worker-reporte.js");
    const w = new Worker(archivo, { workerData: { n } });
    w.once("message", (primos: number) => resolve(primos));
    w.once("error", reject);
  });
}

app.get("/reporte/bloqueante", (req: Request, res: Response) => {
  const n = leerN(req);
  const inicio = performance.now();
  const primos = contarPrimos(n);
  const duracionMS = Math.round(performance.now() - inicio);
  res.json({ modo: "bloqueando", n, primos, duracionMS });
});

app.get("/reporte/worker", async (req: Request, res: Response) => {
  const n = leerN(req);
  const inicio = performance.now();
  try {
    const primos = await contarPrimosEnWorker(n);
    const duracionMS = Math.round(performance.now() - inicio);
    res.json({ modo: "worker", n, primos, duracionMS });
  } catch {
    res.status(500).json({ error: "Error interno" });
  }
});

app.get("/reporte/pool", async (req: Request, res: Response) => {
  const n = leerN(req);
  const inicio = performance.now();
  try {
    const primos = await contarPrimosEnPool(n);
    const duracionMS = Math.round(performance.now() - inicio);
    res.json({ modo: "pool", n, primos, duracionMS });
  } catch (error) {
    const e = error as Error;
    if (e.name === "PoolLleno") {
      res.status(503).header("Retry-After", "1").json({
        error: "Pool lleno",
        estado: estadoPool(),
      });
    } else {
      res.status(500).json({ error: "Error interno" });
    }
  }
});

app.get("/metricas", (_req: Request, res: Response) => {
  res.json({ ...resumenMetricas(), pool: estadoPool() });
});

app.listen(PORT, () => {
  console.log(
    "servicio de pedidos escuchando en el puerto: " + PORT +
    " inventario: " + INVENTARIO_URL + " timeout: " + TIMEOUT_MS + "ms"
  );
});
