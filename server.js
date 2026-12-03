const express = require('express');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json());

// --- RATE LIMITING ---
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
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const ahora = Date.now();
  const actual = rateLimitMap.get(ip);

  if (!actual || (ahora - actual.start) > VENTANA_MS) {
    rateLimitMap.set(ip, { count: 1, start: ahora });
    return next();
  }

  actual.count++;
  if (actual.count > LIMITE_PETICIONES) {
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

// --- RUTA DE CONTACTO CON VALIDACIÓN DE reCAPTCHA Y EMAILJS ---
app.post('/api/contacto', async (req, res) => {
  const { nombre, email, telefono, mensaje, recaptchaToken } = req.body || {};

  if (!nombre || !email || !mensaje) {
    return res.status(400).json({ error: 'Nombre, correo y mensaje son obligatorios.' });
  }

  if (!recaptchaToken) {
    return res.status(400).json({ error: 'Token de seguridad requerido.' });
  }

  try {
    const RECAPTCHA_SECRET_KEY = process.env.RECAPTCHA_SECRET_KEY;
    if (!RECAPTCHA_SECRET_KEY) {
      console.error('Falta configurar RECAPTCHA_SECRET_KEY en las variables de entorno de Render.');
      return res.status(500).json({ error: 'Error de configuración en el servidor.' });
    }

    const params = new URLSearchParams({
      secret: RECAPTCHA_SECRET_KEY,
      response: recaptchaToken,
    });

    const recaptchaRes = await fetchConTimeout('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!recaptchaRes.ok) {
      throw new Error(`HTTP ${recaptchaRes.status} verificando reCAPTCHA`);
    }

    const recaptchaResult = await recaptchaRes.json();
    if (
      !recaptchaResult.success ||
      typeof recaptchaResult.score !== 'number' ||
      recaptchaResult.score < 0.5
    ) {
      console.warn('Acción bloqueada por reCAPTCHA. Score:', recaptchaResult.score);
      return res.status(403).json({ error: 'Acción bloqueada por medidas de seguridad antispam.' });
    }

    const {
      EMAILJS_SERVICE_ID,
      EMAILJS_TEMPLATE_ID,
      EMAILJS_PUBLIC_KEY,
      EMAILJS_PRIVATE_KEY,
    } = process.env;

    if (!EMAILJS_SERVICE_ID || !EMAILJS_TEMPLATE_ID || !EMAILJS_PUBLIC_KEY || !EMAILJS_PRIVATE_KEY) {
      return res.status(500).json({ error: 'Faltan credenciales de EmailJS en el servidor.' });
    }

    const payload = {
      service_id: EMAILJS_SERVICE_ID,
      template_id: EMAILJS_TEMPLATE_ID,
      user_id: EMAILJS_PUBLIC_KEY,
      accessToken: EMAILJS_PRIVATE_KEY,
      template_params: {
        name: String(nombre).trim(),
        correo: String(email).trim(),
        telefono: telefono ? String(telefono).trim() : '',
        Mensaje: String(mensaje).trim(),
      },
    };

    const response = await fetchConTimeout('https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Error desde EmailJS:', response.status, errorText);
      return res.status(502).json({ error: 'No se pudo enviar el correo en este momento.' });
    }

    return res.status(200).json({ success: true, message: 'Correo enviado con éxito.' });
  } catch (error) {
    console.error('Error procesando el contacto:', error);
    return res.status(500).json({ error: 'Hubo un error al enviar el correo.' });
  }
});

// --- CACHÉ Y OBTENCIÓN DE NOTICIAS MÉXICO (NEWSDATA.IO) ---
let noticiasCache = null;
let ultimaActualizacion = 0;
let promesaActualizacion = null;
const TIEMPO_EXPIRACION = 12 * 60 * 60 * 1000;

