require('dotenv').config();
const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const PORT = process.env.PORT || 3000;

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const SHEETS_URL = process.env.SHEETS_URL;
const NUMERO_DUENO = process.env.NUMERO_DUENO || '584120000000@s.whatsapp.net';

let qrActual = '';
let estadoConexion = 'Iniciando...';

const sesionesChat = {};
const chatsPausadosPorHumano = {};
const mensajesEnviadosPorBot = new Set(); // Evita que el bot se pause a sí mismo
const TIEMPO_PAUSA_MS = 30 * 60 * 1000; // 30 minutos

let cacheDatos = null;
let ultimaActualizacion = 0;

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- SERVIDOR WEB PARA RENDER Y ESCANEO DE QR ---
app.get('/', async (req, res) => {
    if (estadoConexion === 'Conectado') {
        return res.send('<h1>Bot de la Pizzeria Conectado y Activo</h1>');
    }
    if (qrActual) {
        const imagenQR = await QRCode.toDataURL(qrActual);
        return res.send(`
            <div style="text-align:center; font-family:sans-serif; margin-top:50px;">
                <h2>Escanea el codigo QR con WhatsApp</h2>
                <img src="${imagenQR}" style="width:300px; height:300px;" />
                <p>Recarga esta pagina si el QR expira.</p>
            </div>
        `);
    }
    res.send(`<h1>Estado: ${estadoConexion}</h1><p>Recarga en 5 segundos...</p>`);
});

// En Render es recomendable escuchar en '0.0.0.0'
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Servidor web escuchando en el puerto ${PORT}`);
});

// --- LÓGICA DE GOOGLE SHEETS ---
async function obtenerDatosNegocio() {
    const ahora = Date.now();
    if (cacheDatos && (ahora - ultimaActualizacion < 120000)) {
        return cacheDatos;
    }
    try {
        const res = await fetch(SHEETS_URL);
        cacheDatos = await res.json();
        ultimaActualizacion = ahora;
        return cacheDatos;
    } catch (error) {
        console.error('Error leyendo Google Sheets:', error);
        return cacheDatos;
    }
}

// --- LÓGICA DE WHATSAPP + IA ---
async function iniciarBot() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
        const { version } = await fetchLatestBaileysVersion();

        const sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Bot Pizzeria', 'Chrome', '1.0.0'],
            markOnlineOnConnect: false
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                qrActual = qr;
                estadoConexion = 'Esperando escaneo de QR';
                console.log('Nuevo QR generado. Abre la URL web para escanearlo.');
            }

            if (connection === 'close') {
                qrActual = '';
                estadoConexion = 'Desconectado';
                const debeReconectar = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
                console.log('Conexion cerrada. Reconectando:', debeReconectar);
                if (debeReconectar) iniciarBot();
            } else if (connection === 'open') {
                qrActual = '';
                estadoConexion = 'Conectado';
                console.log('Bot conectado y protegido en la nube.');
            }
        });

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;

            const msg = messages[0];
            if (!msg.message) return;

            const remitente = msg.key.remoteJid;
            const idMensaje = msg.key.id;

            // Log para ver en Render exactamente qué entra
            console.log(`📩 Mensaje recibido de: ${remitente} | fromMe: ${msg.key.fromMe}`);

            // 1. FILTRO CORREGIDO: Acepta chats privados normales (@s.whatsapp.net) y privados con LID (@lid)
            const esChatPrivado = remitente && (remitente.endsWith('@s.whatsapp.net') || remitente.endsWith('@lid'));
            if (!esChatPrivado || remitente === 'status@broadcast') return;

            // 2. DETECCIÓN DE INTERVENCIÓN DEL DUEÑO (fromMe)
            if (msg.key.fromMe) {
                if (mensajesEnviadosPorBot.has(idMensaje)) {
                    mensajesEnviadosPorBot.delete(idMensaje);
                    return;
                }
                chatsPausadosPorHumano[remitente] = Date.now() + TIEMPO_PAUSA_MS;
                console.log(`⏸️ Intervención humana en ${remitente}. Bot pausado 30 min.`);
                return;
            }

            if (chatsPausadosPorHumano[remitente]) {
                if (Date.now() < chatsPausadosPorHumano[remitente]) {
                    return;
                } else {
                    delete chatsPausadosPorHumano[remitente];
                }
            }

            // 3. FILTRO DE TEXTO PURO
            const textoUsuario = msg.message.conversation || msg.message.extendedTextMessage?.text;
            if (!textoUsuario || textoUsuario.trim() === '') {
                console.log('⚠️ Mensaje ignorado (no es texto plano).');
                return;
            }

            await sock.readMessages([msg.key]);

            const datosNegocio = await obtenerDatosNegocio();
            if (!datosNegocio) {
                const enviado = await sock.sendMessage(remitente, { text: 'Dame un segundo, estoy actualizando el menu. Escribeme de nuevo en un momento.' });
                if (enviado?.key?.id) mensajesEnviadosPorBot.add(enviado.key.id);
                return;
            }

            const tasa = Number(datosNegocio.config.tasa_bcv);

            const instruccionSistema = `
