import { Server } from 'socket.io';
import { verifyToken } from './auth.js';
import { hasRoleAtLeast, ROLES } from './db.js';

export function setupRealtime(httpServer, store, otService) {
  const io = new Server(httpServer, {
    cors: { origin: true, credentials: true },
    connectionStateRecovery: {
      maxDisconnectionDuration: 2 * 60 * 1000,
      skipMiddlewares: false
    }
  });

  // docId -> Map<socketId, presenceEntry>
  const roomPresence = new Map();

  function getPresenceList(docId) {
    const map = roomPresence.get(docId);
    if (!map) return [];
    return Array.from(map.values());
  }

  function removeSocketFromDocRoom(socket, docId) {
    const map = roomPresence.get(docId);
    if (map && map.delete(socket.id)) {
      if (map.size === 0) {
        roomPresence.delete(docId);
      }
      io.to(`doc:${docId}`).emit('doc:presence', {
        docId,
        presence: getPresenceList(docId)
      });
    }
    socket.leave(`doc:${docId}`);
  }

  // Handshake JWT authentication
  io.use((socket, next) => {
    const token =
      socket.handshake.auth?.token || socket.handshake.query?.token || '';
    const payload = verifyToken(token);
    if (!payload || !payload.userId) {
      return next(new Error('UNAUTHORIZED'));
    }
    const user = store.getUserById(payload.userId);
    if (!user) {
      return next(new Error('UNAUTHORIZED'));
    }
    socket.data.user = user;
    socket.data.shareTokens = new Map();
    next();
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    socket.join(`user:${user.id}`);

    socket.on('doc:ping', (ack) => {
      if (typeof ack === 'function') {
        ack({ ok: true, serverTime: Date.now() });
      }
    });

    socket.on('doc:join', (payload = {}, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const { docId, shareToken = null, lastKnownRevision = null } = payload;

      if (!docId) {
        return reply({ ok: false, error: 'INVALID_REQUEST', message: 'docId required' });
      }

      const role = store.getUserRoleForDocument(docId, user.id, shareToken);
      if (!role) {
        return reply({ ok: false, error: 'FORBIDDEN', message: 'Access denied' });
      }

      const doc = store.getDocumentById(docId);
      if (!doc) {
        return reply({ ok: false, error: 'NOT_FOUND', message: 'Document not found' });
      }

      if (shareToken) {
        socket.data.shareTokens.set(docId, shareToken);
      }

      // Leave previous document rooms on this socket to keep presence clean
      for (const joinedRoom of socket.rooms) {
        if (joinedRoom.startsWith('doc:') && joinedRoom !== `doc:${docId}`) {
          removeSocketFromDocRoom(socket, joinedRoom.slice(4));
        }
      }

      socket.join(`doc:${docId}`);
      if (!roomPresence.has(docId)) {
        roomPresence.set(docId, new Map());
      }
      roomPresence.get(docId).set(socket.id, {
        socketId: socket.id,
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        avatarColor: user.avatarColor,
        role,
        selection: null,
        joinedAt: new Date().toISOString()
      });

      const presence = getPresenceList(docId);
      socket.to(`doc:${docId}`).emit('doc:presence', { docId, presence });

      const comments = store.listComments(docId);
      const permissions = store.listDocumentPermissions(docId);

      // Delta sync when reconnecting with a recent known revision
      if (
        Number.isInteger(lastKnownRevision) &&
        lastKnownRevision >= 0 &&
        lastKnownRevision <= doc.revision &&
        doc.revision - lastKnownRevision <= 100
      ) {
        const missedRevisions = store.getRevisionsSince(docId, lastKnownRevision);
        return reply({
          ok: true,
          syncMode: 'delta',
          role,
          doc: {
            id: doc.id,
            title: doc.title,
            revision: doc.revision,
            ownerId: doc.ownerId,
            ownerUsername: doc.ownerUsername,
            ownerDisplayName: doc.ownerDisplayName,
            linkAccess: doc.linkAccess,
            shareToken: role === ROLES.OWNER ? doc.shareToken : undefined,
            updatedAt: doc.updatedAt
          },
          missedRevisions,
          presence,
          comments,
          permissions
        });
      }

      return reply({
        ok: true,
        syncMode: 'snapshot',
        role,
        doc: {
          id: doc.id,
          title: doc.title,
          content: doc.content,
          revision: doc.revision,
          ownerId: doc.ownerId,
          ownerUsername: doc.ownerUsername,
          ownerDisplayName: doc.ownerDisplayName,
          linkAccess: doc.linkAccess,
          shareToken: role === ROLES.OWNER ? doc.shareToken : undefined,
          updatedAt: doc.updatedAt
        },
        presence,
        comments,
        permissions
      });
    });

    socket.on('doc:leave', (payload = {}) => {
      if (payload.docId) {
        removeSocketFromDocRoom(socket, payload.docId);
      }
    });

    socket.on('doc:op', (payload = {}, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const { docId, baseRevision, op, clientOpId = null } = payload;

      if (!docId || !Array.isArray(op)) {
        return reply({ ok: false, error: 'INVALID_REQUEST', message: 'Invalid operation payload' });
      }

      const shareToken = socket.data.shareTokens.get(docId) || null;
      const role = store.getUserRoleForDocument(docId, user.id, shareToken);
      if (!role || !hasRoleAtLeast(role, ROLES.EDITOR)) {
        return reply({
          ok: false,
          error: 'FORBIDDEN',
          message: 'Editor or Owner role required to modify this document'
        });
      }

      try {
        const result = otService.applyClientOp({
          docId,
          baseRevision,
          rawOp: op,
          authorId: user.id,
          clientOpId
        });

        reply({
          ok: true,
          revision: result.revision,
          op: result.op,
          noop: result.noop,
          duplicate: result.duplicate,
          clientOpId
        });

        if (!result.noop && !result.duplicate) {
          socket.to(`doc:${docId}`).emit('doc:op', {
            docId,
            revision: result.revision,
            op: result.op,
            clientOpId,
            author: {
              id: user.id,
              username: user.username,
              displayName: user.displayName,
              avatarColor: user.avatarColor
            },
            createdAt: result.createdAt
          });
        }
      } catch (err) {
        reply({
          ok: false,
          error: err.code || 'OP_ERROR',
          message: err.message
        });
      }
    });

    socket.on('doc:cursor', (payload = {}) => {
      const { docId, selection } = payload;
      if (!docId) return;
      const map = roomPresence.get(docId);
      if (!map || !map.has(socket.id)) return;

      const entry = map.get(socket.id);
      entry.selection = selection || null;

      socket.to(`doc:${docId}`).emit('doc:cursor', {
        docId,
        socketId: socket.id,
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        avatarColor: user.avatarColor,
        selection: entry.selection
      });
    });

    socket.on('disconnecting', () => {
      for (const room of socket.rooms) {
        if (room.startsWith('doc:')) {
          const docId = room.slice(4);
          const map = roomPresence.get(docId);
          if (map && map.delete(socket.id)) {
            if (map.size === 0) {
              roomPresence.delete(docId);
            }
            socket.to(room).emit('doc:presence', {
              docId,
              presence: getPresenceList(docId)
            });
          }
        }
      }
    });
  });

  function emitNotification(userId, notification) {
    io.to(`user:${userId}`).emit('notification:new', notification);
  }

  function emitDocBroadcast(docId, eventName, payload) {
    io.to(`doc:${docId}`).emit(eventName, payload);
  }

  async function syncUserRoomAccess(docId, targetUserId, newRole) {
    const permissions = store.listDocumentPermissions(docId);
    io.to(`doc:${docId}`).emit('doc:permissions_updated', { docId, permissions });

    io.to(`user:${targetUserId}`).emit('doc:access_changed', {
      docId,
      role: newRole
    });

    // Update presence entry or evict socket if revoked
    const sockets = await io.in(`doc:${docId}`).fetchSockets();
    const map = roomPresence.get(docId);
    let presenceChanged = false;

    for (const s of sockets) {
      if (s.data.user?.id === targetUserId) {
        const effectiveRole = store.getUserRoleForDocument(
          docId,
          targetUserId,
          s.data.shareTokens?.get(docId) || null
        );
        if (!effectiveRole) {
          s.leave(`doc:${docId}`);
          if (map && map.delete(s.id)) {
            presenceChanged = true;
          }
        } else if (map && map.has(s.id)) {
          map.get(s.id).role = effectiveRole;
          presenceChanged = true;
        }
      }
    }

    if (presenceChanged) {
      if (map && map.size === 0) roomPresence.delete(docId);
      io.to(`doc:${docId}`).emit('doc:presence', {
        docId,
        presence: getPresenceList(docId)
      });
    }
  }

  return {
    io,
    emitNotification,
    emitDocBroadcast,
    syncUserRoomAccess,
    getPresenceList
  };
}
