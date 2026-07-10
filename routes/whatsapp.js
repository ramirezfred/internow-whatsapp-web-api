const express = require('express');
const router = express.Router();
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js'); // Importamos MessageMedia para archivos
const qrcodeTerminal = require('qrcode-terminal'); // Para la consola
const QRCode = require('qrcode');                  // Para el Base64
const fs = require('fs');

let initTimeout = null;
let client = null;
let isReady = false;
let qrCodeValue = null; // Guardará el último string del QR generado

// Genera un retraso aleatorio entre un rango mínimo y máximo
const randomDelay = (min, max) => new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * (max - min + 1) + min)));

// Variable global para controlar si hay un envío masivo en progreso
let isSendingBulk = false;

// ==========================================
// FUNCIÓN AUXILIAR: INICIALIZAR CLIENTE
// ==========================================
function inicializarNuevoCliente() {
    console.log('Iniciando instancia de WhatsApp...');

    client = new Client({
        authStrategy: new LocalAuth(),
        puppeteer: {
            headless: false, // Si estás en local en tu PC de desarrollo, cámbialo temporalmente a 'false' para VER qué hace el navegador.
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu',
                '--no-zygote', // para evitar procesos zombies
                '--disable-background-timer-throttling',
                '--disable-backgrounding-occluded-windows',
                '--disable-renderer-backgrounding'
            ],
        },
    });

    // Eventos del Cliente de WhatsApp
    client.on('qr', async (qr) => {

        console.log('Nuevo código QR generado. Escanéalo en la terminal o a través de la interfaz web.');

        qrcodeTerminal.generate(qr, { small: true }); // Sigue mostrándose en consola por si acaso

        // qrcodeTerminal = qr; // Almacenamos el QR para mandárselo al frontend

        try {
            // Convertimos el string de texto plano a una imagen Base64 real
            // qrcode.toDataURL genera un string tipo: "data:image/png;base64,iVBORw0KGgo..."
            const qrBase64 = await QRCode.toDataURL(qr);
            
            // Opcional: Si en tu Angular vas a concatenar 'data:image/png;base64,', 
            // limpia el prefijo aquí separándolo por la coma:
            qrCodeValue = qrBase64.split(',')[1]; 
            
        } catch (err) {
            console.error('Error al generar la imagen Base64 del QR:', err);
            qrCodeValue = null;
        }

    });

    client.on('ready', () => {
        console.log('¡Client is ready!');
        isReady = true;
        qrCodeValue = null; // Ya no necesitamos almacenar el QR
    });

    client.on('message_create', message => {
        // console.log('Mensaje detectado:', message.body);

        // Comando de prueba de chatbot interactivo
        if (message.body === '!ping') {
            message.reply('pong');
        }
    });

    client.on('disconnected', async (reason) => {
        console.log('Cliente desconectado de WhatsApp:', reason);
        isReady = false;
        qrCodeValue = null;
        
        if (client) {
            try {
                await client.destroy();
                console.log('Cliente destruido limpiamente tras desconexión.');
            } catch (err) {
                console.error('Error al destruir tras desconexión:', err);
            }
        }
        client = null; 
    });

    client.on('auth_failure', msg => {
        console.error('Fallo de autenticación, reiniciando...', msg);
        isReady = false;
        qrCodeValue = null;
    });

    // Este log te dirá en qué paso de la carga de WhatsApp Web se queda trabado
    client.on('loading_screen', (percent, message) => {
        console.log('Cargando WhatsApp Web:', percent, '% -', message);
    });

    // Ejecutamos la inicialización asíncrona de Puppeteer
    client.initialize().catch(async (err) => {
        console.error('Error crítico al inicializar:', err);
        isReady = false;
        qrCodeValue = null;
        if (client) {
            try { await client.destroy(); } catch(e) {}
        }
        client = null;
    });
}

// ==========================================
// ENDPOINTS DE LA API
// ==========================================

// Endpoint para INICIAR la sesión a demanda
router.post('/login', (req, res) => {
    // Si ya existe una instancia activa, evaluamos su estado
    if (client) {
        if (isReady) {
            return res.json({ status: 'CONNECTED', message: 'El cliente ya está conectado.' });
        }
        if (qrCodeValue) {
            return res.json({ status: 'WAITING_QR', message: 'El cliente espera escaneo.', qr: qrCodeValue });
        }
        return res.json({ status: 'INITIALIZING', message: 'El cliente se está iniciando.' });
    }

    // Doble verificación: Colchón de 1.5 segundos para asegurar que el sistema operativo
    // haya soltado por completo los candados de carpetas anteriores antes de arrancar.
    initTimeout = setTimeout(() => {
        try {
            if (!client) inicializarNuevoCliente();
        } catch (e) {
            console.error("Error al arrancar el nuevo cliente en diferido:", e);
        } finally {
            initTimeout = null; // Se limpia a sí mismo una vez ejecutado
        }
    }, 1500);

    res.json({ status: 'STARTED', message: 'Iniciando limpieza y apertura del navegador en segundo plano.' });
});

