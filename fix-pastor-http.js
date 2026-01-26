// Script para arreglar el pastor de la iglesia usando el endpoint HTTP
const https = require('https');

// Primero necesitamos obtener un token válido
// Este script debe ejecutarse cuando el servidor esté corriendo

const IGLESIA_ID = '6970d07c345c0a33f95a2c91';

// Nota: Necesitas reemplazar este token con uno válido de tu sesión
// Puedes obtenerlo desde localStorage en el navegador
const TOKEN = 'TU_TOKEN_AQUI';

const options = {
    hostname: 'localhost',
    port: 3001,
    path: `/api/iglesias/${IGLESIA_ID}/fix-pastor`,
    method: 'PUT',
    headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${TOKEN}`
    }
};

const req = https.request(options, (res) => {
    let data = '';

    res.on('data', (chunk) => {
        data += chunk;
    });

    res.on('end', () => {
        console.log('Respuesta:', data);
    });
});

req.on('error', (error) => {
    console.error('Error:', error);
});

req.end();
