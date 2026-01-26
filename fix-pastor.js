require('dotenv').config();
const mongoose = require('mongoose');

// Conectar a MongoDB usando la URI del .env
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb+srv://DegaderSocialJunior:DegaderSocial@cluster0.xxj85eg.mongodb.net/?appName=Cluster0';

mongoose.connect(MONGODB_URI)
    .then(async () => {
        console.log('✅ Conectado a MongoDB');

        // Definir el esquema de Iglesia con nombre de colección explícito
        const IglesiaSchema = new mongoose.Schema({}, { strict: false, collection: 'iglesias' });
        const Iglesia = mongoose.model('Iglesia', IglesiaSchema);

        const UserSchema = new mongoose.Schema({}, { strict: false, collection: 'users' });
        const User = mongoose.model('User', UserSchema);

        // IDs
        const iglesiaId = '6970d07c345c0a33f95a2c91';
        const pastorCorrectoId = '696591d4ee9685d2ddccc9f3';
        const pastorIncorrectoId = '6965934cfa864c65f9acc53a';

        // Buscar la iglesia
        const iglesia = await Iglesia.findById(iglesiaId);
        if (!iglesia) {
            console.log('❌ Iglesia no encontrada');
            process.exit(1);
        }

        console.log('🔴 Pastor actual:', iglesia.pastorPrincipal);
        console.log('🔴 Miembros actuales:', iglesia.miembros);

        // SOLO actualizar el pastor principal (no agregar a miembros)
        iglesia.pastorPrincipal = new mongoose.Types.ObjectId(pastorCorrectoId);

        // Asegurarse de que el pastor correcto esté en miembros
        if (!iglesia.miembros.some(m => m.toString() === pastorCorrectoId)) {
            iglesia.miembros.push(new mongoose.Types.ObjectId(pastorCorrectoId));
        }

        // Remover el pastor incorrecto de miembros si está ahí
        iglesia.miembros = iglesia.miembros.filter(m => m.toString() !== pastorIncorrectoId);

        await iglesia.save();
        console.log('✅ Pastor actualizado a:', iglesia.pastorPrincipal);
        console.log('✅ Miembros actualizados:', iglesia.miembros);

        // Actualizar el usuario correcto
        await User.findByIdAndUpdate(pastorCorrectoId, {
            esMiembroIglesia: true,
            eclesiastico: {
                activo: true,
                iglesia: new mongoose.Types.ObjectId(iglesiaId),
                rolPrincipal: 'pastor_principal'
            }
        });
        console.log('✅ Usuario correcto actualizado como pastor');

        // Actualizar el usuario incorrecto (remover como pastor)
        await User.findByIdAndUpdate(pastorIncorrectoId, {
            $unset: { eclesiastico: 1 },
            esMiembroIglesia: false
        });
        console.log('✅ Usuario incorrecto removido como pastor');

        console.log('🎉 ¡Listo! Ahora solo hay 1 pastor.');
        process.exit(0);
    })
    .catch(err => {
        console.error('❌ Error:', err);
        process.exit(1);
    });
