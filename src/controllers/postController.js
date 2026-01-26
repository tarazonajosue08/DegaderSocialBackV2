const Post = require('../models/Post');
const Notification = require('../models/Notification');
const Group = require('../models/Group');
const { validatePostData, formatErrorResponse, formatSuccessResponse, isValidObjectId } = require('../utils/validators');
const { uploadToR2, deleteFromR2 } = require('../services/r2Service');

/**
 * Crear publicación
 * POST /api/publicaciones
 */
const createPost = async (req, res) => {
  try {
    console.log('📝 [CREATE POST] Request received');
    console.log('📝 [CREATE POST] Body keys:', Object.keys(req.body));
    console.log('📝 [CREATE POST] Files:', req.files ? req.files.length : 0);
    console.log('📝 [CREATE POST] Has images (base64):', !!req.body.images, 'Count:', req.body.images?.length);

    const { contenido, privacidad = 'publico', etiquetas, grupo, images = [], videos = [] } = req.body;

    console.log('📝 [CREATE POST] Extracted data:', {
      contenido: contenido?.substring(0, 50),
      privacidad,
      imageCount: images.length,
      videoCount: videos.length,
      filesCount: req.files?.length || 0,
      hasGrupo: !!grupo
    });

    // Validar datos - IMPORTANTE: considerar archivos en req.files además de base64
    const hasFiles = req.files && req.files.length > 0;
    const validation = validatePostData({ contenido, privacidad, images, videos, hasFiles });
    if (!validation.isValid) {
      console.log('❌ [CREATE POST] Validation failed:', validation.errors);
      return res.status(400).json(formatErrorResponse('Datos inválidos', validation.errors));
    }

    console.log('✅ [CREATE POST] Validation passed');

    const postData = {
      usuario: req.userId,
      contenido,
      privacidad,
      etiquetas: etiquetas ? etiquetas.split(',').map(t => t.trim()) : []
    };

    // 🆕 PROCESAR ARCHIVOS SUBIDOS A R2 (prioridad sobre base64)
    if (req.files && req.files.length > 0) {
      console.log('📤 [CREATE POST] Uploading', req.files.length, 'files to R2...');

      const uploadedImages = [];
      const uploadedVideos = [];

      for (const file of req.files) {
        try {
          const fileUrl = await uploadToR2(file.buffer, file.originalname, 'posts');
          console.log('✅ [CREATE POST] File uploaded to R2:', fileUrl);

          // Clasificar por tipo de archivo
          if (file.mimetype.startsWith('image/')) {
            uploadedImages.push({ url: fileUrl });
          } else if (file.mimetype.startsWith('video/')) {
            uploadedVideos.push({ url: fileUrl });
          }
        } catch (uploadError) {
          console.error('❌ [CREATE POST] Error uploading file to R2:', uploadError);
          // Continuar con los demás archivos
        }
      }

      if (uploadedImages.length > 0) {
        postData.images = uploadedImages;
        console.log('📸 [CREATE POST] Added', uploadedImages.length, 'images from R2');
      }

      if (uploadedVideos.length > 0) {
        postData.videos = uploadedVideos;
        console.log('🎥 [CREATE POST] Added', uploadedVideos.length, 'videos from R2');
      }
    }
    // Si no hay archivos subidos, usar base64 del body
    else {
      // Agregar imágenes en formato base64 (sistema legacy)
      if (Array.isArray(images) && images.length > 0) {
        console.log('📸 [CREATE POST] Adding', images.length, 'images (base64)');
        postData.images = images.map(img => ({ url: img }));
      }

      // Agregar videos en formato base64 (sistema legacy)
      if (Array.isArray(videos) && videos.length > 0) {
        console.log('🎥 [CREATE POST] Adding', videos.length, 'videos (base64)');
        postData.videos = videos.map(vid => ({ url: vid }));
      }
    }

    // Mantener compatibilidad con sistema legacy de multer (single file)
    if (req.file) {
      console.log('📎 [CREATE POST] Legacy single file upload detected');
      postData.imagen = `/uploads/posts/${req.file.filename}`;
    }

    // Agregar grupo si se especificó
    if (grupo && isValidObjectId(grupo)) {
      console.log('👥 [CREATE POST] Adding to group:', grupo);
      postData.grupo = grupo;
    }

    console.log('💾 [CREATE POST] Creating post in database...');
    const post = new Post(postData);
    await post.save();
    console.log('✅ [CREATE POST] Post saved with ID:', post._id);

    // Poblar usuario
    await post.populate('usuario', 'nombres.primero apellidos.primero social.fotoPerfil username');
    console.log('✅ [CREATE POST] Post populated');

    // Emitir nuevo post en tiempo real
    try {
      if (global.emitPostUpdate) {
        global.emitPostUpdate(post);
      }
    } catch (socketError) {
      console.error('⚠️ [CREATE POST] Socket emit error:', socketError);
    }

    // 🔔 NOTIFICAR MENCIONES
    try {
      console.log('🔔 [CREATE POST] Checking for mentions in:', contenido);
      // Regex para encontrar @username (letras, números, puntos, guiones bajos)
      const mentionRegex = /@([a-zA-Z0-9._-]+)/g;
      const extractedMentions = (contenido || '').match(mentionRegex);

      if (extractedMentions && extractedMentions.length > 0) {
        // Eliminar duplicados y quitar el '@'
        const uniqueMentions = [...new Set(extractedMentions)].map(m => m.slice(1));
        console.log('🔔 [CREATE POST] Mentions detected (clean):', uniqueMentions);

        // CORRECCIÓN: Usar el nombre de archivo correcto (User.model.js)
        const User = require('../models/User.model');
        const mentionedUsers = await User.find({
          $or: [
            { 'social.username': { $in: uniqueMentions } },
            { 'username': { $in: uniqueMentions } }
          ],
          _id: { $ne: req.userId }
        }).select('_id username social.username');

        console.log('🔔 [CREATE POST] Users found in DB:', mentionedUsers.length, mentionedUsers);

        if (mentionedUsers.length === 0) {
          // Fallback: check legacy 'username' field if social.username is empty
          const legacyUsers = await User.find({
            username: { $in: uniqueMentions },
            _id: { $ne: req.userId }
          }).select('_id username');
          console.log('🔔 [CREATE POST] Users found via legacy username path:', legacyUsers.length);
        }

        for (const user of mentionedUsers) {
          console.log('🔔 [CREATE POST] Creating notification for:', user._id);
          const notification = new Notification({
            receptor: user._id,
            emisor: req.userId,
            tipo: 'mencion',
            contenido: 'te mencionó en una publicación',
            referencia: {
              tipo: 'Post',
              id: post._id
            }
          });
          await notification.save();
          console.log('🔔 [CREATE POST] Notification saved:', notification._id);

          // Poblar y emitir
          const notificationPopulated = await Notification.findById(notification._id)
            .populate({
              path: 'emisor',
              select: 'nombres apellidos social.fotoPerfil username'
            });

          if (global.emitNotification) {
            console.log('🔔 [CREATE POST] Emitting socket to:', user._id.toString());
            global.emitNotification(user._id.toString(), notificationPopulated);
          } else {
            console.warn('⚠️ [CREATE POST] global.emitNotification is not defined');
          }
        }
      } else {
        console.log('🔔 [CREATE POST] No mentions found in regex match');
      }
    } catch (notifError) {
      console.error('⚠️ [CREATE POST] Notification error:', notifError);
    }

    res.status(201).json(formatSuccessResponse('Publicación creada exitosamente', post));
  } catch (error) {
    console.error('❌ [CREATE POST] ERROR:', error);
    console.error('❌ [CREATE POST] Error name:', error.name);
    console.error('❌ [CREATE POST] Error message:', error.message);
    console.error('❌ [CREATE POST] Error stack:', error.stack);
    res.status(500).json(formatErrorResponse('Error al crear publicación', [error.message]));
  }
};