Eres el asistente virtual de "${datosNegocio.config.nombre_negocio}". Eres amable, directo y usas emojis con moderacion.

DATOS ACTUALIZADOS DEL LOCAL (USA EXCLUSIVAMENTE ESTO):
${JSON.stringify(datosNegocio)}

REGLAS DE MONEDA Y PAGO:
1. Los precios en el menu estan en Dolares ($).
2. SIEMPRE que des el precio de un producto o el total de un pedido, muestra el monto en Dolares ($) Y su equivalente exacto en Bolivares (Bs) multiplicando por la tasa_bcv (${tasa} Bs/$). Ejemplo: "$10.00 (Bs. ${(10 * tasa).toFixed(2)})".
3. Si el cliente elige pagar por Pago Movil, dale estos datos exactos:
   - Banco: ${datosNegocio.config.banco_pm}
   - Telefono: ${datosNegocio.config.telefono_pm}
   - Cedula/RIF: ${datosNegocio.config.cedula_pm}
   - Monto exacto en Bs.

FLUJO DE ATENCION:
1. Responde dudas sobre el menu, precios, horarios o delivery.
2. Toma el pedido paso a paso: producto, tamano, modalidad (delivery o retiro en tienda), direccion (si es delivery) y metodo de pago.
3. Si desea reservar mesa, pide fecha, hora y cantidad de personas.
4. REQUISITO OBLIGATORIO ANTES DE CERRAR: Pide al cliente su **Nombre completo** y su **Cedula de Identidad**. No cierres la orden sin ambos datos.
5. Al confirmar el pedido con nombre y cedula, despidete amablemente y anade al final la etiqueta exacta: [PEDIDO_CONFIRMADO] seguida de la ficha resumen con: Nombre, Cedula, Pedido, Modalidad/Direccion, Metodo de pago y Total en $ y Bs.
`;

            if (!sesionesChat[remitente]) {
                sesionesChat[remitente] = [];
            }

            sesionesChat[remitente].push({ role: 'user', parts: [{ text: textoUsuario }] });

            try {
                const response = await ai.models.generateContent({
                    model: 'gemini-3.5-flash-lite',
                    contents: sesionesChat[remitente],
                    config: {
                        systemInstruction: instruccionSistema,
                        temperature: 0.2
                    }
                });

                const respuestaIA = response.text;

                sesionesChat[remitente].push({ role: 'model', parts: [{ text: respuestaIA }] });
                if (sesionesChat[remitente].length > 16) {
                    sesionesChat[remitente] = sesionesChat[remitente].slice(-16);
                }

                let textoAEnviar = respuestaIA;
                let esConfirmacion = false;
                let resumenOrden = '';

                if (respuestaIA.includes('[PEDIDO_CONFIRMADO]')) {
                    esConfirmacion = true;
                    const partes = respuestaIA.split('[PEDIDO_CONFIRMADO]');
                    textoAEnviar = partes[0].trim();
                    resumenOrden = partes[1] ? partes[1].trim() : textoAEnviar;
                }

                const tiempoEscritura = Math.min(Math.max(textoAEnviar.length * 50, 2000), 12000);

                await sock.sendPresenceUpdate('composing', remitente);
                await esperar(tiempoEscritura);
                await sock.sendPresenceUpdate('paused', remitente);

                const msgEnviado = await sock.sendMessage(remitente, { text: textoAEnviar }, { quoted: msg });
                if (msgEnviado?.key?.id) mensajesEnviadosPorBot.add(msgEnviado.key.id);

                if (esConfirmacion) {
                    const telefonoCliente = remitente.split('@')[0];
                    const mensajeDueno = `NUEVO PEDIDO / RESERVA\nWhatsApp: +${telefonoCliente}\n\n${resumenOrden}`;

                    await esperar(1500);
                    const msgDueno = await sock.sendMessage(NUMERO_DUENO, { text: mensajeDueno });
                    if (msgDueno?.key?.id) mensajesEnviadosPorBot.add(msgDueno.key.id);
                    delete sesionesChat[remitente];
                }

            } catch (error) {
                console.error('Error con la IA:', error);
                await sock.sendPresenceUpdate('paused', remitente);
                const msgError = await sock.sendMessage(remitente, { text: 'Disculpa, tuve un pequeno problema tecnico. Podrias repetirme tu mensaje?' });
                if (msgError?.key?.id) mensajesEnviadosPorBot.add(msgError.key.id);
            }
        });
} catch (error) {
console.error('ERROR CRITICO AL INICIAR:', error);
}
}
iniciarBot();
