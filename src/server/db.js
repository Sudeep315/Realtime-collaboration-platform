import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from './auth.js';

const AVATAR_COLORS = [
  '#6366f1',
  '#10b981',
  '#f59e0b',
  '#ec4899',
  '#06b6d4',
  '#8b5cf6',
  '#ef4444',
  '#14b8a6'
];

export const ROLES = {
  OWNER: 'owner',
  EDITOR: 'editor',
  COMMENTER: 'commenter',
  VIEWER: 'viewer'
};

export const ROLE_RANK = {
  viewer: 1,
  commenter: 2,
  editor: 3,
  owner: 4
};

export function hasRoleAtLeast(role, requiredRole) {
  return (ROLE_RANK[role] || 0) >= (ROLE_RANK[requiredRole] || 99);
}

export function createDatabase(dbPath = './data/rtcp.db') {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      avatar_color TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      initial_content TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 0,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      link_access TEXT NOT NULL DEFAULT 'none',
      share_token TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS document_permissions (
      doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (doc_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS document_revisions (
      doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      op_json TEXT NOT NULL,
      author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_op_id TEXT,
      snapshot TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (doc_id, revision)
    );

    CREATE INDEX IF NOT EXISTS idx_revisions_client_op
      ON document_revisions(doc_id, author_id, client_op_id);

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      anchor_line INTEGER,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      doc_id TEXT,
      actor_id TEXT,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_user
      ON notifications(user_id, is_read, created_at DESC);
  `);

  const nowIso = () => new Date().toISOString();

  function pickColor(seed) {
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
      hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    }
    return AVATAR_COLORS[hash % AVATAR_COLORS.length];
  }

  function sanitizeUser(row) {
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      email: row.email,
      avatarColor: row.avatar_color,
      createdAt: row.created_at
    };
  }

  // --- Users ---
  function createUser({ username, displayName, email, password }) {
    const cleanUser = String(username).trim().toLowerCase();
    const cleanEmail = String(email).trim().toLowerCase();
    const id = `usr_${crypto.randomUUID().slice(0, 12)}`;
    const createdAt = nowIso();
    const color = pickColor(cleanUser);
    const passwordHash = hashPassword(password);

    db.prepare(`
      INSERT INTO users (id, username, display_name, email, password_hash, avatar_color, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, cleanUser, displayName.trim(), cleanEmail, passwordHash, color, createdAt);

    return getUserById(id);
  }

  function getUserById(id) {
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    return sanitizeUser(row);
  }

  function getUserAuthByIdentifier(identifier) {
    const key = String(identifier).trim().toLowerCase();
    return db
      .prepare('SELECT * FROM users WHERE username = ? OR email = ?')
      .get(key, key);
  }

  function listUsers() {
    return db
      .prepare('SELECT * FROM users ORDER BY username ASC')
      .all()
      .map(sanitizeUser);
  }

  // --- Documents & Permissions ---
  function createDocument({ title, content = '', ownerId, linkAccess = 'none' }) {
    const id = `doc_${crypto.randomUUID().slice(0, 12)}`;
    const shareToken = crypto.randomBytes(12).toString('hex');
    const ts = nowIso();

    db.prepare(`
      INSERT INTO documents (id, title, initial_content, content, revision, owner_id, link_access, share_token, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
    `).run(id, title.trim(), content, content, ownerId, linkAccess, shareToken, ts, ts);

    db.prepare(`
      INSERT INTO document_permissions (doc_id, user_id, role, granted_by, created_at)
      VALUES (?, ?, 'owner', ?, ?)
    `).run(id, ownerId, ownerId, ts);

    return getDocumentById(id);
  }

  function getDocumentById(docId) {
    const row = db
      .prepare(
        `SELECT d.*, u.username AS owner_username, u.display_name AS owner_display_name
         FROM documents d
         JOIN users u ON u.id = d.owner_id
         WHERE d.id = ?`
      )
      .get(docId);
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      initialContent: row.initial_content,
      content: row.content,
      revision: row.revision,
      ownerId: row.owner_id,
      ownerUsername: row.owner_username,
      ownerDisplayName: row.owner_display_name,
      linkAccess: row.link_access,
      shareToken: row.share_token,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function getDocumentByShareToken(shareToken) {
    const row = db
      .prepare('SELECT id FROM documents WHERE share_token = ?')
      .get(shareToken);
    return row ? getDocumentById(row.id) : null;
  }

  function getUserRoleForDocument(docId, userId, shareToken = null) {
    const doc = db.prepare('SELECT owner_id, link_access, share_token FROM documents WHERE id = ?').get(docId);
    if (!doc) return null;
    if (doc.owner_id === userId) return ROLES.OWNER;

    const perm = db
      .prepare('SELECT role FROM document_permissions WHERE doc_id = ? AND user_id = ?')
      .get(docId, userId);

    const explicitRole = perm ? perm.role : null;
    let linkRole = null;
    if (doc.link_access !== 'none' && (!shareToken || shareToken === doc.share_token)) {
      // If link_access is enabled, any signed-in user opening via link (or already invited) gets at least link_access
      if (shareToken === doc.share_token) {
        linkRole = doc.link_access;
      }
    }

    if (explicitRole && linkRole) {
      return ROLE_RANK[explicitRole] >= ROLE_RANK[linkRole] ? explicitRole : linkRole;
    }
    return explicitRole || linkRole;
  }

  function listDocumentsForUser(userId) {
    const rows = db
      .prepare(
        `SELECT d.id, d.title, d.revision, d.owner_id, d.link_access, d.share_token,
                d.created_at, d.updated_at,
                u.username AS owner_username, u.display_name AS owner_display_name,
                dp.role AS my_role,
                (SELECT COUNT(*) FROM document_permissions p2 WHERE p2.doc_id = d.id) AS member_count,
                (SELECT COUNT(*) FROM comments c WHERE c.doc_id = d.id AND c.resolved = 0) AS open_comments
         FROM documents d
         JOIN document_permissions dp ON dp.doc_id = d.id AND dp.user_id = ?
         JOIN users u ON u.id = d.owner_id
         ORDER BY d.updated_at DESC`
      )
      .all(userId);

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      revision: r.revision,
      ownerId: r.owner_id,
      ownerUsername: r.owner_username,
      ownerDisplayName: r.owner_display_name,
      linkAccess: r.link_access,
      shareToken: r.share_token,
      myRole: r.my_role,
      memberCount: r.member_count,
      openComments: r.open_comments,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  function updateDocumentMeta(docId, { title, linkAccess, rotateShareToken }) {
    const doc = getDocumentById(docId);
    if (!doc) return null;
    const nextTitle = title !== undefined ? String(title).trim() || doc.title : doc.title;
    const nextLink = linkAccess !== undefined ? linkAccess : doc.linkAccess;
    const nextToken = rotateShareToken
      ? crypto.randomBytes(12).toString('hex')
      : doc.shareToken;
    const ts = nowIso();

    db.prepare(
      `UPDATE documents
       SET title = ?, link_access = ?, share_token = ?, updated_at = ?
       WHERE id = ?`
    ).run(nextTitle, nextLink, nextToken, ts, docId);

    return getDocumentById(docId);
  }

  function deleteDocument(docId) {
    const info = db.prepare('DELETE FROM documents WHERE id = ?').run(docId);
    return info.changes > 0;
  }

  function listDocumentPermissions(docId) {
    return db
      .prepare(
        `SELECT dp.doc_id, dp.user_id, dp.role, dp.granted_by, dp.created_at,
                u.username, u.display_name, u.email, u.avatar_color
         FROM document_permissions dp
         JOIN users u ON u.id = dp.user_id
         WHERE dp.doc_id = ?
         ORDER BY CASE dp.role
           WHEN 'owner' THEN 1
           WHEN 'editor' THEN 2
           WHEN 'commenter' THEN 3
           ELSE 4
         END, u.username ASC`
      )
      .all(docId)
      .map((r) => ({
        docId: r.doc_id,
        userId: r.user_id,
        role: r.role,
        grantedBy: r.granted_by,
        createdAt: r.created_at,
        username: r.username,
        displayName: r.display_name,
        email: r.email,
        avatarColor: r.avatar_color
      }));
  }

  function setDocumentPermission({ docId, userId, role, grantedBy }) {
    const ts = nowIso();
    db.prepare(
      `INSERT INTO document_permissions (doc_id, user_id, role, granted_by, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(doc_id, user_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by`
    ).run(docId, userId, role, grantedBy, ts);
    return listDocumentPermissions(docId);
  }

  function removeDocumentPermission(docId, userId) {
    const info = db
      .prepare("DELETE FROM document_permissions WHERE doc_id = ? AND user_id = ? AND role != 'owner'")
      .run(docId, userId);
    return info.changes > 0;
  }

  // --- OT Revisions ---
  function findRevisionByClientOp(docId, authorId, clientOpId) {
    if (!clientOpId) return null;
    const row = db
      .prepare(
        `SELECT revision, op_json, created_at
         FROM document_revisions
         WHERE doc_id = ? AND author_id = ? AND client_op_id = ?`
      )
      .get(docId, authorId, clientOpId);
    if (!row) return null;
    return {
      revision: row.revision,
      op: JSON.parse(row.op_json),
      createdAt: row.created_at
    };
  }

  function getRevisionsSince(docId, afterRevision) {
    return db
      .prepare(
        `SELECT r.revision, r.op_json, r.author_id, r.client_op_id, r.created_at,
                u.username, u.display_name, u.avatar_color
         FROM document_revisions r
         JOIN users u ON u.id = r.author_id
         WHERE r.doc_id = ? AND r.revision > ?
         ORDER BY r.revision ASC`
      )
      .all(docId, afterRevision)
      .map((r) => ({
        revision: r.revision,
        op: JSON.parse(r.op_json),
        authorId: r.author_id,
        authorUsername: r.username,
        authorDisplayName: r.display_name,
        authorColor: r.avatar_color,
        clientOpId: r.client_op_id,
        createdAt: r.created_at
      }));
  }

  function listDocumentHistory(docId, limit = 50) {
    return db
      .prepare(
        `SELECT r.revision, r.op_json, r.author_id, r.snapshot, r.created_at,
                u.username, u.display_name, u.avatar_color
         FROM document_revisions r
         JOIN users u ON u.id = r.author_id
         WHERE r.doc_id = ?
         ORDER BY r.revision DESC
         LIMIT ?`
      )
      .all(docId, limit)
      .map((r) => ({
        revision: r.revision,
        op: JSON.parse(r.op_json),
        authorId: r.author_id,
        authorUsername: r.username,
        authorDisplayName: r.display_name,
        authorColor: r.avatar_color,
        hasSnapshot: r.snapshot !== null,
        snapshot: r.snapshot,
        createdAt: r.created_at
      }));
  }

  function commitRevision({ docId, nextContent, nextRevision, op, authorId, clientOpId }) {
    const ts = nowIso();
    const saveSnapshot = nextRevision % 10 === 0 || nextRevision === 1 ? nextContent : null;

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE documents
         SET content = ?, revision = ?, updated_at = ?
         WHERE id = ? AND revision = ?`
      ).run(nextContent, nextRevision, ts, docId, nextRevision - 1);

      db.prepare(
        `INSERT INTO document_revisions (doc_id, revision, op_json, author_id, client_op_id, snapshot, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(docId, nextRevision, JSON.stringify(op), authorId, clientOpId || null, saveSnapshot, ts);

      db.exec('COMMIT');
      return { revision: nextRevision, createdAt: ts };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Comments ---
  function listComments(docId) {
    return db
      .prepare(
        `SELECT c.*, u.username, u.display_name, u.avatar_color
         FROM comments c
         JOIN users u ON u.id = c.author_id
         WHERE c.doc_id = ?
         ORDER BY c.created_at ASC`
      )
      .all(docId)
      .map((r) => ({
        id: r.id,
        docId: r.doc_id,
        authorId: r.author_id,
        authorUsername: r.username,
        authorDisplayName: r.display_name,
        authorColor: r.avatar_color,
        body: r.body,
        anchorLine: r.anchor_line,
        resolved: Boolean(r.resolved),
        createdAt: r.created_at
      }));
  }

  function addComment({ docId, authorId, body, anchorLine = null }) {
    const id = `cmt_${crypto.randomUUID().slice(0, 12)}`;
    const ts = nowIso();
    db.prepare(
      `INSERT INTO comments (id, doc_id, author_id, body, anchor_line, resolved, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`
    ).run(id, docId, authorId, body.trim(), anchorLine, ts);

    const row = db
      .prepare(
        `SELECT c.*, u.username, u.display_name, u.avatar_color
         FROM comments c
         JOIN users u ON u.id = c.author_id
         WHERE c.id = ?`
      )
      .get(id);

    return {
      id: row.id,
      docId: row.doc_id,
      authorId: row.author_id,
      authorUsername: row.username,
      authorDisplayName: row.display_name,
      authorColor: row.avatar_color,
      body: row.body,
      anchorLine: row.anchor_line,
      resolved: Boolean(row.resolved),
      createdAt: row.created_at
    };
  }

  function setCommentResolved(docId, commentId, resolved) {
    const info = db
      .prepare('UPDATE comments SET resolved = ? WHERE id = ? AND doc_id = ?')
      .run(resolved ? 1 : 0, commentId, docId);
    if (info.changes === 0) return null;
    const row = db
      .prepare(
        `SELECT c.*, u.username, u.display_name, u.avatar_color
         FROM comments c
         JOIN users u ON u.id = c.author_id
         WHERE c.id = ?`
      )
      .get(commentId);
    return {
      id: row.id,
      docId: row.doc_id,
      authorId: row.author_id,
      authorUsername: row.username,
      authorDisplayName: row.display_name,
      authorColor: row.avatar_color,
      body: row.body,
      anchorLine: row.anchor_line,
      resolved: Boolean(row.resolved),
      createdAt: row.created_at
    };
  }

  // --- Notifications ---
  function createNotification({ userId, type, title, message, docId = null, actorId = null }) {
    const id = `ntf_${crypto.randomUUID().slice(0, 12)}`;
    const ts = nowIso();
    db.prepare(
      `INSERT INTO notifications (id, user_id, type, title, message, doc_id, actor_id, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`
    ).run(id, userId, type, title, message, docId, actorId, ts);

    return {
      id,
      userId,
      type,
      title,
      message,
      docId,
      actorId,
      isRead: false,
      createdAt: ts
    };
  }

  function listNotifications(userId, limit = 40) {
    return db
      .prepare(
        `SELECT * FROM notifications
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(userId, limit)
      .map((r) => ({
        id: r.id,
        userId: r.user_id,
        type: r.type,
        title: r.title,
        message: r.message,
        docId: r.doc_id,
        actorId: r.actor_id,
        isRead: Boolean(r.is_read),
        createdAt: r.created_at
      }));
  }

  function markNotificationRead(userId, notificationId) {
    db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').run(
      notificationId,
      userId
    );
  }

  function markAllNotificationsRead(userId) {
    db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(userId);
  }

  // --- Seed Demo Data (idempotent) ---
  function seedDemoData() {
    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
    if (countRow.cnt > 0) return;

    const alice = createUser({
      username: 'alice',
      displayName: 'Alice Chen',
      email: 'alice@syncpulse.dev',
      password: 'password123'
    });
    const bob = createUser({
      username: 'bob',
      displayName: 'Bob Patel',
      email: 'bob@syncpulse.dev',
      password: 'password123'
    });
    const charlie = createUser({
      username: 'charlie',
      displayName: 'Charlie Vance',
      email: 'charlie@syncpulse.dev',
      password: 'password123'
    });

    const rfcDoc = createDocument({
      title: 'Architecture RFC: Real-Time OT Engine',
      ownerId: alice.id,
      linkAccess: 'viewer',
      content: `# SyncPulse Real-Time Collaboration RFC

## 1. Overview
SyncPulse enables multiple collaborators to edit shared technical documents concurrently with deterministic **Operational Transformation (OT)** over WebSockets.

## 2. Guarantees
- **Zero local input lag**: keystrokes apply immediately in the client buffer.
- **TP1 Convergence**: concurrent insertions and deletions transform identically across every connected peer.
- **Role-Based Access Control**: Owner, Editor, Commenter, and Viewer roles enforced at both HTTP and Socket.IO layers.
- **Connection Recovery**: missed revisions replay cleanly on reconnect.

## 3. Open Action Items
- [ ] Benchmark 50 concurrent editors on a single room
- [x] Verify cursor transformation during overlapping deletions
- [ ] Review @bob and @charlie feedback before v1.0 release
`
    });

    setDocumentPermission({
      docId: rfcDoc.id,
      userId: bob.id,
      role: ROLES.EDITOR,
      grantedBy: alice.id
    });
    setDocumentPermission({
      docId: rfcDoc.id,
      userId: charlie.id,
      role: ROLES.COMMENTER,
      grantedBy: alice.id
    });

    const checklistDoc = createDocument({
      title: 'Sprint 14 Release Checklist',
      ownerId: bob.id,
      linkAccess: 'none',
      content: `# Sprint 14 Release Checklist

## Pre-Flight Checks
1. Run full OT convergence fuzz suite (\`npm test\`)
2. Verify Socket.IO room isolation and RBAC enforcement
3. Test share-link permission downgrade & revocation

## Deployment Notes
- Mention @alice when staging smoke tests pass.
`
    });

    setDocumentPermission({
      docId: checklistDoc.id,
      userId: alice.id,
      role: ROLES.EDITOR,
      grantedBy: bob.id
    });

    addComment({
      docId: rfcDoc.id,
      authorId: bob.id,
      anchorLine: 11,
      body: 'TP1 tie-breaking puts server operations on the left — tested with simultaneous pastes and it converges cleanly.'
    });
    addComment({
      docId: rfcDoc.id,
      authorId: charlie.id,
      anchorLine: 15,
      body: '@alice Can we also highlight active collaborator selections inline in the editor?'
    });

    createNotification({
      userId: alice.id,
      type: 'mention',
      title: 'Charlie Vance mentioned you',
      message: 'In "Architecture RFC: Real-Time OT Engine": @alice Can we also highlight active collaborator selections inline?',
      docId: rfcDoc.id,
      actorId: charlie.id
    });
    createNotification({
      userId: bob.id,
      type: 'share',
      title: 'Document shared with you',
      message: 'Alice Chen invited you as Editor on "Architecture RFC: Real-Time OT Engine".',
      docId: rfcDoc.id,
      actorId: alice.id
    });
    createNotification({
      userId: charlie.id,
      type: 'share',
      title: 'Document shared with you',
      message: 'Alice Chen invited you as Commenter on "Architecture RFC: Real-Time OT Engine".',
      docId: rfcDoc.id,
      actorId: alice.id
    });
  }

  return {
    db,
    close: () => db.close(),
    seedDemoData,
    createUser,
    getUserById,
    getUserAuthByIdentifier,
    listUsers,
    createDocument,
    getDocumentById,
    getDocumentByShareToken,
    getUserRoleForDocument,
    listDocumentsForUser,
    updateDocumentMeta,
    deleteDocument,
    listDocumentPermissions,
    setDocumentPermission,
    removeDocumentPermission,
    findRevisionByClientOp,
    getRevisionsSince,
    listDocumentHistory,
    commitRevision,
    listComments,
    addComment,
    setCommentResolved,
    createNotification,
    listNotifications,
    markNotificationRead,
    markAllNotificationsRead
  };
}