/**
 * Obtener feed de publicaciones
 * GET /api/publicaciones/feed
 */
const getFeed = async (req, res) => {
  try {
    // Deshabilitar caché para asegurar que se muestren los datos más recientes (posts eliminados desaparecen)
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');

    const { page = 1, limit = 10 } = req.query;
    const skip = (page - 1) * limit;

    const Friendship = require('../models/Friendship');

    // Obtener IDs de amigos
    const friendships = await Friendship.find({
      $or: [
        { solicitante: req.userId, estado: 'aceptada' },
        { receptor: req.userId, estado: 'aceptada' }
      ]
    });

    const friendIds = friendships.map(f =>
      f.solicitante.equals(req.userId) ? f.receptor : f.solicitante
    );

    // Incluir el propio usuario en el feed
    const userIds = [req.userId, ...friendIds];

    // Obtener grupos del usuario
    const userGroups = await Group.find({
      'miembros.usuario': req.userId
    }).select('_id');

    const userGroupIds = userGroups.map(g => g._id);

    // Obtener publicaciones
    const posts = await Post.find({
      $or: [
        // 1. Posts de amigos en su perfil (sin grupo o grupo null)
        {
          usuario: { $in: friendIds },
          privacidad: { $in: ['publico', 'amigos'] },
          $or: [{ grupo: { $exists: false } }, { grupo: null }]
        },
        // 2. Mis posts (en cualquier lado)
        { usuario: req.userId },
        // 3. Posts de grupos donde soy miembro
        {
          grupo: { $in: userGroupIds },
          privacidad: { $ne: 'privado' }
        }
      ]
    })
      .populate('usuario', 'nombres.primero apellidos.primero social.fotoPerfil username')
      .populate('grupo', 'nombre tipo')
      .populate('postOriginal')
      .populate({
        path: 'comentarios.usuario',
        select: 'nombres.primero apellidos.primero social.fotoPerfil'
      })
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(skip);

    const total = await Post.countDocuments({
      $or: [
        {
          usuario: { $in: friendIds },
          privacidad: { $in: ['publico', 'amigos'] },
          $or: [{ grupo: { $exists: false } }, { grupo: null }]
        },
        { usuario: req.userId },
        {
          grupo: { $in: userGroupIds },
          privacidad: { $ne: 'privado' }
        }
      ]
    });

    res.json({
      success: true,
      data: {
        posts,
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(total / limit)
        }
      }
    });
  } catch (error) {
    console.error('Error al obtener feed:', error);
    res.status(500).json(formatErrorResponse('Error al obtener feed', [error.message]));
  }
};

