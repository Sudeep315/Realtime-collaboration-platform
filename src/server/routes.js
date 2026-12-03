import express from 'express';
import {
  extractBearerToken,
  signToken,
  verifyPassword,
  verifyToken
} from './auth.js';
import { hasRoleAtLeast, ROLES } from './db.js';

const VALID_ASSIGNABLE_ROLES = new Set([ROLES.EDITOR, ROLES.COMMENTER, ROLES.VIEWER]);
const VALID_LINK_ACCESS = new Set(['none', ROLES.VIEWER, ROLES.COMMENTER, ROLES.EDITOR]);

export function createApiRouter({ store, otService, realtime }) {
  const router = express.Router();

  function requireAuth(req, res, next) {
    const token = extractBearerToken(req);
    const payload = verifyToken(token);
    if (!payload || !payload.userId) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required' });
    }
    const user = store.getUserById(payload.userId);
    if (!user) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not found' });
    }
    req.user = user;
    next();
  }

  function resolveDocAccess(req, res, requiredRole) {
    const docId = req.params.id;
    const shareToken = req.query.shareToken || req.headers['x-share-token'] || null;
    const doc = store.getDocumentById(docId);
    if (!doc) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'Document not found' });
      return null;
    }
    const role = store.getUserRoleForDocument(docId, req.user.id, shareToken);
    if (!role || !hasRoleAtLeast(role, requiredRole)) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: `Requires at least ${requiredRole} permission`
      });
      return null;
    }
    return { doc, role, shareToken };
  }

  function pushNotification(params) {
    const note = store.createNotification(params);
    realtime.emitNotification(params.userId, note);
    return note;
  }

  // --- Health ---
  router.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'syncpulse-rtcp', time: new Date().toISOString() });
  });

  // --- Auth ---
  router.get('/auth/demo-users', (_req, res) => {
    const users = store.listUsers().filter((u) =>
      ['alice', 'bob', 'charlie'].includes(u.username)
    );
    res.json({ users });
  });

  router.post('/auth/register', (req, res) => {
    const { username, displayName, email, password } = req.body || {};
    if (!username || !displayName || !email || !password) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'username, displayName, email, and password are required'
      });
    }
    if (!/^[a-zA-Z0-9_-]{3,24}$/.test(String(username).trim())) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Username must be 3-24 characters (letters, numbers, _ or -)'
      });
    }
    if (String(password).length < 6) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Password must be at least 6 characters'
      });
    }

    try {
      const user = store.createUser({ username, displayName, email, password });
      const token = signToken({ userId: user.id });
      return res.status(201).json({ user, token });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return res.status(409).json({
          error: 'CONFLICT',
          message: 'Username or email already exists'
        });
      }
      throw err;
    }
  });

  router.post('/auth/login', (req, res) => {
    const { identifier, password } = req.body || {};
    if (!identifier || !password) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'identifier and password are required'
      });
    }
    const authRow = store.getUserAuthByIdentifier(identifier);
    if (!authRow || !verifyPassword(password, authRow.password_hash)) {
      return res.status(401).json({
        error: 'INVALID_CREDENTIALS',
        message: 'Invalid username/email or password'
      });
    }
    const user = store.getUserById(authRow.id);
    const token = signToken({ userId: user.id });
    return res.json({ user, token });
  });

  router.get('/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  router.get('/users/search', requireAuth, (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const all = store.listUsers();
    const filtered = q
      ? all.filter(
          (u) =>
            u.username.includes(q) ||
            u.displayName.toLowerCase().includes(q) ||
            u.email.includes(q)
        )
      : all;
    res.json({ users: filtered.slice(0, 20) });
  });

  // --- Documents ---
  router.get('/documents', requireAuth, (req, res) => {
    const documents = store.listDocumentsForUser(req.user.id);
    res.json({ documents });
  });

  router.post('/documents', requireAuth, (req, res) => {
    const { title, content = '', linkAccess = 'none' } = req.body || {};
    if (!title || !String(title).trim()) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Document title is required'
      });
    }
    if (!VALID_LINK_ACCESS.has(linkAccess)) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Invalid linkAccess value'
      });
    }
    const doc = store.createDocument({
      title,
      content: String(content),
      ownerId: req.user.id,
      linkAccess
    });
    res.status(201).json({ document: doc });
  });

  router.get('/documents/by-share/:shareToken', requireAuth, (req, res) => {
    const doc = store.getDocumentByShareToken(req.params.shareToken);
    if (!doc) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Invalid share link' });
    }
    const role = store.getUserRoleForDocument(doc.id, req.user.id, req.params.shareToken);
    if (!role) {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Link sharing is disabled for this document and you are not invited'
      });
    }
    res.json({
      documentId: doc.id,
      title: doc.title,
      role,
      shareToken: req.params.shareToken
    });
  });

  router.get('/documents/:id', requireAuth, (req, res) => {
    const ctx = resolveDocAccess(req, res, ROLES.VIEWER);
    if (!ctx) return;

    const permissions = store.listDocumentPermissions(ctx.doc.id);
    const comments = store.listComments(ctx.doc.id);
    const docOut = { ...ctx.doc };
    if (ctx.role !== ROLES.OWNER) {
      delete docOut.shareToken;
    }

    res.json({
      document: docOut,
      role: ctx.role,
      permissions,
      comments
    });
  });

  router.patch('/documents/:id', requireAuth, (req, res) => {
    const { title, linkAccess, rotateShareToken } = req.body || {};
    const required =
      linkAccess !== undefined || rotateShareToken ? ROLES.OWNER : ROLES.EDITOR;
    const ctx = resolveDocAccess(req, res, required);
    if (!ctx) return;

    if (linkAccess !== undefined && !VALID_LINK_ACCESS.has(linkAccess)) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid linkAccess' });
    }

    const updated = store.updateDocumentMeta(ctx.doc.id, {
      title,
      linkAccess,
      rotateShareToken: Boolean(rotateShareToken)
    });

    realtime.emitDocBroadcast(ctx.doc.id, 'doc:meta_updated', {
      docId: updated.id,
      title: updated.title,
      linkAccess: updated.linkAccess,
      updatedAt: updated.updatedAt
    });

    const out = { ...updated };
    if (ctx.role !== ROLES.OWNER) delete out.shareToken;
    res.json({ document: out });
  });

  router.delete('/documents/:id', requireAuth, (req, res) => {
    const ctx = resolveDocAccess(req, res, ROLES.OWNER);
    if (!ctx) return;

    const members = store.listDocumentPermissions(ctx.doc.id);
    store.deleteDocument(ctx.doc.id);

    realtime.emitDocBroadcast(ctx.doc.id, 'doc:deleted', { docId: ctx.doc.id });
    for (const m of members) {
      if (m.userId !== req.user.id) {
        pushNotification({
          userId: m.userId,
          type: 'revoke',
          title: 'Document deleted',
          message: `${req.user.displayName} deleted "${ctx.doc.title}".`,
          docId: null,
          actorId: req.user.id
        });
      }
    }

    res.json({ ok: true });
  });

  // --- Revision History & Time-Travel Restore ---
  router.get('/documents/:id/history', requireAuth, (req, res) => {
    const ctx = resolveDocAccess(req, res, ROLES.VIEWER);
    if (!ctx) return;

    if (req.query.revision !== undefined) {
      const targetRev = Number(req.query.revision);
      try {
        const content = otService.getContentAtRevision(ctx.doc.id, targetRev);
        return res.json({ docId: ctx.doc.id, revision: targetRev, content });
      } catch (err) {
        return res.status(400).json({ error: err.code || 'INVALID_REVISION', message: err.message });
      }
    }

    const history = store.listDocumentHistory(ctx.doc.id, 60);
    res.json({
      docId: ctx.doc.id,
      currentRevision: ctx.doc.revision,
      history
    });
  });

  router.post('/documents/:id/restore', requireAuth, (req, res) => {
    const ctx = resolveDocAccess(req, res, ROLES.EDITOR);
    if (!ctx) return;

    const targetRevision = Number(req.body?.targetRevision);
    try {
      const result = otService.restoreRevision({
        docId: ctx.doc.id,
        targetRevision,
        authorId: req.user.id
      });

      if (!result.noop) {
        realtime.emitDocBroadcast(ctx.doc.id, 'doc:op', {
          docId: ctx.doc.id,
          revision: result.revision,
          op: result.op,
          clientOpId: null,
          author: {
            id: req.user.id,
            username: req.user.username,
            displayName: req.user.displayName,
            avatarColor: req.user.avatarColor
          },
          restoredFromRevision: targetRevision,
          createdAt: result.createdAt
        });

        const perms = store.listDocumentPermissions(ctx.doc.id);
        for (const p of perms) {
          if (p.userId !== req.user.id) {
            pushNotification({
              userId: p.userId,
              type: 'restore',
              title: 'Document revision restored',
              message: `${req.user.displayName} restored "${ctx.doc.title}" to revision #${targetRevision}.`,
              docId: ctx.doc.id,
              actorId: req.user.id
            });
          }
        }
      }

      return res.json({
        ok: true,
        revision: result.revision,
        noop: result.noop,
        content: result.content
      });
    } catch (err) {
      return res.status(400).json({ error: err.code || 'RESTORE_ERROR', message: err.message });
    }
  });

  // --- Permissions & Sharing ---
  router.get('/documents/:id/permissions', requireAuth, (req, res) => {
    const ctx = resolveDocAccess(req, res, ROLES.VIEWER);
    if (!ctx) return;
    res.json({ permissions: store.listDocumentPermissions(ctx.doc.id) });
  });

  router.put('/documents/:id/permissions', requireAuth, async (req, res) => {
    const ctx = resolveDocAccess(req, res, ROLES.OWNER);
    if (!ctx) return;

    const { identifier, userId, role } = req.body || {};
    if (!VALID_ASSIGNABLE_ROLES.has(role)) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'role must be editor, commenter, or viewer'
      });
    }

    let targetUser = null;
    if (userId) {
      targetUser = store.getUserById(userId);
    } else if (identifier) {
      const row = store.getUserAuthByIdentifier(identifier);
      targetUser = row ? store.getUserById(row.id) : null;
    }

    if (!targetUser) {
      return res.status(404).json({
        error: 'USER_NOT_FOUND',
        message: 'No user found with that username or email'
      });
    }
    if (targetUser.id === ctx.doc.ownerId) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Cannot change the owner role'
      });
    }

    const existingRole = store.getUserRoleForDocument(ctx.doc.id, targetUser.id);
    const permissions = store.setDocumentPermission({
      docId: ctx.doc.id,
      userId: targetUser.id,
      role,
      grantedBy: req.user.id
    });

    await realtime.syncUserRoomAccess(ctx.doc.id, targetUser.id, role);

    pushNotification({
      userId: targetUser.id,
      type: existingRole ? 'role_change' : 'share',
      title: existingRole ? 'Permission updated' : 'Document shared with you',
      message: existingRole
        ? `${req.user.displayName} changed your role on "${ctx.doc.title}" to ${role}.`
        : `${req.user.displayName} shared "${ctx.doc.title}" with you as ${role}.`,
      docId: ctx.doc.id,
      actorId: req.user.id
    });

    res.json({ permissions });
  });

  router.delete('/documents/:id/permissions/:userId', requireAuth, async (req, res) => {
    const ctx = resolveDocAccess(req, res, ROLES.OWNER);
    if (!ctx) return;

    const targetUserId = req.params.userId;
    if (targetUserId === ctx.doc.ownerId) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Cannot remove document owner'
      });
    }

    const removed = store.removeDocumentPermission(ctx.doc.id, targetUserId);
    if (!removed) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Collaborator not found' });
    }

    await realtime.syncUserRoomAccess(ctx.doc.id, targetUserId, null);

    pushNotification({
      userId: targetUserId,
      type: 'revoke',
      title: 'Access revoked',
      message: `${req.user.displayName} removed your access to "${ctx.doc.title}".`,
      docId: null,
      actorId: req.user.id
    });

    res.json({ permissions: store.listDocumentPermissions(ctx.doc.id) });
  });

  // --- Comments & @Mentions ---
  router.post('/documents/:id/comments', requireAuth, (req, res) => {
    const ctx = resolveDocAccess(req, res, ROLES.COMMENTER);
    if (!ctx) return;

    const { body, anchorLine = null } = req.body || {};
    if (!body || !String(body).trim()) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Comment body is required'
      });
    }

    const comment = store.addComment({
      docId: ctx.doc.id,
      authorId: req.user.id,
      body: String(body),
      anchorLine: Number.isInteger(anchorLine) ? anchorLine : null
    });

    realtime.emitDocBroadcast(ctx.doc.id, 'doc:comment_added', {
      docId: ctx.doc.id,
      comment
    });

    // Detect @username mentions and notify mentioned users + document collaborators
    const mentionMatches = new Set(
      Array.from(String(body).matchAll(/@([a-zA-Z0-9_-]{3,24})/g)).map((m) =>
        m[1].toLowerCase()
      )
    );

    const notifiedUsers = new Set([req.user.id]);
    for (const username of mentionMatches) {
      const row = store.getUserAuthByIdentifier(username);
      if (row && !notifiedUsers.has(row.id)) {
        const mentionedRole = store.getUserRoleForDocument(ctx.doc.id, row.id);
        if (mentionedRole) {
          notifiedUsers.add(row.id);
          pushNotification({
            userId: row.id,
            type: 'mention',
            title: `${req.user.displayName} mentioned you`,
            message: `In "${ctx.doc.title}": ${comment.body.slice(0, 120)}`,
            docId: ctx.doc.id,
            actorId: req.user.id
          });
        }
      }
    }

    // Notify document owner (and editors) about new comments if not already notified
    const perms = store.listDocumentPermissions(ctx.doc.id);
    for (const p of perms) {
      if (!notifiedUsers.has(p.userId) && hasRoleAtLeast(p.role, ROLES.EDITOR)) {
        notifiedUsers.add(p.userId);
        pushNotification({
          userId: p.userId,
          type: 'comment',
          title: `New comment on "${ctx.doc.title}"`,
          message: `${req.user.displayName}: ${comment.body.slice(0, 120)}`,
          docId: ctx.doc.id,
          actorId: req.user.id
        });
      }
    }

    res.status(201).json({ comment });
  });

  router.patch('/documents/:id/comments/:commentId', requireAuth, (req, res) => {
    const ctx = resolveDocAccess(req, res, ROLES.COMMENTER);
    if (!ctx) return;

    const resolved = Boolean(req.body?.resolved);
    const updated = store.setCommentResolved(ctx.doc.id, req.params.commentId, resolved);
    if (!updated) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Comment not found' });
    }

    realtime.emitDocBroadcast(ctx.doc.id, 'doc:comment_updated', {
      docId: ctx.doc.id,
      comment: updated
    });

    res.json({ comment: updated });
  });

  // --- Notifications ---
  router.get('/notifications', requireAuth, (req, res) => {
    const notifications = store.listNotifications(req.user.id);
    const unreadCount = notifications.filter((n) => !n.isRead).length;
    res.json({ notifications, unreadCount });
  });

  router.post('/notifications/:id/read', requireAuth, (req, res) => {
    store.markNotificationRead(req.user.id, req.params.id);
    res.json({ ok: true });
  });

  router.post('/notifications/read-all', requireAuth, (req, res) => {
    store.markAllNotificationsRead(req.user.id);
    res.json({ ok: true });
  });

  return router;
}
