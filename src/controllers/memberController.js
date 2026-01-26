const UserV2 = require('../models/User.model');
const Iglesia = require('../models/Iglesia');
const Notification = require('../models/Notification');
const { formatErrorResponse, formatSuccessResponse, isValidObjectId } = require('../utils/validators');

// ==========================================
// HELPERS DE PERMISOS
// ==========================================

/**
 * Verificar si el usuario es pastor principal o admin de la iglesia
 */
const verificarPermisoAdmin = async (userId, iglesiaId) => {
    const iglesia = await Iglesia.findById(iglesiaId);
    if (!iglesia) return false;

    const usuario = await UserV2.findById(userId);
    if (!usuario) return false;

    const esPastor = iglesia.pastorPrincipal.toString() === userId.toString();
    const esAdmin = usuario.eclesiastico?.adminIglesia === true &&
        usuario.eclesiastico?.iglesia?.toString() === iglesiaId.toString();

    return esPastor || esAdmin;
};

/**
 * Verificar si el usuario es líder de un ministerio específico
 */
const esLiderMinisterio = async (userId, ministerioNombre, iglesiaId) => {
    const usuario = await UserV2.findById(userId);
    if (!usuario) return false;

    if (usuario.eclesiastico?.iglesia?.toString() !== iglesiaId.toString()) {
        return false;
    }

    const ministerio = usuario.eclesiastico.ministerios?.find(
        m => m.nombre === ministerioNombre && m.activo && m.cargo === 'lider'
    );

    return !!ministerio;
};

// ==========================================
// ENDPOINTS DE PERFIL DE MIEMBRO
// ==========================================

/**
 * Obtener perfil completo de un miembro
 * GET /api/iglesias/:iglesiaId/miembros/:userId
 */
const getMemberProfile = async (req, res) => {
    try {
        const { iglesiaId, userId } = req.params;

        if (!isValidObjectId(iglesiaId) || !isValidObjectId(userId)) {
            return res.status(400).json(formatErrorResponse('ID inválido'));
        }

        // Verificar que la iglesia existe
        const iglesia = await Iglesia.findById(iglesiaId);
        if (!iglesia) {
            return res.status(404).json(formatErrorResponse('Iglesia no encontrada'));
        }

        // Verificar que el usuario solicitante es miembro de la iglesia
        const esMiembro = iglesia.miembros.includes(req.userId) ||
            iglesia.pastorPrincipal.toString() === req.userId.toString();

        if (!esMiembro) {
            return res.status(403).json(formatErrorResponse('No tienes acceso a esta información'));
        }

        // Obtener información del miembro
        const miembro = await UserV2.findById(userId)
            .select('nombres apellidos social.fotoPerfil personal eclesiastico createdAt');

        if (!miembro) {
            return res.status(404).json(formatErrorResponse('Miembro no encontrado'));
        }

        // Verificar que el miembro pertenece a esta iglesia
        const perteneceIglesia = iglesia.miembros.includes(userId) ||
            iglesia.pastorPrincipal.toString() === userId.toString();

        if (!perteneceIglesia) {
            return res.status(403).json(formatErrorResponse('El usuario no pertenece a esta iglesia'));
        }

        // Determinar si el solicitante tiene permisos de administración
        const tienePermisoAdmin = await verificarPermisoAdmin(req.userId, iglesiaId);

        const response = {
            _id: miembro._id,
            nombres: miembro.nombres,
            apellidos: miembro.apellidos,
            fotoPerfil: miembro.social?.fotoPerfil,
            createdAt: miembro.createdAt,
            eclesiastico: miembro.eclesiastico,
            // Información privada solo para pastor/admin
            ...(tienePermisoAdmin && {
                personal: miembro.personal
            }),
            // Flag para indicar si el solicitante puede administrar
            puedeAdministrar: tienePermisoAdmin
        };

        res.json(formatSuccessResponse('Perfil de miembro obtenido', response));
    } catch (error) {
        console.error('Error al obtener perfil de miembro:', error);
        res.status(500).json(formatErrorResponse('Error al obtener perfil', [error.message]));
    }
};

// ==========================================
// CRUD DE MINISTERIOS
// ==========================================

/**
 * Agregar ministerio a un miembro
 * POST /api/iglesias/:iglesiaId/miembros/:userId/ministerios
 */
