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
const NUMERO_DUENO = process.env.NUMERO_DUENO || '584121965220@s.whatsapp.net';

let qrActual = '';
let estadoConexion = 'Iniciando...';

const sesionesChat = {};
let cacheDatos = null;
let ultimaActualizacion = 0;

// --- SERVIDOR WEB PARA RENDER Y ESCANEO DE QR ---
app.get('/', async (req, res) => {
    if (estadoConexion === 'Conectado') {
        return res.send('<h1>✅ Bot de la Pizzería Conectado y Activo</h1>');
    }
    if (qrActual) {
        const imagenQR = await QRCode.toDataURL(qrActual);
        return res.send(`
            <div style="text-align:center; font-family:sans-serif; margin-top:50px;">
                <h2>Escanea el código QR con WhatsApp</h2>
                <img src="${imagenQR}" style="width:300px; height:300px;" />
                <p>Recarga esta página si el QR expira.</p>
            </div>
        `);
    }
    res.send(`<h1>⏳ Estado: ${estadoConexion}</h1><p>Recarga en 5 segundos...</p>`);
});

app.listen(PORT, () => {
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
            browser: ['Bot Pizzeria Render', 'Chrome', '1.0.0']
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
                console.log('Conexión cerrada. Reconectando:', debeReconectar);
                if (debeReconectar) iniciarBot();
            } else if (connection === 'open') {
                qrActual = '';
                estadoConexion = 'Conectado';
                console.log('✅ ¡Bot conectado y listo en la nube!');
            }
        });

        sock.ev.on('messages.upsert', async ({ messages }) => {
            const msg = messages[0];
            if (!msg.message || msg.key.fromMe) return;

            const remitente = msg.key.remoteJid;
            if (remitente.endsWith('@g.us') || remitente === 'status@broadcast') return;

            const textoUsuario = msg.message.conversation || msg.message.extendedTextMessage?.text;
            if (!textoUsuario) return;

            const datosNegocio = await obtenerDatosNegocio();
            if (!datosNegocio) {
                await sock.sendMessage(remitente, { text: 'Dame un segundo, estoy actualizando el menú. Escríbeme de nuevo en un momento.' });
                return;
            }

            const tasa = Number(datosNegocio.config.tasa_bcv);

            const instruccionSistema = `
Eres el asistente virtual de "${datosNegocio.config.nombre_negocio}". Eres amable, directo y usas emojis con moderación.

DATOS ACTUALIZADOS DEL LOCAL (USA EXCLUSIVAMENTE ESTO):
${JSON.stringify(datosNegocio)}

REGLAS DE MONEDA Y PAGO:
1. Los precios en el menú están en Dólares ($).
2. SIEMPRE que des el precio de un producto o el total de un pedido, muestra el monto en Dólares ($) Y su equivalente exacto en Bolívares (Bs) multiplicando por la tasa_bcv (${tasa} Bs/$). Ejemplo: "$10.00 (Bs. ${(10 * tasa).toFixed(2)})".
3. Si el cliente elige pagar por Pago Móvil, dale estos datos exactos:
   - Banco: ${datosNegocio.config.banco_pm}
   - Teléfono: ${datosNegocio.config.telefono_pm}
   - Cédula/RIF: ${datosNegocio.config.cedula_pm}
   - Monto exacto en Bs.

FLUJO DE ATENCIÓN:
1. Responde dudas sobre el menú, precios, horarios o delivery.
2. Toma el pedido paso a paso: producto, tamaño, modalidad (delivery o retiro en tienda), dirección (si es delivery) y método de pago.
3. Si desea reservar mesa, pide fecha, hora y cantidad de personas.
4. REQUISITO OBLIGATORIO ANTES DE CERRAR: Pide al cliente su **Nombre completo** y su **Cédula de Identidad**. No cierres la orden sin ambos datos.
5. Al confirmar el pedido con nombre y cédula, despídete amablemente y añade al final la etiqueta exacta: [PEDIDO_CONFIRMADO] seguida de la ficha resumen con: Nombre, Cédula, Pedido, Modalidad/Dirección, Método de pago y Total en $ y Bs.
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

                if (respuestaIA.includes('[PEDIDO_CONFIRMADO]')) {
                    const partes = respuestaIA.split('[PEDIDO_CONFIRMADO]');
                    const mensajeCliente = partes[0].trim();
                    const resumenOrden = partes[1] ? partes[1].trim() : mensajeCliente;

                    await sock.sendMessage(remitente, { text: mensajeCliente }, { quoted: msg });

                    const telefonoCliente = remitente.split('@')[0];
                    const mensajeDueno = `🚨 *NUEVO PEDIDO / RESERVA* 🚨\n📱 *WhatsApp:* +${telefonoCliente}\n\n${resumenOrden}`;

                    await sock.sendMessage(NUMERO_DUENO, { text: mensajeDueno });
                    delete sesionesChat[remitente];
                } else {
                    await sock.sendMessage(remitente, { text: respuestaIA }, { quoted: msg });
                }

            } catch (error) {
                console.error('Error con la IA:', error);
                await sock.sendMessage(remitente, { text: 'Disculpa, tuve un pequeño problema técnico. ¿Podrías repetirme tu mensaje?' });
            }
        });

    } catch (error) {
        console.error('❌ ERROR CRÍTICO AL INICIAR:', error);
    }
}

iniciarBot();