/**
 * Obtener publicaciones de un usuario
 * GET /api/publicaciones/user/:userId
 */
const getUserPosts = async (req, res) => {
  try {
    const { userId } = req.params;
    const { page = 1, limit = 10 } = req.query;

    if (!isValidObjectId(userId)) {
      return res.status(400).json(formatErrorResponse('ID de usuario inválido'));
    }

    const skip = (page - 1) * limit;

    // Determinar privacidad según si es el propio usuario
    const privacyFilter = userId === req.userId.toString()
      ? {} // Ver todas si es el propio usuario
      : { privacidad: 'publico' }; // Solo públicas si es otro usuario

    const posts = await Post.find({
      usuario: userId,
      ...privacyFilter
    })
      .populate('usuario', 'nombres.primero apellidos.primero social.fotoPerfil username')
      .populate('grupo', 'nombre tipo')
      .populate({
        path: 'comentarios.usuario',
        select: 'nombres.primero apellidos.primero social.fotoPerfil'
      })
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(skip);

    const total = await Post.countDocuments({
      usuario: userId,
      ...privacyFilter
    });

    res.json({
      success: true,
      data: {
        posts,
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(total / limit)
        }
      }
    });
  } catch (error) {
    console.error('Error al obtener publicaciones:', error);
    res.status(500).json(formatErrorResponse('Error al obtener publicaciones', [error.message]));
  }
};

/**
 * Obtener publicaciones de un grupo
 * GET /api/publicaciones/grupo/:groupId
 */
const getGroupPosts = async (req, res) => {
  try {
    const { groupId } = req.params;
    const { page = 1, limit = 10 } = req.query;

    if (!isValidObjectId(groupId)) {
      return res.status(400).json(formatErrorResponse('ID de grupo inválido'));
    }

    // Verificar si el usuario es miembro del grupo (para grupos privados/secretos)
    const group = await Group.findById(groupId);
    if (!group) {
      return res.status(404).json(formatErrorResponse('Grupo no encontrado'));
    }

    if (group.tipo !== 'publico') {
      const isMember = group.miembros.some(m => m.usuario.equals(req.userId));
      if (!isMember && !group.creador.equals(req.userId)) {
        return res.status(403).json(formatErrorResponse('No tienes acceso a las publicaciones de este grupo'));
      }
    }

    const skip = (page - 1) * limit;

    const posts = await Post.find({
      grupo: groupId,
      privacidad: { $ne: 'privado' }
    })
      .populate('usuario', 'nombres.primero apellidos.primero social.fotoPerfil username')
      .populate('grupo', 'nombre tipo')
      .populate('postOriginal')
      .populate({
        path: 'comentarios.usuario',
        select: 'nombres.primero apellidos.primero social.fotoPerfil'
      })
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(skip);

    const total = await Post.countDocuments({ grupo: groupId });

    res.json({
      success: true,
      data: {
        posts,
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(total / limit)
        }
      }
    });
  } catch (error) {
    console.error('Error al obtener publicaciones del grupo:', error);
    res.status(500).json(formatErrorResponse('Error al obtener publicaciones del grupo', [error.message]));
  }
};

/**
 * Obtener publicación por ID
 * GET /api/publicaciones/:id
 */
const getPostById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json(formatErrorResponse('ID inválido'));
    }

    const post = await Post.findById(id)
      .populate('usuario', 'nombres.primero apellidos.primero social.fotoPerfil username')
      .populate('grupo', 'nombre tipo')
      .populate('postOriginal')
      .populate({
        path: 'comentarios.usuario',
        select: 'nombres.primero apellidos.primero social.fotoPerfil'
      });

    if (!post) {
      return res.status(404).json(formatErrorResponse('Publicación no encontrada'));
    }

    res.json(formatSuccessResponse('Publicación encontrada', post));
  } catch (error) {
    console.error('Error al obtener publicación:', error);
    res.status(500).json(formatErrorResponse('Error al obtener publicación', [error.message]));
  }
};