const agregarMinisterio = async (req, res) => {
    try {
        const { iglesiaId, userId } = req.params;
        const { nombre, cargo } = req.body;

        console.log('🔵 agregarMinisterio - Params:', { iglesiaId, userId, nombre, cargo });

        if (!isValidObjectId(iglesiaId) || !isValidObjectId(userId)) {
            return res.status(400).json(formatErrorResponse('ID inválido'));
        }

        // Verificar permisos de administración
        const tienePermiso = await verificarPermisoAdmin(req.userId, iglesiaId);
        if (!tienePermiso) {
            return res.status(403).json(formatErrorResponse('Solo el pastor principal o admin pueden gestionar ministerios'));
        }

        // Validar ministerio
        const MINISTERIOS_VALIDOS = [
            "musical", "caballeros", "damas", "escuela_dominical", "evangelismo",
            "limpieza", "cocina", "medios", "juventud", "intercesion",
            "consejeria", "visitacion", "seguridad", "protocolo"
        ];

        if (!MINISTERIOS_VALIDOS.includes(nombre)) {
            return res.status(400).json(formatErrorResponse('Ministerio inválido'));
        }

        // Validar cargo
        const CARGOS_VALIDOS = ['lider', 'sublider', 'miembro'];
        if (!CARGOS_VALIDOS.includes(cargo)) {
            return res.status(400).json(formatErrorResponse('Cargo inválido'));
        }

        // Obtener el usuario
        const usuario = await UserV2.findById(userId);
        if (!usuario) {
            return res.status(404).json(formatErrorResponse('Usuario no encontrado'));
        }

        // Verificar que el usuario pertenece a la iglesia
        const iglesia = await Iglesia.findById(iglesiaId);
        const perteneceIglesia = iglesia.miembros.includes(userId) ||
            iglesia.pastorPrincipal.toString() === userId.toString();

        if (!perteneceIglesia) {
            return res.status(403).json(formatErrorResponse('El usuario no pertenece a esta iglesia'));
        }

        // Inicializar eclesiastico si no existe
        if (!usuario.eclesiastico) {
            usuario.eclesiastico = {
                activo: true,
                iglesia: iglesiaId,
                rolPrincipal: 'miembro',
                ministerios: []
            };
        }

        // Verificar si ya tiene ese ministerio
        const yaExiste = usuario.eclesiastico.ministerios?.some(m => m.nombre === nombre && m.activo);
        if (yaExiste) {
            return res.status(400).json(formatErrorResponse('El usuario ya pertenece a este ministerio'));
        }

        // Agregar ministerio
        usuario.eclesiastico.ministerios.push({
            nombre,
            cargo,
            fechaInicio: new Date(),
            activo: true
        });

        await usuario.save();

        console.log('✅ Ministerio agregado:', nombre);

        res.json(formatSuccessResponse('Ministerio agregado exitosamente', {
            ministerios: usuario.eclesiastico.ministerios
        }));
    } catch (error) {
        console.error('❌ Error al agregar ministerio:', error);
        res.status(500).json(formatErrorResponse('Error al agregar ministerio', [error.message]));
    }
};

/**
 * Actualizar ministerio de un miembro
 * PUT /api/iglesias/:iglesiaId/miembros/:userId/ministerios/:ministerioId
 */
const actualizarMinisterio = async (req, res) => {
    try {
        const { iglesiaId, userId, ministerioId } = req.params;
        const { cargo, activo } = req.body;

        if (!isValidObjectId(iglesiaId) || !isValidObjectId(userId)) {
            return res.status(400).json(formatErrorResponse('ID inválido'));
        }

        // Verificar permisos
        const tienePermiso = await verificarPermisoAdmin(req.userId, iglesiaId);
        if (!tienePermiso) {
            return res.status(403).json(formatErrorResponse('No tienes permisos para esta acción'));
        }

        // Validar cargo si se proporciona
        if (cargo) {
            const CARGOS_VALIDOS = ['lider', 'sublider', 'miembro'];
            if (!CARGOS_VALIDOS.includes(cargo)) {
                return res.status(400).json(formatErrorResponse('Cargo inválido'));
            }
        }

        const usuario = await UserV2.findById(userId);
        if (!usuario) {
            return res.status(404).json(formatErrorResponse('Usuario no encontrado'));
        }

        // Buscar y actualizar el ministerio
        const ministerio = usuario.eclesiastico.ministerios.id(ministerioId);
        if (!ministerio) {
            return res.status(404).json(formatErrorResponse('Ministerio no encontrado'));
        }

        if (cargo !== undefined) ministerio.cargo = cargo;
        if (activo !== undefined) ministerio.activo = activo;

        await usuario.save();

        res.json(formatSuccessResponse('Ministerio actualizado exitosamente', {
            ministerios: usuario.eclesiastico.ministerios
        }));
    } catch (error) {
        console.error('Error al actualizar ministerio:', error);
        res.status(500).json(formatErrorResponse('Error al actualizar ministerio', [error.message]));
    }
};

