const express = require('express');
const cors = require('cors');
const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
const rateLimitMap = new Map();
app.use('/api/', (req, res, next) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  const ahora = Date.now();
  const limite = 50; 
  const ventana = 15 * 60 * 1000; 

  if (!rateLimitMap.has(ip)) {
    rateLimitMap.set(ip, { count: 1, start: ahora });
    return next();
  }

  const data = rateLimitMap.get(ip);
  if (ahora - data.start > ventana) {
    rateLimitMap.set(ip, { count: 1, start: ahora });
    return next();
  }
  data.count++;
  if (data.count > limite) {
    return res.status(429).json({ error: 'Límite de peticiones excedido.' }); 
  }
  next();
});

//RUTA DE CONTACTO CON VALIDACION DE RECAPTCHA Y EMAILJS
app.post('/api/contacto', async (req, res) => {
  const { nombre, email, telefono, mensaje, recaptchaToken } = req.body;

  //VALIDACION reCAPTCHA
  if (!recaptchaToken) {
    return res.status(400).json({ error: 'Token de seguridad requerido.' });
  }
  try {
    const RECAPTCHA_SECRET_KEY = process.env.RECAPTCHA_SECRET_KEY;
    if (!RECAPTCHA_SECRET_KEY) {
      console.error('Falta configurar RECAPTCHA_SECRET_KEY en las variables de entorno de Render.');
      return res.status(500).json({ error: 'Error de configuración en el servidor.' });
    }
    const verifyUrl = `https://www.google.com/recaptcha/api/siteverify?secret=${RECAPTCHA_SECRET_KEY}&response=${recaptchaToken}`;
    const recaptchaRes = await fetch(verifyUrl, { method: 'POST' });
    const recaptchaResult = await recaptchaRes.json();
    //Evaluacion petición legítima ¿¿?? (Score mayor a 0.5)
    if (!recaptchaResult.success || recaptchaResult.score < 0.5) {
      console.warn('Acción bloqueada por reCAPTCHA. Score:', recaptchaResult.score);
      return res.status(403).json({ error: 'Acción bloqueada por medidas de seguridad antispam.' });
    }
    //Credenciales EmailJS
    const SERVICE_ID = process.env.EMAILJS_SERVICE_ID;
    const TEMPLATE_ID = process.env.EMAILJS_TEMPLATE_ID;
    const PUBLIC_KEY = process.env.EMAILJS_PUBLIC_KEY;
    const PRIVATE_KEY = process.env.EMAILJS_PRIVATE_KEY; 

    if (!SERVICE_ID || !TEMPLATE_ID || !PUBLIC_KEY || !PRIVATE_KEY) {
      return res.status(500).json({ error: 'Faltan credenciales de EmailJS en el servidor.' });
    }
    const data = {
      service_id: SERVICE_ID,
      template_id: TEMPLATE_ID,
      user_id: PUBLIC_KEY,
      accessToken: PRIVATE_KEY, 
      template_params: {
        name: nombre,
        correo: email,
        telefono: telefono,
        Mensaje: mensaje
      }
    };
    const response = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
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

// --- CACHÉ Y OBTENCIÓN DE NOTICIAS (NEWSDATA.IO) ---
let noticiasCache = null;
let ultimaActualizacion = 0;
let promesaActualizacion = null;
const TIEMPO_EXPIRACION = 12 * 60 * 60 * 1000; 

async function obtenerNoticiasDeAPI() {
  const API_KEY = process.env.NEWSDATA_API_KEY;
  if (!API_KEY) throw new Error('Falta API Key de NewsData');

  // 92 caracteres (respeta el límite de 100 de NewsData) cubriendo SAT, CFDI, impuestos, reforma fiscal, auditoría y contabilidad
  const query = 'SAT OR CFDI OR impuestos OR "reforma fiscal" OR auditoría OR contabilidad OR RESICO OR SHCP';
  const url = `https://newsdata.io/api/1/latest?apikey=${API_KEY}&qInTitle=${encodeURIComponent(query)}&country=mx&language=es&removeduplicate=1`;
  const response = await fetch(url);
  const data = await response.json();

  if (data.status === 'error') {
    console.error('Detalle error NewsData:', data.results);
    throw new Error('Error en NewsData');
  }

  // Imágenes de respaldo corporativas por si una nota fiscal viene sin foto
  const imagenesRespaldo = [
    'https://images.unsplash.com/photo-1554224155-6726b3ff858f?auto=format&fit=crop&w=800&q=80',
    'https://images.unsplash.com/photo-1454165804606-c3d57bc86b40?auto=format&fit=crop&w=800&q=80',
    'https://images.unsplash.com/photo-1586486855514-8c633cc6fd38?auto=format&fit=crop&w=800&q=80'
  ];

  // Excluye otros países, salud/vacunas, nota roja/delitos, fiscalía penal y marchas/protestas
  const excluirRuido = /\b(españa|espana|madrid|barcelona|asturiano|mercadona|aeat|hacienda española|sunat|dian|irs|sii|afip|seniat|euro|euros|colombia|argentina|chile|perú|peru|venezuela|ecuador|bolivia|uruguay|paraguay|guatemala|brasil|brasileño|brasileña|são paulo|sao paulo|san pablo|estados unidos|ee\.?\s?uu\.?|usa|trump|biden|casa blanca|vacuna|vacunación|vacunacion|influenza|covid|neumococo|issea|hospital|médico|medico|salud|cártel|cartel|sangre|criminalidad|fiscal general|fiscalía|fiscalia|marcha|protesta|protestas|calles cerradas|bloqueo|bloqueos|asesinato|homicidio|delito|narco|sexual|denunciados)\b/i;

  // Temas de auditoría, reformas fiscales, contabilidad, consultoría y nóminas en México
  const relevanciaContableFiscal = /\b(sat|cfdi|resico|shcp|hacienda|impuestos|isr|iva|ieps|reforma fiscal|miscelánea fiscal|miscelanea fiscal|código fiscal|codigo fiscal|deducciones|estímulos fiscales|estimulos fiscales|auditoría|auditoria|auditoría fiscal|auditoria fiscal|estados financieros|control interno|auditoría gubernamental|auditoria gubernamental|fiscalización|fiscalizacion|revisión fiscal|revision fiscal|imss|infonavit|afore|pensión|pensiones|jubilados|aguinaldo|ptu|nómina|nomina|salario mínimo|contabilidad|contador|contadores|conciliación|declaración anual|buzón tributario|paquete económico|presupuesto|deuda pública|contribuyentes|empresas|pymes|consultoría)\b/i;

  return (data.results || [])
    .filter(item => {
      if (!item || !item.title || !item.description || item.description.length <= 40) return false;
      const texto = `${item.title} ${item.description}`;
      if (excluirRuido.test(texto)) return false;
      return relevanciaContableFiscal.test(texto);
    })
    .slice(0, 10)
    .map((item, index) => ({
      title: item.title,
      description: item.description,
      url: item.link,
      publishedAt: item.pubDate,
      source: { name: item.source_id || 'Actualidad Fiscal' },
      image: item.image_url || imagenesRespaldo[index % imagenesRespaldo.length]
    }));
}

app.get('/api/noticias-sat', async (req, res) => {
  const ahora = Date.now();
  if (noticiasCache && (ahora - ultimaActualizacion < TIEMPO_EXPIRACION)) {
    return res.json(noticiasCache);
  }
  if (promesaActualizacion) {
    try {
        const articles = await promesaActualizacion;
        return res.json(articles);
    } catch (error) {
        if (noticiasCache) return res.json(noticiasCache);
        return res.json([]); 
    }
  }
  try {
    promesaActualizacion = obtenerNoticiasDeAPI();
    const articles = await promesaActualizacion; 
    if (articles.length > 0) {
      noticiasCache = articles;
      ultimaActualizacion = Date.now();
    }
    promesaActualizacion = null;
    return res.json(articles); 
  } catch (error) {
    promesaActualizacion = null; 
    if (noticiasCache) return res.json(noticiasCache);
    return res.json([]); 
  }
});

app.get('/', (req, res) => {
  res.send('Backend de Huerta Díaz Activo y Seguro'); 
});

app.listen(PORT, () => {
  console.log(`Servidor backend corriendo en el puerto ${PORT}`);   
});