/**
 * Dar/quitar like a publicación
 * POST /api/publicaciones/:id/like
 */
const toggleLike = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json(formatErrorResponse('ID inválido'));
    }

    const post = await Post.findById(id);

    if (!post) {
      return res.status(404).json(formatErrorResponse('Publicación no encontrada'));
    }

    const likeIndex = post.likes.indexOf(req.userId);

    if (likeIndex > -1) {
      // Quitar like
      post.likes.splice(likeIndex, 1);
      await post.save();

      // 🆕 ELIMINAR NOTIFICACIÓN EXISTENTE (si existe)
      try {
        const deletedNotification = await Notification.findOneAndDelete({
          emisor: req.userId,
          receptor: post.usuario,
          tipo: 'like_post',
          'referencia.id': post._id
        });

        if (deletedNotification) {
          console.log('🗑️ [UNLIKE] Notificación eliminada:', deletedNotification._id);
          // Emitir evento de eliminación de notificación
          if (global.emitNotification) {
            global.emitNotification(post.usuario.toString(), {
              tipo: 'notificacion_eliminada',
              notificacionId: deletedNotification._id
            });
          }
        }
      } catch (notifError) {
        console.error('⚠️ [UNLIKE] Error eliminando notificación:', notifError);
      }

      // Emitir actualización del post en tiempo real
      try {
        if (global.emitPostUpdate) {
          // Poblar antes de emitir
          await post.populate([
            { path: 'usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' },
            { path: 'grupo', select: 'nombre tipo' },
            { path: 'postOriginal' },
            { path: 'comentarios.usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' }
          ]);
          global.emitPostUpdate(post);
        }
      } catch (socketError) {
        console.error('⚠️ [LIKE] Socket emit error:', socketError);
      }

      return res.json(formatSuccessResponse('Like removido', { liked: false, totalLikes: post.likes.length }));
    } else {
      // Dar like
      post.likes.push(req.userId);
      await post.save();

      // 🆕 CREAR O ACTUALIZAR NOTIFICACIÓN (evitar duplicados)
      if (!post.usuario.equals(req.userId)) {
        // Buscar si ya existe una notificación de este usuario para este post
        let notification = await Notification.findOne({
          emisor: req.userId,
          receptor: post.usuario,
          tipo: 'like_post',
          'referencia.id': post._id
        });

        if (notification) {
          // Ya existe, solo actualizar timestamp
          notification.updatedAt = new Date();
          notification.leido = false; // Marcar como no leída de nuevo
          await notification.save();
          console.log('♻️ [LIKE] Notificación actualizada (re-like):', notification._id);
        } else {
          // No existe, crear nueva
          notification = new Notification({
            receptor: post.usuario,
            emisor: req.userId,
            tipo: 'like_post',
            contenido: 'le dio like a tu publicación',
            referencia: {
              tipo: 'Post',
              id: post._id
            }
          });
          await notification.save();
          console.log('✅ [LIKE] Nueva notificación creada:', notification._id);
        }

        // IMPORTANTE: Popula emisor antes de emitir por Socket.IO
        const notificationPopulated = await Notification.findById(notification._id)
          .populate({
            path: 'emisor',
            select: 'nombres apellidos social.fotoPerfil username'
          });

        // Emitir notificación en tiempo real
        if (global.emitNotification) {
          global.emitNotification(post.usuario.toString(), notificationPopulated);
        }
      }

      // Emitir actualización del post en tiempo real
      try {
        if (global.emitPostUpdate) {
          // Poblar antes de emitir
          await post.populate([
            { path: 'usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' },
            { path: 'grupo', select: 'nombre tipo' },
            { path: 'postOriginal' },
            { path: 'comentarios.usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' }
          ]);
          global.emitPostUpdate(post);
        }
      } catch (socketError) {
        console.error('⚠️ [LIKE] Socket emit error:', socketError);
      }

      return res.json(formatSuccessResponse('Like agregado', { liked: true, totalLikes: post.likes.length }));
    }
  } catch (error) {
    console.error('Error al dar like:', error);
    res.status(500).json(formatErrorResponse('Error al procesar like', [error.message]));
  }
};


/**
 * Comentar publicación o responder a un comentario
 * POST /api/publicaciones/:id/comment
 * Body: { contenido, parentCommentId? }
 */