/**
 * Eliminar ministerio de un miembro
 * DELETE /api/iglesias/:iglesiaId/miembros/:userId/ministerios/:ministerioId
 */
const eliminarMinisterio = async (req, res) => {
    try {
        const { iglesiaId, userId, ministerioId } = req.params;

        if (!isValidObjectId(iglesiaId) || !isValidObjectId(userId)) {
            return res.status(400).json(formatErrorResponse('ID inválido'));
        }

        // Verificar permisos
        const tienePermiso = await verificarPermisoAdmin(req.userId, iglesiaId);
        if (!tienePermiso) {
            return res.status(403).json(formatErrorResponse('No tienes permisos para esta acción'));
        }

        const usuario = await UserV2.findById(userId);
        if (!usuario) {
            return res.status(404).json(formatErrorResponse('Usuario no encontrado'));
        }

        // Eliminar el ministerio
        usuario.eclesiastico.ministerios.pull(ministerioId);
        await usuario.save();

        res.json(formatSuccessResponse('Ministerio eliminado exitosamente', {
            ministerios: usuario.eclesiastico.ministerios
        }));
    } catch (error) {
        console.error('Error al eliminar ministerio:', error);
        res.status(500).json(formatErrorResponse('Error al eliminar ministerio', [error.message]));
    }
};

/**
 * Actualizar rol principal de un miembro
 * PUT /api/iglesias/:iglesiaId/miembros/:userId/rol
 */
const actualizarRol = async (req, res) => {
    try {
        const { iglesiaId, userId } = req.params;
        const { rolPrincipal } = req.body;

        if (!isValidObjectId(iglesiaId) || !isValidObjectId(userId)) {
            return res.status(400).json(formatErrorResponse('ID inválido'));
        }

        // Verificar permisos
        const tienePermiso = await verificarPermisoAdmin(req.userId, iglesiaId);
        if (!tienePermiso) {
            return res.status(403).json(formatErrorResponse('No tienes permisos para esta acción'));
        }

        // Validar rol
        const ROLES_VALIDOS = [
            "pastor_principal", "pastor_asociado", "anciano", "diacono",
            "lider", "director", "maestro", "coordinador", "miembro", "servidor"
        ];

        if (!ROLES_VALIDOS.includes(rolPrincipal)) {
            return res.status(400).json(formatErrorResponse('Rol inválido'));
        }

        const usuario = await UserV2.findByIdAndUpdate(
            userId,
            { 'eclesiastico.rolPrincipal': rolPrincipal },
            { new: true }
        ).select('nombres apellidos eclesiastico');

        if (!usuario) {
            return res.status(404).json(formatErrorResponse('Usuario no encontrado'));
        }

        res.json(formatSuccessResponse('Rol actualizado exitosamente', {
            rolPrincipal: usuario.eclesiastico.rolPrincipal
        }));
    } catch (error) {
        console.error('Error al actualizar rol:', error);
        res.status(500).json(formatErrorResponse('Error al actualizar rol', [error.message]));
    }
};

// ==========================================
// NOTIFICACIONES SEGMENTADAS
// ==========================================

/**
 * Obtener miembros de un ministerio
 * GET /api/iglesias/:iglesiaId/ministerios/:ministerioNombre/miembros
 */
