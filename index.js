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
const chatsPausadosPorHumano = {}; // Guarda { 'numero@s.whatsapp.net': timestamp_expiracion }
const TIEMPO_PAUSA_MS = 30 * 60 * 1000; // 30 minutos de pausa si el dueño escribe

let cacheDatos = null;
let ultimaActualizacion = 0;

// Función auxiliar para esperar (ms)
const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
            browser: ['Bot Pizzeria', 'Chrome', '1.0.0'],
            markOnlineOnConnect: false // Evita aparecer "En línea" 24/7 (reduce sospechas de bot)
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
                console.log('✅ ¡Bot conectado y protegido en la nube!');
            }
        });

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            // Solo procesar mensajes nuevos en tiempo real (ignorar historial sincronizado)
            if (type !== 'notify') return;

            const msg = messages[0];
            if (!msg.message) return;

            const remitente = msg.key.remoteJid;

            // 1. FILTRO ESTRICTO DE ORIGEN: Solo chats privados reales
            if (!remitente || !remitente.endsWith('@s.whatsapp.net')) return;
            if (remitente === 'status@broadcast') return;

            // 2. DETECCIÓN DE INTERVENCIÓN DEL DUEÑO (fromMe)
            if (msg.key.fromMe) {
                // Si el dueño escribió manualmente en este chat, pausamos el bot por 30 min
                chatsPausadosPorHumano[remitente] = Date.now() + TIEMPO_PAUSA_MS;
                console.log(`⏸️ Intervención humana detectada en ${remitente}. Bot pausado 30 min.`);
                return;
            }

            // Verificar si este chat está actualmente bajo atención humana
            if (chatsPausadosPorHumano[remitente]) {
                if (Date.now() < chatsPausadosPorHumano[remitente]) {
                    return; // Sigue pausado, el bot guarda silencio
                } else {
                    delete chatsPausadosPorHumano[remitente]; // Ya pasaron 30 min, reactivar bot
                }
            }

            // 3. FILTRO ESTRICTO DE TIPO DE MENSAJE: Ignorar audios, fotos, stickers, videos, etc.
            const textoUsuario = msg.message.conversation || msg.message.extendedTextMessage?.text;
            if (!textoUsuario || textoUsuario.trim() === '') return;

            // Marcar mensaje como leído de forma natural antes de procesar
            await sock.readMessages([msg.key]);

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

                // Preparar el texto final que verá el cliente
                let textoAEnviar = respuestaIA;
                let esConfirmacion = false;
                let resumenOrden = '';

                if (respuestaIA.includes('[PEDIDO_CONFIRMADO]')) {
                    esConfirmacion = true;
                    const partes = respuestaIA.split('[PEDIDO_CONFIRMADO]');
                    textoAEnviar = partes[0].trim();
                    resumenOrden = partes[1] ? partes[1].trim() : textoAEnviar;
                }

                // 4. SIMULACIÓN DE ESCRITURA Y RETRASO DINÁMICO ANTIBANEO
                // Calcula 50ms por carácter (mínimo 2 segundos, máximo 12 segundos)
                const tiempoEscritura = Math.min(Math.max(textoAEnviar.length * 50, 2000), 12000);

                await sock.sendPresenceUpdate('composing', remitente);
                await esperar(tiempoEscritura);
                await sock.sendPresenceUpdate('paused', remitente);

                // Enviar respuesta al cliente
                await sock.sendMessage(remitente, { text: textoAEnviar }, { quoted: msg });

                // Si hubo pedido confirmado, notificar al dueño (sin activar la pausa humana)
                if (esConfirmacion) {
                    const telefonoCliente = remitente.split('@')[0];
                    const mensajeDueno = `🚨 *NUEVO PEDIDO / RESERVA* 🚨\n📱 *WhatsApp:* +${telefonoCliente}\n\n${resumenOrden}`;

                    await esperar(1500); // Pequeña pausa extra antes de enviar el segundo mensaje
                    await sock.sendMessage(NUMERO_DUENO, { text: mensajeDueno });
                    delete sesionesChat[remitente];
                }

Usa el código con precaución.
} catch (error) {
console.error('Error con la IA:', error);
await sock.sendPresenceUpdate('paused', remitente);
await sock.sendMessage(remitente, { text: 'Disculpa, tuve un pequeño problema técnico. ¿Podrías repetirme tu mensaje?' });
}
});
} catch (error) {
console.error('