const addComment = async (req, res) => {
  try {
    const { id } = req.params;
    const { contenido, parentCommentId, image } = req.body;

    if (!isValidObjectId(id)) {
      return res.status(400).json(formatErrorResponse('ID inválido'));
    }

    // Procesar imagen si viene en req.files (FormData con R2)
    let imageUrl = image || null;

    if (req.files && req.files.length > 0) {
      try {
        const file = req.files[0];
        imageUrl = await uploadToR2(file.buffer, file.originalname, 'comments');
        console.log('✅ [ADD COMMENT] Image uploaded to R2:', imageUrl);
      } catch (uploadError) {
        console.error('❌ [ADD COMMENT] Error uploading image to R2:', uploadError);
        return res.status(500).json(formatErrorResponse('Error al subir la imagen'));
      }
    }

    // Validar que haya contenido o imagen
    if ((!contenido || contenido.trim().length === 0) && !imageUrl) {
      return res.status(400).json(formatErrorResponse('El comentario debe tener texto o una imagen'));
    }

    const post = await Post.findById(id);

    if (!post) {
      return res.status(404).json(formatErrorResponse('Publicación no encontrada'));
    }

    // Si es una respuesta, verificar que el comentario padre existe y no sea ya una respuesta
    if (parentCommentId) {
      const parentComment = post.comentarios.id(parentCommentId);
      if (!parentComment) {
        return res.status(404).json(formatErrorResponse('Comentario padre no encontrado'));
      }
      // Verificar que el padre no sea ya una respuesta (máximo 2 niveles)
      if (parentComment.parentComment) {
        return res.status(400).json(formatErrorResponse('No se pueden anidar más de 2 niveles de comentarios'));
      }
    }

    const comment = {
      usuario: req.userId,
      contenido: contenido ? contenido.trim() : '',
      image: imageUrl,
      likes: [],
      parentComment: parentCommentId || null
    };

    post.comentarios.push(comment);
    await post.save();

    // Poblar todo el post antes de emitir actualización global
    // Esto asegura que el frontend reciba datos consistentes (usuario poblado, grupo, etc.)
    await post.populate([
      { path: 'usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' },
      { path: 'grupo', select: 'nombre tipo' },
      { path: 'postOriginal' },
      { path: 'comentarios.usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' }
    ]);

    // Obtener el comentario recién creado (el último del array)
    const newComment = post.comentarios[post.comentarios.length - 1];


    // LÓGICA HÍBRIDA DE NOTIFICACIONES
    try {
      // 1. Extraer menciones del contenido
      const mentionRegex = /@(\w+)/g;
      const mentions = [];
      let match;
      while ((match = mentionRegex.exec(contenido || '')) !== null) {
        mentions.push(match[1]);
      }
      const uniqueMentions = [...new Set(mentions)];

      // 2. Si hay menciones, buscar usuarios y notificar
      if (uniqueMentions.length > 0) {
        const User = require('../models/User');
        const mentionedUsers = await User.find({
          username: { $in: uniqueMentions },
          _id: { $ne: req.userId } // No notificar al autor
        }).select('_id');

        for (const mentionedUser of mentionedUsers) {
          const notification = new Notification({
            receptor: mentionedUser._id,
            emisor: req.userId,
            tipo: 'mencion', // CORREGIDO: 'mention_comment' no existe en enum
            contenido: 'te mencionó en un comentario',
            referencia: {
              tipo: 'Post',
              id: post._id
            },
            metadata: {
              commentId: newComment._id
            }
          });
          await notification.save();

          const notificationPopulated = await Notification.findById(notification._id)
            .populate({
              path: 'emisor',
              select: 'nombres apellidos social.fotoPerfil username'
            });

          if (global.emitNotification) {
            global.emitNotification(mentionedUser._id.toString(), notificationPopulated);
          }
        }
      }
      // 3. Si NO hay menciones, usar lógica tradicional
      else if (parentCommentId) {
        // Notificar al autor del comentario padre
        const parentComment = post.comentarios.id(parentCommentId);
        if (parentComment && parentComment.usuario && !parentComment.usuario._id.equals(req.userId)) {
          const notification = new Notification({
            receptor: parentComment.usuario._id,
            emisor: req.userId,
            tipo: 'reply_comment',
            contenido: 'respondió a tu comentario',
            referencia: {
              tipo: 'Post',
              id: post._id
            },
            metadata: {
              commentId: newComment._id
            }
          });
          await notification.save();

          const notificationPopulated = await Notification.findById(notification._id)
            .populate({
              path: 'emisor',
              select: 'nombres apellidos social.fotoPerfil username'
            });

          if (global.emitNotification) {
            global.emitNotification(parentComment.usuario._id.toString(), notificationPopulated);
          }
        }
      } else {
        // Notificar al autor del post (comentario directo, no respuesta)
        // Manejar tanto post.usuario poblado como ObjectId simple
        const postAuthorId = post.usuario._id || post.usuario;

        if (postAuthorId && !postAuthorId.equals(req.userId)) {
          const notification = new Notification({
            receptor: postAuthorId,
            emisor: req.userId,
            tipo: 'comentario_post',
            contenido: 'comentó tu publicación',
            referencia: {
              tipo: 'Post',
              id: post._id
            },
            metadata: {
              commentId: newComment._id
            }
          });
          await notification.save();

          const notificationPopulated = await Notification.findById(notification._id)
            .populate({
              path: 'emisor',
              select: 'nombres apellidos social.fotoPerfil username'
            });

          if (global.emitNotification) {
            global.emitNotification(postAuthorId.toString(), notificationPopulated);
          }
        }
      }
    } catch (notifError) {
      console.error('⚠️ [COMMENT] Notification error:', notifError);
    }

    // Emitir actualización del post en tiempo real
    try {
      if (global.emitPostUpdate) {
        global.emitPostUpdate(post);
      }
    } catch (socketError) {
      console.error('⚠️ [COMMENT] Socket emit error:', socketError);
    }

    // Para la respuesta HTTP devolvemos solo el comentario nuevo
    // const newComment = post.comentarios[post.comentarios.length - 1]; // Already declared above

    res.status(201).json(formatSuccessResponse('Comentario agregado', newComment));
  } catch (error) {
    console.error('Error al comentar:', error);
    res.status(500).json(formatErrorResponse('Error al agregar comentario', [error.message]));
  }
};

