import path from "node:path"
import * as grpc from "@grpc/grpc-js"
import * as protoLoader from "@grpc/proto-loader"

const GRPC_PORT = Number(process.env.GRPC_PORT??50051);

const definicion = protoLoader.loadSync(path.join(__dirname, "../proto/inventario.proto"), {
    keepCase: true, //se van a usar los mismos campos del contrato
    defaults: true, //si un campo llega o no tiene valor, por defecto 0
});

const paquete = grpc.loadPackageDefinition(definicion) as any;

interface SolicitudStock{
    sku: string;
}
interface Stock{
    sku: string;
    disponible: number;
}

interface SolicitudReserva{
    sku: string;
    cantidad: number;
    clave: string;
}

interface Reserva{
    sku: string;
    reservado: number;
    restante: number;
}

const esperar = (ms:number) => new Promise <void>((r)=> setTimeout(r,ms));
// agregamos variable para emular demora del la pasuas del docker
export const caos = {lentas: 0};
const reservasHechas = new Map<string, Reserva>();


export function iniciarGrpc(stock: Map<string, number>, retardoMs: number){
    async function consultarStock(
        call: grpc.ServerUnaryCall<SolicitudStock, Stock>, 
        callback: grpc.sendUnaryData<Stock>
    ){
        if(retardoMs>0) await esperar(retardoMs);
        const sku = call.request.sku;
        const disponible = stock.get(sku);
        if(disponible===undefined){
            callback({code:grpc.status.NOT_FOUND, details: "sku no encontrado "+sku}, null);
            return;
        }
        callback(null, {sku, disponible});
    }

    async function reservar(
        call: grpc.ServerUnaryCall<SolicitudReserva, Reserva>,
        callback: grpc.sendUnaryData<Reserva>
    ){
        let demora= retardoMs;
        if(caos.lentas>0){
            caos.lentas--;
            demora= 3000;
            console.log("[caos] esta reserva tarda 3s");
        }
        if(demora>0) await esperar(demora);

        //validamos si la clave ya ha sido registrada
        const { sku, cantidad, clave } = call.request;
        const previa = reservasHechas.get(clave);
        if(previa){
            // misma clave pero otros datos: se rechaza
            if(previa.sku !== sku || previa.reservado !== cantidad){
                console.log("ALREADY_EXISTS: la clave " + clave + " ya se usó con "
                    + previa.reservado + " de " + previa.sku
                    + " y ahora llega con " + cantidad + " de " + sku);
                callback({
                    code: grpc.status.ALREADY_EXISTS,
                    details: "la clave " + clave + " ya se usó con otros datos"
                }, null);
                return;
            }
            // misma clave y mismos datos: se devuelve la reserva original
            console.log("clave repetida " + clave + ": se devuelve la reserva original");
            callback(null, previa);
            return;
        }

        if (!Number.isInteger(cantidad) || cantidad <= 0) {
            callback({ code: grpc.status.INVALID_ARGUMENT, details: "La cantidad debe ser un entero mayor que 0" }, null);
            return;
        }

        const disponible = stock.get(sku);
        if (disponible === undefined) {
            callback({ code: grpc.status.NOT_FOUND, details: "SKU no encontrado: " + sku }, null);
            return;
        }

        if (disponible < cantidad) {
            callback({ code: grpc.status.FAILED_PRECONDITION, details: "Stock insuficiente" }, null);
            return;
        }

        stock.set(sku, disponible - cantidad);
        const reserva: Reserva = { sku, reservado: cantidad, restante: disponible - cantidad };
        if (clave) reservasHechas.set(clave, reserva);
        console.log("reservadas " + cantidad + " de " + sku + " quedan " + reserva.restante + " clave " + clave);
        callback(null, reserva);
    }

    const servidor = new grpc.Server();
    servidor.addService(paquete.inventario.Inventario.service,{
        ConsultarStock: consultarStock,
        Reservar: reservar,
    });
    servidor.bindAsync(`0.0.0.0:${GRPC_PORT}`, grpc.ServerCredentials.createInsecure(), (err)=>{
        if(err) throw err;
        console.log("GRPC de inventario escuchando en el puerto:"+ GRPC_PORT);
    });
}