// Endpoint para CONSULTAR el estado actual de la sesión
router.get('/status', (req, res) => {
    if (!client) {
        return res.json({ status: 'DISCONNECTED', message: 'No se ha iniciado ninguna sesión.' });
    }
    if (isReady) {
        return res.json({ status: 'CONNECTED', message: 'Cliente conectado y listo.' });
    }
    if (qrCodeValue) {
        return res.json({ status: 'WAITING_QR', qr: qrCodeValue, message: 'Esperando escaneo de código QR.' });
    }
    return res.json({ status: 'INITIALIZING', message: 'Cargando WhatsApp Web...' });
});

// Endpoint para ENVIAR mensajes (Texto y Múltiples Archivos Adjuntos con Delay)
router.post('/send', async (req, res) => {
    const { numeroDestino, mensaje, files } = req.body;

    if (!numeroDestino) {
        return res.status(400).json({ error: 'El número de destino es requerido' });
    }

    if (!client || !isReady) {
        return res.status(503).json({ error: 'El servicio de WhatsApp no está listo o está desconectado. Inicia sesión primero.' });
    }

    try {

        // --- 1. LIMPIEZA DEL NÚMERO ---
        // Elimina el '+', espacios, guiones, paréntesis y cualquier carácter no numérico
        let numeroLimpio = numeroDestino.toString().replace(/[\s\+\-\(\)]/g, '');

        // Validación opcional: Asegurar que solo contenga dígitos y una longitud mínima lógica (ej. 10 a 15 dígitos)
        if (!/^\d{10,15}$/.test(numeroLimpio)) {
            return res.status(400).json({ 
                error: `El formato del número '${numeroDestino}' es inválido. Asegúrate de incluir el código de país sin el signo +.` 
            });
        }

        // --- 2. VALIDACIÓN REAL EN WHATSAPP ---
        console.log(`Verificando existencia de WhatsApp para: ${numeroLimpio}`);
        
        // client.getNumberId() busca internamente si el número existe en los servidores de Meta
        const numberDetails = await client.getNumberId(numeroLimpio);

        if (!numberDetails || !numberDetails._serialized) {
            return res.status(404).json({ 
                error: `El número ${numeroLimpio} no está registrado en WhatsApp o tiene un código de país incorrecto.` 
            });
        }

        // El ID serializado ya viene con el formato correcto de WhatsApp (ej: "584123456789@c.us")
        const chatId = numberDetails._serialized;

        // const chatId = `${numeroDestino}@c.us`;
        let responses = [];

        // 1. Si no hay archivos, enviamos solo el texto de inmediato
        if (!files || files.length === 0) {
            if (!mensaje) {
                return res.status(400).json({ error: 'Se requiere un mensaje o al menos un archivo adjunto.' });
            }
            const response = await client.sendMessage(chatId, mensaje);
            responses.push(response);
        } else {
            // 2. Si hay archivos, los procesamos secuencialmente
            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                const { fileBase64, mimeType, fileName } = file;

                if (fileBase64 && mimeType) {
                    const media = new MessageMedia(mimeType, fileBase64, fileName || `archivo_${i + 1}`);
                    
                    // El texto se asocia como comentario solo al primer archivo
                    const options = i === 0 && mensaje ? { caption: mensaje } : {};
                    
                    const response = await client.sendMessage(chatId, media, options);
                    responses.push(response);

                    // 3. Aplicamos el delay de 2 segundos (2000 ms) SIEMPRE Y CUANDO no sea el último archivo
                    if (i < files.length - 1) {
                        console.log(`Archivo ${i + 1} enviado. Esperando 2 segundos antes del siguiente...`);
                        await randomDelay(4000, 8000); // Entre 4 y 8 segundos
                    }
                }
            }
        }

        res.json({ message: 'Enviado con éxito', responses });
    } catch (error) {
        console.error('Error al enviar mensaje:', error);

        if (error.message.includes('detached Frame') || error.message.includes('Session closed')) {
            isReady = false;
            qrCodeValue = null;
            const badClient = client; 
            client = null;

            console.log('Sesión corrupta detectada. Limpiando procesos antiguos...');
            if (badClient) {
                (async () => {
                    try {
                        await badClient.destroy();
                        console.log('Navegador antiguo cerrado con éxito.');
                    } catch (err) {
                        console.error('Error al destruir el cliente colgado:', err);
                    }
                })();
            }
            return res.status(503).json({ error: 'La sesión de WhatsApp se corrompió. Se está reiniciando el servicio, intenta loguearte de nuevo.' });
        }

        res.status(500).json({ error: 'Error interno al intentar enviar los mensajes.' });
    }
});

