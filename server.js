const express = require('express');
const cors = require('cors');
const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '100kb' }));

// --- RATE LIMITING ---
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

// --- CACHÉ Y OBTENCIÓN DE NOTICIAS CONTABLES, FISCALES Y FINANCIERAS DE MÉXICO ---
let noticiasCache = null;
let ultimaActualizacion = 0;
let promesaActualizacion = null;
const TIEMPO_EXPIRACION = 12 * 60 * 60 * 1000;

function normalizarTexto(texto = '') {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function obtenerTokensClave(titulo = '') {
  const stopwords = new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas',
    'de', 'del', 'al', 'en', 'y', 'o', 'u', 'a', 'para', 'por',
    'con', 'sin', 'sobre', 'entre', 'tras', 'ante', 'bajo', 'hacia',
    'que', 'se', 'su', 'sus', 'es', 'son', 'fue', 'fueron', 'ha', 'han'
  ]);

  return new Set(
    normalizarTexto(titulo)
      .split(' ')
      .filter((palabra) => palabra.length > 2 && !stopwords.has(palabra))
  );
}

function calcularSimilitudTitulos(tituloA, tituloB) {
  const tokensA = obtenerTokensClave(tituloA);
  const tokensB = obtenerTokensClave(tituloB);

  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let interseccion = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) interseccion++;
  }

  const union = new Set([...tokensA, ...tokensB]).size;
  return union === 0 ? 0 : interseccion / union;
}

function esNoticiaContableFiscalMexico(item) {
  // 1. Verificar campo country si NewsData lo incluye
  if (Array.isArray(item.country) && item.country.length > 0) {
    const paises = item.country.map((c) => String(c).toLowerCase());
    const esMx = paises.some((c) => c === 'mexico' || c === 'mx');
    if (!esMx) return false;
  } else if (typeof item.country === 'string' && item.country.trim() !== '') {
    const pais = item.country.toLowerCase();
    if (pais !== 'mexico' && pais !== 'mx') return false;
  }

  const textoNormalizado = normalizarTexto(`${item.title || ''} ${item.description || ''}`);

  // 2. Excluir países, ciudades extranjeras, divisas y entes fiscales de otros países
  const excluirExtranjero =
    /\b(brasil|brazil|san pablo|sao paulo|rio de janeiro|espana|madrid|barcelona|aeat|sunat|dian|afip|arca|sri|irs|euro|euros|real brasileno|colombia|bogota|medellin|argentina|buenos aires|chile|santiago|peru|lima|venezuela|caracas|ecuador|quito|uruguay|montevideo|bolivia|paraguay|union europea|bce|reserva federal|fed|wall street|yuma|arizona|texas|california|estados unidos|ee uu|trump|biden|warren buffett)\b/;

  if (excluirExtranjero.test(textoNormalizado)) return false;

  // 3. Excluir notas judiciales/penales donde "fiscal" o "auditoría" no son tributarias/contables
  const excluirJudicial =
    /\b(fiscal general|fiscalia|fiscal del ano|tribunal municipal|juez|jueza|homicidio|vinculan a proceso|detenido|carcel|prision)\b/;

  if (excluirJudicial.test(textoNormalizado)) return false;

  // 4. Exigir relevancia en los temas solicitados: contabilidad, reformas fiscales, finanzas, auditorías, leyes y SAT
  const temaRelevante =
    /\b(sat|contabilidad|contable|contador|contadores|reforma fiscal|reformas fiscales|fiscal|fiscales|impuesto|impuestos|auditoria|auditorias|auditor|finanzas|financiera|financiero|ley de ingresos|ley del isr|ley del iva|codigo fiscal|cff|miscelanea fiscal|resolucion miscelanea|nif|normas de informacion financiera|resico|cfdi|factura electronica|facturacion|declaracion anual|declaracion mensual|buzon tributario|constancia de situacion fiscal|efirma|e firma|carta porte|complemento de pago|deducciones|deducible|retencion|retenciones|isr|iva|ieps|isan|presupuesto de egresos|paquete economico|hacienda|shcp|prodecon|imcp|asf|auditoria superior)\b/;

  if (!temaRelevante.test(textoNormalizado)) return false;

  // 5. Exigir contexto mexicano explícito (instituciones, leyes o territorio de México)
  const contextoMexico =
    /\b(mexico|mexicano|mexicana|mexicanos|mexicanas|sat|shcp|hacienda|resico|cfdi|imss|infonavit|banxico|banco de mexico|condusef|prodecon|imcp|asf|cnbv|cnsf|miscelanea fiscal|ley de ingresos|presupuesto de egresos|paquete economico|codigo fiscal de la federacion|cff|nif|carta porte|buzon tributario|constancia de situacion fiscal|efirma|e firma|uma|salario minimo|peso mexicano|pesos|cdmx|ciudad de mexico|puebla|jalisco|nuevo leon|monterrey|guadalajara|tlaxcala|queretaro|guanajuato|veracruz|yucatan|estado de mexico|edomex|aguascalientes|baja california|campeche|chiapas|chihuahua|coahuila|colima|durango|guerrero|hidalgo|michoacan|morelos|nayarit|oaxaca|quintana roo|san luis potosi|sinaloa|sonora|tabasco|tamaulipas|zacatecas)\b/;

  return contextoMexico.test(textoNormalizado);
}

async function obtenerNoticiasDeAPI() {
  const API_KEY = process.env.NEWSDATA_API_KEY;
  if (!API_KEY) throw new Error('Falta API Key de NewsData');

  // Búsqueda alineada a contabilidad, reformas fiscales, finanzas, auditorías, leyes y SAT en México
  const terminos = 'SAT OR contabilidad OR "reforma fiscal" OR impuestos OR auditoría OR finanzas OR ley';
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

  const noticiasFiltradas = [];
  const urlsVistas = new Set();
  let indiceImagen = 0;

  for (const item of data.results || []) {
    if (!item.title || !item.description || item.description.length <= 40) continue;
    if (!esNoticiaContableFiscalMexico(item)) continue;

    const urlLimpia = (item.link || '').trim();
    if (urlLimpia && urlsVistas.has(urlLimpia)) continue;

    // Evita que se repita la misma noticia publicada por diferentes medios
    const esDuplicadaPorContenido = noticiasFiltradas.some((existente) => {
      const similitudTitulo = calcularSimilitudTitulos(existente.title, item.title);
      const mismaDescripcion =
        normalizarTexto(existente.description).slice(0, 120) ===
        normalizarTexto(item.description).slice(0, 120);

      return similitudTitulo >= 0.65 || mismaDescripcion;
    });

    if (esDuplicadaPorContenido) continue;

    if (urlLimpia) urlsVistas.add(urlLimpia);

    noticiasFiltradas.push({
      title: item.title,
      description: item.description,
      url: item.link,
      publishedAt: item.pubDate,
      source: { name: item.source_id || 'Actualidad Fiscal México' },
      image: item.image_url || imagenesRespaldo[indiceImagen % imagenesRespaldo.length],
    });

    indiceImagen++;
  }

  return noticiasFiltradas;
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