/**
 * Compartir publicación
 * POST /api/publicaciones/:id/share
 */
const sharePost = async (req, res) => {
  try {
    const { id } = req.params;
    const { contenido } = req.body;

    if (!isValidObjectId(id)) {
      return res.status(400).json(formatErrorResponse('ID inválido'));
    }

    const originalPost = await Post.findById(id);

    if (!originalPost) {
      return res.status(404).json(formatErrorResponse('Publicación no encontrada'));
    }

    // Crear nueva publicación compartida
    const sharedPost = new Post({
      usuario: req.userId,
      contenido: contenido || '',
      tipo: 'compartido',
      postOriginal: originalPost._id,
      privacidad: 'publico'
    });

    await sharedPost.save();

    // Agregar al contador de compartidos del post original
    originalPost.compartidos.push({
      usuario: req.userId,
      fecha: new Date()
    });
    await originalPost.save();

    // Poblar datos del post compartido
    await sharedPost.populate([
      { path: 'usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' },
      {
        path: 'postOriginal',
        populate: { path: 'usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' }
      }
    ]);

    // Crear notificación
    if (!originalPost.usuario.equals(req.userId)) {
      const notification = new Notification({
        receptor: originalPost.usuario,
        emisor: req.userId,
        tipo: 'compartir_post',
        contenido: 'compartió tu publicación',
        referencia: {
          tipo: 'Post',
          id: originalPost._id
        }
      });
      await notification.save();

      // IMPORTANTE: Popula emisor antes de emitir por Socket.IO
      const notificationPopulated = await Notification.findById(notification._id)
        .populate({
          path: 'emisor',
          select: 'nombres apellidos social.fotoPerfil username'
        });

      // Emitir notificación en tiempo real
      if (global.emitNotification) {
        global.emitNotification(originalPost.usuario.toString(), notificationPopulated);
      }
    }

    // Emitir actualización del post original en tiempo real (para actualizar contador de compartidos)
    if (global.emitPostUpdate) {
      // Poblar original antes de emitir
      await originalPost.populate([
        { path: 'usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' },
        { path: 'grupo', select: 'nombre tipo' },
        { path: 'postOriginal' },
        { path: 'comentarios.usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' }
      ]);
      global.emitPostUpdate(originalPost);
    }

    // Emitir el nuevo post compartido al feed
    if (global.emitPostUpdate) {
      global.emitPostUpdate(sharedPost);
    }

    res.status(201).json(formatSuccessResponse('Publicación compartida exitosamente', sharedPost));
  } catch (error) {
    console.error('Error al compartir:', error);
    res.status(500).json(formatErrorResponse('Error al compartir publicación', [error.message]));
  }
};

/**
 * Eliminar publicación
 * DELETE /api/publicaciones/:id
 */
const deletePost = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json(formatErrorResponse('ID inválido'));
    }

    const post = await Post.findById(id);

    if (!post) {
      return res.status(404).json(formatErrorResponse('Publicación no encontrada'));
    }

    // Verificar que sea el autor o admin
    if (!post.usuario.equals(req.userId) && req.user.rol !== 'admin') {
      return res.status(403).json(formatErrorResponse('No tienes permiso para eliminar esta publicación'));
    }

    await Post.findByIdAndDelete(id);

    // Emitir evento de eliminación (opcional, si el frontend lo maneja)
    // if (global.emitPostDelete) {
    //   global.emitPostDelete(id);
    // }

    res.json(formatSuccessResponse('Publicación eliminada exitosamente'));
  } catch (error) {
    console.error('Error al eliminar publicación:', error);
    res.status(500).json(formatErrorResponse('Error al eliminar publicación', [error.message]));
  }
};


