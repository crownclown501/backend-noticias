const express = require('express');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Rate limit en memoria para /api/ con limpieza periódica
const rateLimitMap = new Map();
const LIMITE_PETICIONES = 50;
const VENTANA_MS = 15 * 60 * 1000;

setInterval(() => {
  const ahora = Date.now();
  for (const [ip, data] of rateLimitMap.entries()) {
    if (ahora - data.start > VENTANA_MS) {
      rateLimitMap.delete(ip);
    }
  }
}, VENTANA_MS).unref();

app.use('/api/', (req, res, next) => {
  const forwardedFor = req.headers['x-forwarded-for'];
  const ip = (Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor?.split(',')[0]?.trim())
    || req.socket.remoteAddress
    || 'unknown';

  const ahora = Date.now();
  const data = rateLimitMap.get(ip);

  if (!data || ahora - data.start > VENTANA_MS) {
    rateLimitMap.set(ip, { count: 1, start: ahora });
    return next();
  }

  data.count += 1;
  if (data.count > LIMITE_PETICIONES) {
    return res.status(429).json({ error: 'Límite de peticiones excedido.' });
  }

  next();
});

async function fetchConTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// RUTA DE CONTACTO CON VALIDACIÓN DE RECAPTCHA Y EMAILJS
app.post('/api/contacto', async (req, res) => {
  const { nombre, email, telefono, mensaje, recaptchaToken } = req.body;

  if (!recaptchaToken) {
    return res.status(400).json({ error: 'Token de seguridad requerido.' });
  }

  try {
    const RECAPTCHA_SECRET_KEY = process.env.RECAPTCHA_SECRET_KEY;
    if (!RECAPTCHA_SECRET_KEY) {
      console.error('Falta configurar RECAPTCHA_SECRET_KEY en las variables de entorno.');
      return res.status(500).json({ error: 'Error de configuración en el servidor.' });
    }

    const params = new URLSearchParams({
      secret: RECAPTCHA_SECRET_KEY,
      response: recaptchaToken,
    });

    const recaptchaRes = await fetchConTimeout(
      'https://www.google.com/recaptcha/api/siteverify',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      }
    );

    if (!recaptchaRes.ok) {
      throw new Error(`Error HTTP verificando reCAPTCHA: ${recaptchaRes.status}`);
    }

    const recaptchaResult = await recaptchaRes.json();
    if (!recaptchaResult.success || (typeof recaptchaResult.score === 'number' && recaptchaResult.score < 0.5)) {
      console.warn('Acción bloqueada por reCAPTCHA. Score:', recaptchaResult.score);
      return res.status(403).json({ error: 'Acción bloqueada por medidas de seguridad antispam.' });
    }

    const SERVICE_ID = process.env.EMAILJS_SERVICE_ID;
    const TEMPLATE_ID = process.env.EMAILJS_TEMPLATE_ID;
    const PUBLIC_KEY = process.env.EMAILJS_PUBLIC_KEY;
    const PRIVATE_KEY = process.env.EMAILJS_PRIVATE_KEY;

    if (!SERVICE_ID || !TEMPLATE_ID || !PUBLIC_KEY || !PRIVATE_KEY) {
      return res.status(500).json({ error: 'Faltan credenciales de EmailJS en el servidor.' });
    }

    const payload = {
      service_id: SERVICE_ID,
      template_id: TEMPLATE_ID,
      user_id: PUBLIC_KEY,
      accessToken: PRIVATE_KEY,
      template_params: {
        name: nombre,
        correo: email,
        telefono: telefono,
        Mensaje: mensaje,
      },
    };

    const response = await fetchConTimeout('https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Error desde EmailJS:', errorText);
      throw new Error('Error de EmailJS al procesar la solicitud');
    }

    return res.status(200).json({ success: true, message: 'Correo enviado con éxito.' });
  } catch (error) {
    console.error('Error procesando el contacto:', error);
    return res.status(500).json({ error: 'Hubo un error al enviar el correo.' });
  }
});

// --- CACHÉ Y OBTENCIÓN DE NOTICIAS (NEWSDATA.IO /api/1/latest) ---
let noticiasCache = null;
let ultimaActualizacion = 0;
let promesaActualizacion = null;
const TIEMPO_EXPIRACION = 12 * 60 * 60 * 1000;

const QUERY_TITULO_FISCAL =
  'SAT OR CFDI OR impuestos OR "reforma fiscal" OR contabilidad OR ((auditoría OR finanzas) AND fiscal)';

const IMAGENES_RESPALDO = [
  'https://images.unsplash.com/photo-1554224155-6726b3ff858f?auto=format&fit=crop&w=800&q=80',
  'https://images.unsplash.com/photo-1454165804606-c3d57bc86b40?auto=format&fit=crop&w=800&q=80',
  'https://images.unsplash.com/photo-1586486855514-8c633cc6fd38?auto=format&fit=crop&w=800&q=80',
];

async function obtenerNoticiasDeAPI() {
  const apiKey = process.env.NEWSDATA_API_KEY;
  if (!apiKey) {
    throw new Error('Falta NEWSDATA_API_KEY en las variables de entorno.');
  }

  const url = `https://newsdata.io/api/1/latest?apikey=${encodeURIComponent(apiKey)}&qInTitle=${encodeURIComponent(
    QUERY_TITULO_FISCAL
  )}&country=mx&language=es&remove_duplicate=1`;

  const response = await fetchConTimeout(url);

  if (!response.ok) {
    const errorBody = await response.text();
    console.error(`Error HTTP NewsData (${response.status}):`, errorBody);
    throw new Error(`NewsData respondió con estado ${response.status}`);
  }

  const data = await response.json();
  if (data.status === 'error') {
    console.error('Detalle error NewsData:', data.results || data);
    throw new Error('Error reportado por NewsData API');
  }

  return (data.results || [])
    .filter((item) => item && item.title && item.link)
    .map((item, index) => ({
      title: item.title,
      description:
        item.description && item.description.trim().length > 0
          ? item.description
          : 'Consulta la nota completa para conocer los detalles fiscales y contables.',
      url: item.link,
      publishedAt: item.pubDate,
      source: { name: item.source_name || item.source_id || 'Actualidad Fiscal' },
      image: item.image_url || IMAGENES_RESPALDO[index % IMAGENES_RESPALDO.length],
    }));
}

async function refrescarNoticias() {
  if (!promesaActualizacion) {
    promesaActualizacion = obtenerNoticiasDeAPI()
      .then((articles) => {
        if (articles.length > 0) {
          noticiasCache = articles;
          ultimaActualizacion = Date.now();
        }
        return articles;
      })
      .finally(() => {
        promesaActualizacion = null;
      });
  }
  return promesaActualizacion;
}

app.get('/api/noticias-sat', async (req, res) => {
  const ahora = Date.now();
  const cacheVigente = noticiasCache && ahora - ultimaActualizacion < TIEMPO_EXPIRACION;

  if (cacheVigente) {
    return res.json(noticiasCache);
  }

  try {
    const articles = await refrescarNoticias();
    if (articles.length > 0) {
      return res.json(articles);
    }
    return res.json(noticiasCache || []);
  } catch (error) {
    console.error('Error al obtener noticias fiscales:', error.message);
    return res.json(noticiasCache || []);
  }
});

app.get('/', (req, res) => {
  res.send('Backend de Huerta Díaz Activo y Seguro');
});

app.listen(PORT, () => {
  console.log(`Servidor backend corriendo en el puerto ${PORT}`);
});