const getMiembrosMinisterio = async (req, res) => {
    try {
        const { iglesiaId, ministerioNombre } = req.params;

        if (!isValidObjectId(iglesiaId)) {
            return res.status(400).json(formatErrorResponse('ID inválido'));
        }

        // Verificar permisos (pastor, admin o líder del ministerio)
        const tienePermisoAdmin = await verificarPermisoAdmin(req.userId, iglesiaId);
        const esLider = await esLiderMinisterio(req.userId, ministerioNombre, iglesiaId);

        if (!tienePermisoAdmin && !esLider) {
            return res.status(403).json(formatErrorResponse('No tienes permisos para ver esta información'));
        }

        // Buscar miembros con ese ministerio activo
        const miembros = await UserV2.find({
            'eclesiastico.iglesia': iglesiaId,
            'eclesiastico.ministerios': {
                $elemMatch: {
                    nombre: ministerioNombre,
                    activo: true
                }
            }
        }).select('nombres apellidos social.fotoPerfil eclesiastico.ministerios');

        res.json(formatSuccessResponse('Miembros del ministerio obtenidos', miembros));
    } catch (error) {
        console.error('Error al obtener miembros del ministerio:', error);
        res.status(500).json(formatErrorResponse('Error al obtener miembros', [error.message]));
    }
};

/**
 * Enviar notificación a ministerio(s)
 * POST /api/iglesias/:iglesiaId/ministerios/notificar
 */
const notificarMinisterio = async (req, res) => {
    try {
        const { iglesiaId } = req.params;
        const { ministerios, mensaje, tipo } = req.body;

        if (!isValidObjectId(iglesiaId)) {
            return res.status(400).json(formatErrorResponse('ID inválido'));
        }

        if (!ministerios || !Array.isArray(ministerios) || ministerios.length === 0) {
            return res.status(400).json(formatErrorResponse('Debes especificar al menos un ministerio'));
        }

        if (!mensaje) {
            return res.status(400).json(formatErrorResponse('El mensaje es requerido'));
        }

        // Verificar permisos (pastor, admin o líder de al menos uno de los ministerios)
        const tienePermisoAdmin = await verificarPermisoAdmin(req.userId, iglesiaId);

        if (!tienePermisoAdmin) {
            // Verificar si es líder de al menos uno de los ministerios
            const esLiderAlguno = await Promise.all(
                ministerios.map(m => esLiderMinisterio(req.userId, m, iglesiaId))
            );

            if (!esLiderAlguno.some(Boolean)) {
                return res.status(403).json(formatErrorResponse('No tienes permisos para enviar notificaciones a estos ministerios'));
            }
        }

        // Buscar todos los usuarios con esos ministerios
        const usuarios = await UserV2.find({
            'eclesiastico.iglesia': iglesiaId,
            'eclesiastico.ministerios': {
                $elemMatch: {
                    nombre: { $in: ministerios },
                    activo: true
                }
            }
        });

        if (usuarios.length === 0) {
            return res.status(404).json(formatErrorResponse('No se encontraron miembros en estos ministerios'));
        }

        // Obtener información de la iglesia
        const iglesia = await Iglesia.findById(iglesiaId);

        // Crear notificaciones para cada usuario
        const notificaciones = usuarios.map(user => ({
            receptor: user._id,
            emisor: req.userId,
            tipo: tipo || 'ministerio_anuncio',
            contenido: mensaje,
            referencia: {
                tipo: 'Ministerio',
                id: iglesiaId
            },
            metadata: {
                iglesiaId,
                iglesiaNombre: iglesia.nombre,
                ministerios: ministerios
            }
        }));

        await Notification.insertMany(notificaciones);

        // Emitir via Socket.io
        const io = req.app.get('io');
        if (io) {
            usuarios.forEach(user => {
                io.to(`user:${user._id}`).emit('newMinistryNotification', {
                    mensaje,
                    ministerios,
                    iglesia: iglesia.nombre
                });

                io.to(`notifications:${user._id}`).emit('newNotification', {
                    tipo: tipo || 'ministerio_anuncio',
                    contenido: mensaje
                });
            });
        }

        res.json(formatSuccessResponse(`Notificación enviada a ${usuarios.length} miembros`, {
            destinatarios: usuarios.length
        }));
    } catch (error) {
        console.error('Error al enviar notificación:', error);
        res.status(500).json(formatErrorResponse('Error al enviar notificación', [error.message]));
    }
};

module.exports = {
    getMemberProfile,
    agregarMinisterio,
    actualizarMinisterio,
    eliminarMinisterio,
    actualizarRol,
    getMiembrosMinisterio,
    notificarMinisterio
};