/**
 * Dar/quitar like a un comentario
 * POST /api/publicaciones/:id/comment/:commentId/like
 */
const toggleCommentLike = async (req, res) => {
  try {
    const { id, commentId } = req.params;

    if (!isValidObjectId(id) || !isValidObjectId(commentId)) {
      return res.status(400).json(formatErrorResponse('IDs inválidos'));
    }

    const post = await Post.findById(id);

    if (!post) {
      return res.status(404).json(formatErrorResponse('Publicación no encontrada'));
    }

    const comment = post.comentarios.id(commentId);
    if (!comment) {
      return res.status(404).json(formatErrorResponse('Comentario no encontrado'));
    }

    // Inicializar array si no existe
    if (!comment.likes) {
      comment.likes = [];
    }

    // Asegurarse de comparar ObjectId con string o ObjectId
    const likeIndex = comment.likes.findIndex(like => like.equals(req.userId));

    if (likeIndex > -1) {
      // Quitar like
      comment.likes.splice(likeIndex, 1);
      await post.save();

      // 🆕 ELIMINAR NOTIFICACIÓN EXISTENTE (si existe)
      try {
        const commentUserId = comment.usuario._id || comment.usuario;
        const deletedNotification = await Notification.findOneAndDelete({
          emisor: req.userId,
          receptor: commentUserId,
          tipo: 'like_comentario',
          'referencia.id': post._id
        });

        if (deletedNotification) {
          console.log('🗑️ [UNLIKE COMMENT] Notificación eliminada:', deletedNotification._id);
          // Emitir evento de eliminación de notificación
          if (global.emitNotification) {
            global.emitNotification(commentUserId.toString(), {
              tipo: 'notificacion_eliminada',
              notificacionId: deletedNotification._id
            });
          }
        }
      } catch (notifError) {
        console.error('⚠️ [UNLIKE COMMENT] Error eliminando notificación:', notifError);
      }
    } else {
      // Dar like
      comment.likes.push(req.userId);
      await post.save();

      // 🆕 CREAR O ACTUALIZAR NOTIFICACIÓN (evitar duplicados)
      // Asegurarse de que el usuario del comentario existe (poblado o no)
      const commentUserId = comment.usuario._id || comment.usuario;
      if (commentUserId && !commentUserId.equals(req.userId)) {
        // Buscar si ya existe una notificación de este usuario para este comentario
        let notification = await Notification.findOne({
          emisor: req.userId,
          receptor: commentUserId,
          tipo: 'like_comentario',
          'referencia.id': post._id
        });

        if (notification) {
          // Ya existe, solo actualizar timestamp
          notification.updatedAt = new Date();
          notification.leido = false; // Marcar como no leída de nuevo
          await notification.save();
          console.log('♻️ [LIKE COMMENT] Notificación actualizada (re-like):', notification._id);
        } else {
          // No existe, crear nueva
          notification = new Notification({
            receptor: commentUserId,
            emisor: req.userId,
            tipo: 'like_comentario',
            contenido: 'le dio like a tu comentario',
            referencia: {
              tipo: 'Post',
              id: post._id
            }
          });
          await notification.save();
          console.log('✅ [LIKE COMMENT] Nueva notificación creada:', notification._id);
        }

        // Popula emisor
        const notificationPopulated = await Notification.findById(notification._id)
          .populate({
            path: 'emisor',
            select: 'nombres apellidos social.fotoPerfil username'
          });

        // Emitir notificación en tiempo real
        if (global.emitNotification) {
          global.emitNotification(commentUserId.toString(), notificationPopulated);
        }
      }
    }

    // Emitir actualización del post
    try {
      if (global.emitPostUpdate) {
        // Poblar antes de emitir
        await post.populate([
          { path: 'usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' },
          { path: 'grupo', select: 'nombre tipo' },
          { path: 'postOriginal' },
          { path: 'comentarios.usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' }
        ]);
        global.emitPostUpdate(post);
      }
    } catch (socketError) {
      console.error('⚠️ [COMMENT LIKE] Socket emit error:', socketError);
    }

    return res.json(formatSuccessResponse('Like actualizado', {
      liked: likeIndex === -1,
      totalLikes: comment.likes.length
    }));

  } catch (error) {
    console.error('Error al dar like a comentario:', error);
    res.status(500).json(formatErrorResponse('Error al procesar like de comentario', [error.message]));
  }
};

/**
 * Actualizar publicación
 * PUT /api/publicaciones/:id
 */
