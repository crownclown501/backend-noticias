const express = require('express');
const cors = require('cors');
const app = express();
const PORT = process.env.PORT || 3000;
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '100kb' }));
const rateLimitMap = new Map();
const LIMITE_PETICIONES = 50;
const VENTANA_MS = 15 * 60 * 1000;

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
    const recaptchaRes = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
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
    const response = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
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

  // 1. Obligamos a que la búsqueda combine términos fiscales/contables con contexto mexicano
  // Nota: NewsData.io requiere paréntesis y operadores en mayúsculas (AND / OR)
  const terminos = '(SAT OR RESICO OR CFDI OR SHCP OR Banxico OR "reforma fiscal" OR contabilidad OR auditoría OR impuestos OR finanzas) AND (México OR Mexico OR SAT OR SHCP OR mexicano OR mexicana)';
  
  // Usamos 'q' en lugar de 'qInTitle' para que evalúe título y cuerpo, y quitamos category=business 
  // porque muchas notas del SAT/reformas se clasifican como 'politics' o 'top'
  const url = `https://newsdata.io/api/1/latest?apikey=${API_KEY}&q=${encodeURIComponent(terminos)}&country=mx&language=es&removeduplicate=1`;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} al consultar NewsData`);
  }

  const data = await response.json();
  if (data.status === 'error') {
    console.error('Detalle error NewsData:', data.results || data.message);
    throw new Error('Error en respuesta de NewsData');
  }

  const imagenesRespaldo = [
    'https://images.unsplash.com/photo-1554224155-6726b3ff858f?auto=format&fit=crop&w=800&q=80',
    'https://images.unsplash.com/photo-1454165804606-c3d57bc86b40?auto=format&fit=crop&w=800&q=80',
    'https://images.unsplash.com/photo-1586486855514-8c633cc6fd38?auto=format&fit=crop&w=800&q=80',
  ];

  // 2. Filtro estricto en el servidor
  const debeIncluirMexico = /\b(m[ée]xico|mexican[oa]s?|sat|shcp|hacienda|banxico|resico|cfdi|imss|infonavit|condusef|cnbv|prodecon|paquete econ[óo]mico|miscel[áa]nea fiscal|cdmx)\b/i;
  const excluirExtranjero = /\b(espa[ñn]a|madrid|barcelona|aeat|hacienda espa[ñn]ola|sunat|dian|irs|afip|sii|euro|euros|d[óo]lar blue|colombia|argentina|chile|per[úu]|venezuela|ecuador|bolivia|uruguay|paraguay|guatemala|costa rica|panam[áa]|estados unidos|ee\.?\s?uu\.?|wall street|fed|reserva federal)\b/i;

  return (data.results || [])
    .filter(item => {
      if (!item.title || !item.description || item.description.length <= 40) return false;

      // Validar que NewsData realmente marque México como país principal o único
      if (Array.isArray(item.country) && !item.country.includes('mexico')) {
        return false;
      }

      const textoCompleto = `${item.title} ${item.description}`;
      const esDeDominioMX = item.link && /\.mx(\/|$)/i.test(item.link);

      // Si menciona países/organismos extranjeros y NO es un dominio .mx, se descarta
      if (excluirExtranjero.test(textoCompleto) && !esDeDominioMX) {
        return false;
      }

      // Exigir que mencione al menos un término clave de México o provenga de un medio .mx
      return debeIncluirMexico.test(textoCompleto) || esDeDominioMX;
    })
    .map((item, index) => ({
      title: item.title,
      description: item.description,
      url: item.link,
      publishedAt: item.pubDate,
      source: { name: item.source_name || item.source_id || 'Actualidad Fiscal México' },
      image: item.image_url || imagenesRespaldo[index % imagenesRespaldo.length],
    }));
}

/*async function obtenerNoticiasDeAPI() {
  const API_KEY = process.env.NEWSDATA_API_KEY;
  if (!API_KEY) throw new Error('Falta API Key de NewsData');
  const terminos = 'SAT OR impuestos OR fiscal OR auditoría OR finanzas OR RESICO OR CFDI';
  const url = `https://newsdata.io/api/1/latest?apikey=${API_KEY}&qInTitle=${encodeURIComponent(terminos)}&country=mx&language=es&category=business&removeduplicate=1`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} al consultar NewsData`);
  }
  const data = await response.json();
  if (data.status === 'error') {
    console.error('Detalle error NewsData:', data.results || data.message);
    throw new Error('Error en respuesta de NewsData');
  }
  const imagenesRespaldo = [
    'https://images.unsplash.com/photo-1554224155-6726b3ff858f?auto=format&fit=crop&w=800&q=80',
    'https://images.unsplash.com/photo-1454165804606-c3d57bc86b40?auto=format&fit=crop&w=800&q=80',
    'https://images.unsplash.com/photo-1586486855514-8c633cc6fd38?auto=format&fit=crop&w=800&q=80',
  ];
  const excluirExtranjero = /\b(españa|madrid|aeat|sunat|dian|irs|euro|euros|colombia|argentina|chile|perú|venezuela)\b/i;
  return (data.results || [])
    .filter(item => {
      if (!item.title || !item.description || item.description.length <= 40) return false;
      const texto = `${item.title} ${item.description}`;
      return !excluirExtranjero.test(texto);
    })
    .map((item, index) => ({
      title: item.title,
      description: item.description,
      url: item.link,
      publishedAt: item.pubDate,
      source: { name: item.source_id || 'Actualidad Fiscal México' },
      image: item.image_url || imagenesRespaldo[index % imagenesRespaldo.length],
    }));
}*/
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
