require('dotenv').config();
const mongoose = require('mongoose');

const MONGODB_URI = process.env.MONGODB_URI;

console.log('Conectando a:', MONGODB_URI ? 'MongoDB Atlas' : 'No hay URI');

mongoose.connect(MONGODB_URI)
    .then(async () => {
        console.log('✅ Conectado');

        // Listar todas las colecciones
        const collections = await mongoose.connection.db.listCollections().toArray();
        console.log('📋 Colecciones disponibles:');
        collections.forEach(c => console.log('  -', c.name));

        // Buscar en la colección iglesias
        const iglesias = await mongoose.connection.db.collection('iglesias').find({}).toArray();
        console.log(`\n📍 Total iglesias: ${iglesias.length}`);

        if (iglesias.length > 0) {
            console.log('\n🔍 Primera iglesia:');
            console.log('  ID:', iglesias[0]._id);
            console.log('  Nombre:', iglesias[0].nombre);
            console.log('  Pastor:', iglesias[0].pastorPrincipal);
            console.log('  Miembros:', iglesias[0].miembros?.length || 0);
        }

        process.exit(0);
    })
    .catch(err => {
        console.error('❌ Error:', err.message);
        process.exit(1);
    });