const updatePost = async (req, res) => {
  try {
    const { id } = req.params;
    const { contenido } = req.body;

    if (!isValidObjectId(id)) {
      return res.status(400).json(formatErrorResponse('ID inválido'));
    }

    const post = await Post.findById(id);

    if (!post) {
      return res.status(404).json(formatErrorResponse('Publicación no encontrada'));
    }

    // Verificar que el usuario sea el autor
    if (!post.usuario.equals(req.userId)) {
      return res.status(403).json(formatErrorResponse('No tienes permiso para editar esta publicación'));
    }

    // Actualizar campos
    if (contenido !== undefined) {
      post.contenido = contenido;
    }

    // Nota: Por ahora solo permitimos editar texto para simplificar
    // Si quisieras editar imágenes/videos, necesitarías lógica extra aquí

    await post.save();

    // Poblar para devolver data completa
    await post.populate([
      { path: 'usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil username' },
      { path: 'grupo', select: 'nombre tipo' },
      { path: 'postOriginal' },
      { path: 'comentarios.usuario', select: 'nombres.primero apellidos.primero social.fotoPerfil' }
    ]);

    // Emitir actualización
    try {
      if (global.emitPostUpdate) {
        global.emitPostUpdate(post);
      }
    } catch (socketError) {
      console.error('⚠️ [UPDATE POST] Socket emit error:', socketError);
    }

    // 🔔 NOTIFICAR EDICIÓN (Self-notification as requested)
    try {
      const notification = new Notification({
        receptor: req.userId, // El mismo usuario recibe la notificación
        emisor: req.userId,
        tipo: 'post_editado',
        contenido: 'editó la publicación', // El frontend mostrará "Nombre editó la publicación"
        referencia: {
          tipo: 'Post',
          id: post._id
        }
      });
      await notification.save();

      // Poblar emisor para el socket
      const notificationPopulated = await Notification.findById(notification._id)
        .populate({
          path: 'emisor',
          select: 'nombres apellidos social.fotoPerfil username'
        });

      if (global.emitNotification) {
        global.emitNotification(req.userId.toString(), notificationPopulated);
      }
    } catch (notifError) {
      console.error('⚠️ [UPDATE POST] Notification error:', notifError);
    }

    // 🔔 NOTIFICAR MENCIONES EN EDICIÓN
    try {
      console.log('🔔 [UPDATE POST] Checking for mentions in:', contenido);
      // Regex para encontrar @username (letras, números, puntos, guiones bajos)
      const mentionRegex = /@([a-zA-Z0-9._-]+)/g;
      const extractedMentions = (contenido || '').match(mentionRegex);

      if (extractedMentions && extractedMentions.length > 0) {
        // Eliminar duplicados y quitar el '@'
        const uniqueMentions = [...new Set(extractedMentions)].map(m => m.slice(1));
        console.log('🔔 [UPDATE POST] Mentions detected (clean):', uniqueMentions);

        const User = require('../models/User.model');
        const mentionedUsers = await User.find({
          $or: [
            { 'social.username': { $in: uniqueMentions } },
            { 'username': { $in: uniqueMentions } }
          ],
          _id: { $ne: req.userId }
        }).select('_id username social.username');

        for (const user of mentionedUsers) {
          // Verificar si ya se notificó recientemente (opcional, pero buena práctica)
          // En este caso, el usuario pidió explícitamente notificar al editar

          console.log('🔔 [UPDATE POST] Creating notification for:', user._id);
          const notification = new Notification({
            receptor: user._id,
            emisor: req.userId,
            tipo: 'post_editado', // Reusamos el tipo, el mensaje cambiará o el frontend lo manejará
            contenido: 'te mencionó en una publicación editada', // Mensaje específico
            referencia: {
              tipo: 'Post',
              id: post._id
            }
          });
          await notification.save();

          // Poblar y emitir
          const notificationPopulated = await Notification.findById(notification._id)
            .populate({
              path: 'emisor',
              select: 'nombres apellidos social.fotoPerfil username'
            });

          if (global.emitNotification) {
            console.log('🔔 [UPDATE POST] Emitting socket to:', user._id.toString());
            global.emitNotification(user._id.toString(), notificationPopulated);
          }
        }
      }
    } catch (notifError) {
      console.error('⚠️ [UPDATE POST] Mention notification error:', notifError);
    }

    res.json(formatSuccessResponse('Publicación actualizada', post));
  } catch (error) {
    console.error('Error al actualizar publicación:', error);
    res.status(500).json(formatErrorResponse('Error al actualizar publicación', [error.message]));
  }
};

module.exports = {
  createPost,
  getFeed,
  getUserPosts,
  getGroupPosts,
  getPostById,
  toggleLike,
  toggleCommentLike,
  addComment,
  sharePost,
  deletePost,
  updatePost
};