// Endpoint para ENVIAR mensajes masivos (Bulk) con personalización y archivos adjuntos
router.post('/send-bulk', async (req, res) => {
    // 'numeros' ahora viene como un Array de Objetos: [{ nombre: 'Freddy', telefono: '58...' }]
    const { numeros, mensaje, files } = req.body; 

    if (!numeros || !Array.isArray(numeros) || numeros.length === 0) {
        return res.status(400).json({ error: 'Se requiere un array de destinos.' });
    }

    if (!client || !isReady) {
        return res.status(503).json({ error: 'El servicio de WhatsApp no está listo.' });
    }

    if (isSendingBulk) {
        return res.status(423).json({ error: 'Ya hay un envío masivo en progreso. Por favor, espera a que termine.' });
    }

    // 1. Respondemos DE INMEDIATO a Angular
    res.json({ 
        status: 'PROCESSING', 
        message: `El envío masivo a ${numeros.length} contactos ha comenzado en segundo plano.` 
    });

    // 2. Procesamos en segundo plano (Background)
    isSendingBulk = true;

    (async () => {
        console.log(`=== Iniciando envío masivo para ${numeros.length} contactos ===`);
        
        for (let i = 0; i < numeros.length; i++) {
            // Si por alguna razón el cliente se desconecta en medio del envío
            if (!client || !isReady) {
                console.error('Se interrumpió el envío masivo: Cliente desconectado.');
                break;
            }

            // Extraemos las propiedades del objeto actual
            const contacto = numeros[i];
            const nombreUsuario = contacto.nombre || '';
            const numeroDestino = contacto.telefono;
            
            if (!numeroDestino) {
                console.warn(`Elemento en el índice ${i} saltado por no contener la propiedad 'telefono'.`);
                continue;
            }
            
            try {
                // --- REEMPLAZO DINÁMICO DEL NOMBRE ---
                // Si el mensaje contiene USERNAME, se reemplaza globalmente por el nombre del objeto
                let mensajePersonalizado = mensaje ? mensaje.replace(/USERNAME/g, nombreUsuario) : '';

                // Limpieza básica del número de teléfono
                let numeroLimpio = numeroDestino.toString().replace(/[\s\+\-\(\)]/g, '');
                
                // Validar si existe en WhatsApp
                const numberDetails = await client.getNumberId(numeroLimpio);
                
                if (!numberDetails) {
                    console.warn(`Número saltado (No tiene WhatsApp): ${numeroLimpio}`);
                    continue; 
                }

                const chatId = numberDetails._serialized;

                // Enviar Mensaje de texto o Archivos
                if (!files || files.length === 0) {
                    await client.sendMessage(chatId, mensajePersonalizado);
                } else {
                    // Iterar tus archivos (lógica secuencial con MessageMedia)
                    for (let j = 0; j < files.length; j++) {
                        const file = files[j];
                        const media = new MessageMedia(file.mimeType, file.fileBase64, file.fileName);
                        
                        // El texto personalizado se asocia como comentario solo al primer archivo
                        const options = j === 0 && mensajePersonalizado ? { caption: mensajePersonalizado } : {};
                        await client.sendMessage(chatId, media, options);
                        
                        // Aplicamos el delay entre archivos usando 'j' para evaluar el índice interno
                        if (j < files.length - 1) {
                            console.log(`Archivo ${j + 1} enviado a ${nombreUsuario}. Esperando unos segundos antes del siguiente archivo...`);
                            await randomDelay(3000, 5000); // Entre 3 y 5 segundos
                        }
                    }
                }

                console.log(`[${i + 1}/${numeros.length}] Enviado con éxito a ${nombreUsuario} (${numeroLimpio})`);

                // --- ANTIBANEO CRUCIAL ---
                // Si faltan más números por enviar, esperamos un tiempo variable y humano
                if (i < numeros.length - 1) {
                    const tiempoEspera = Math.floor(Math.random() * (10000 - 5000 + 1) + 5000); 
                    console.log(`Esperando ${tiempoEspera / 1000} segundos antes del siguiente chat...`);
                    await new Promise(resolve => setTimeout(resolve, tiempoEspera));
                }

            } catch (err) {
                console.error(`Error enviando a ${numeroDestino}:`, err.message);
            }
        }

        console.log('=== Envío masivo finalizado ===');
        isSendingBulk = false;
    })(); 
});