async function obtenerNoticiasDeAPI() {
  const API_KEY = process.env.NEWSDATA_API_KEY;
  if (!API_KEY) throw new Error('Falta API Key de NewsData');

  // 88 caracteres (límite de NewsData: 100). Sin category=business para no perder notas del SAT/IMSS en otras categorías
  const terminos = 'SAT OR CFDI OR RESICO OR SHCP OR IMSS OR impuestos OR fiscal OR contabilidad OR auditoría';
  const url = `https://newsdata.io/api/1/latest?apikey=${encodeURIComponent(API_KEY)}&qInTitle=${encodeURIComponent(terminos)}&country=mx&language=es&removeduplicate=1`;

  const response = await fetchConTimeout(url);
  if (!response.ok) {
    const errorBody = await response.text();
    console.error(`HTTP ${response.status} NewsData:`, errorBody);
    throw new Error(`HTTP ${response.status} al consultar NewsData`);
  }

  const data = await response.json();
  console.log('NewsData respuesta:', {
    status: data.status,
    totalResults: data.totalResults,
    recibidos: Array.isArray(data.results) ? data.results.length : 0,
  });

  if (data.status === 'error') {
    console.error('Detalle error NewsData:', JSON.stringify(data.results || data.message || data));
    throw new Error('Error en respuesta de NewsData');
  }

  const imagenesRespaldo = [
    'https://images.unsplash.com/photo-1554224155-6726b3ff858f?auto=format&fit=crop&w=800&q=80',
    'https://images.unsplash.com/photo-1454165804606-c3d57bc86b40?auto=format&fit=crop&w=800&q=80',
    'https://images.unsplash.com/photo-1586486855514-8c633cc6fd38?auto=format&fit=crop&w=800&q=80',
  ];

  const excluirExtranjero = /\b(españa|espana|madrid|barcelona|asturiano|mercadona|aeat|hacienda española|sunat|dian|irs|sii|afip|seniat|euro|euros|colombia|argentina|chile|perú|peru|venezuela|ecuador|bolivia|uruguay|paraguay|guatemala|brasil|brasileño|brasileña|são paulo|sao paulo|san pablo|estados unidos|ee\.?\s?uu\.?|usa|trump|biden|casa blanca|warren buffett|bill gates)\b/i;
  const esTemaMxDirecto = /\b(sat|cfdi|resico|shcp|prodecon|imss|infonavit|banxico|miscelánea fiscal|buzón tributario|declaración anual|salario mínimo|aguinaldo|ptu|reparto de utilidades|constancia de situación fiscal)\b/i;
  const mencionaMexico = /\b(méxico|mexico|mexicano|mexicana|mexicanos|cdmx|ciudad de méxico|pesos|mdp|paquete económico|senado|diputados|sheinbaum|hacienda|contribuyentes|pymes|empresas)\b/i;

  const resultadosCrudos = (data.results || []).filter(item => item && item.title && item.link);

  const filtradas = resultadosCrudos.filter(item => {
    const texto = `${item.title} ${item.description || ''}`;
    if (excluirExtranjero.test(texto)) return false;
    if (esTemaMxDirecto.test(texto)) return true;
    return mencionaMexico.test(texto);
  });

  let seleccionadas = [...filtradas];
  if (seleccionadas.length < 8) {
    const urlsYaIncluidas = new Set(seleccionadas.map(item => item.link));
    for (const item of resultadosCrudos) {
      if (seleccionadas.length >= 10) break;
      if (urlsYaIncluidas.has(item.link)) continue;
      const texto = `${item.title} ${item.description || ''}`;
      if (!excluirExtranjero.test(texto)) {
        seleccionadas.push(item);
        urlsYaIncluidas.add(item.link);
      }
    }
  }

  return seleccionadas.slice(0, 10).map((item, index) => ({
    title: item.title,
    description:
      item.description && item.description.trim().length > 0
        ? item.description
        : 'Consulta la nota completa para conocer los detalles fiscales, contables y empresariales en México.',
    url: item.link,
    publishedAt: item.pubDate,
    source: { name: item.source_name || item.source_id || 'Actualidad Fiscal México' },
    image: item.image_url || imagenesRespaldo[index % imagenesRespaldo.length],
  }));
}
app.get('/api/noticias-sat', async (req, res) => {
  const ahora = Date.now();
  if (noticiasCache && (ahora - ultimaActualizacion) < TIEMPO_EXPIRACION) {
    return res.json(noticiasCache);
  }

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

  try {
    const articles = await promesaActualizacion;
    return res.json(articles.length > 0 ? articles : (noticiasCache || []));
  } catch (error) {
    console.error('Error obteniendo noticias:', error.message);
    return res.json(noticiasCache || []);
  }
});

app.get('/', (req, res) => {
  res.send('Backend de Huerta Díaz Activo y Seguro');
});

app.listen(PORT, () => {
  console.log(`Servidor backend corriendo en el puerto ${PORT}`);
});