// Endpoint para REINICIAR completamente la sesión y limpiar caché
router.post('/reset', async (req, res) => {
    console.log('Petición de reinicio absoluto recibida (Limpieza de sesión y caché)...');
    
    try {
        // 1. Cancelar cualquier inicio en diferido pendiente
        if (initTimeout) {
            clearTimeout(initTimeout);
            initTimeout = null;
            console.log('Timeout de inicialización cancelado.');
        }

        // 2. Destruir el cliente existente y cerrar Chromium
        if (client) {
            try {
                await client.destroy();
                console.log('Instancia de Puppeteer destruida con éxito.');
            } catch (e) {
                console.warn('El cliente no se pudo destruir (posiblemente ya estaba cerrado):', e.message);
            }
            client = null;

            // Breve pausa de 1 segundo para garantizar que el sistema operativo libere los archivos
            await new Promise(resolve => setTimeout(resolve, 1000));
        }

        // 3. Resetear variables de estado global
        isReady = false;
        qrCodeValue = null;

        // 4. Limpiar carpeta de autenticación (.wwebjs_auth)
        const authPath = './.wwebjs_auth';
        if (fs.existsSync(authPath)) {
            try {
                fs.rmSync(authPath, { recursive: true, force: true });
                console.log('Carpeta de autenticación (.wwebjs_auth) eliminada correctamente.');
            } catch (fsError) {
                console.error('No se pudo borrar la carpeta de autenticación (recurso ocupado):', fsError.message);
            }
        }

        // 5. Limpiar carpeta de caché de WhatsApp Web (.wwebjs_cache)
        const cachePath = './.wwebjs_cache';
        if (fs.existsSync(cachePath)) {
            try {
                fs.rmSync(cachePath, { recursive: true, force: true });
                console.log('Carpeta de caché (.wwebjs_cache) eliminada correctamente.');
            } catch (cacheError) {
                console.error('No se pudo borrar la carpeta de caché (recurso ocupado):', cacheError.message);
            }
        }

        console.log('¡Servicio y cachés reiniciados por completo!');
        
        res.json({ 
            status: 'RESET', 
            message: 'Sesión, autenticación y caché eliminados correctamente. Ya puedes volver a loguearte con /login.' 
        });

    } catch (error) {
        console.error('Error crítico durante el proceso de reinicio:', error);
        res.status(500).json({ error: 'Error interno al intentar reiniciar la sesión' });
    }
});

// Endpoint para DETENER el proceso de Puppeteer y Chromium sin borrar la sesión guardada
router.post('/stop', async (req, res) => {
    console.log('Petición de detención forzada recibida (Matando proceso Chromium)...');
    
    try {
        // 1. Cancelar cualquier inicio diferido en cola
        if (initTimeout) {
            clearTimeout(initTimeout);
            initTimeout = null;
            console.log('Timeout de inicialización cancelado.');
        }

        // 2. Matar el proceso de Puppeteer
        if (client) {
            try {
                // destroy() cierra todas las pestañas y mata el proceso binario de Chromium
                await client.destroy(); 
                console.log('Instancia de Puppeteer destruida con éxito.');
            } catch (e) {
                console.warn('El proceso ya estaba cerrado o no se pudo destruir:', e.message);
            }
            client = null; // Liberamos la referencia en memoria

            // Pausa de seguridad para que el Sistema Operativo libere los descriptores de archivos
            await new Promise(resolve => setTimeout(resolve, 1000));
        }

        // 3. Resetear banderas de estado de la API
        isReady = false;
        qrCodeValue = null;
        if (typeof isSendingBulk !== 'undefined') isSendingBulk = false; // Detiene la bandera de envío masivo si existía

        console.log('¡Proceso Chromium destruido y variables reseteadas!');
        
        res.json({ 
            status: 'RESET', 
            message: 'El proceso del navegador se ha cerrado. La sesión sigue guardada; puedes volver a arrancar con /login.' 
        });

    } catch (error) {
        console.error('Error crítico al matar el proceso:', error);
        res.status(500).json({ error: 'Error interno al intentar detener el navegador' });
    }
});


module.exports = router;