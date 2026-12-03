import {
  applyOp,
  diffToOp,
  isNoop,
  transform,
  validateOp
} from '../shared/ot.js';

export function createOtService(store) {
  /**
   * Applies an incoming client operation against `baseRevision`, transforming it
   * across any concurrent server revisions committed since `baseRevision`.
   */
  function applyClientOp({ docId, baseRevision, rawOp, authorId, clientOpId }) {
    const doc = store.getDocumentById(docId);
    if (!doc) {
      const err = new Error('Document not found');
      err.code = 'NOT_FOUND';
      throw err;
    }

    // Idempotent retry check: if this clientOpId was already committed, return original ack
    if (clientOpId) {
      const existing = store.findRevisionByClientOp(docId, authorId, clientOpId);
      if (existing) {
        return {
          duplicate: true,
          noop: false,
          revision: existing.revision,
          op: existing.op,
          createdAt: existing.createdAt
        };
      }
    }

    if (
      !Number.isInteger(baseRevision) ||
      baseRevision < 0 ||
      baseRevision > doc.revision
    ) {
      const err = new Error(
        `Invalid baseRevision ${baseRevision}; server is at ${doc.revision}`
      );
      err.code = 'INVALID_REVISION';
      throw err;
    }

    let op = validateOp(rawOp);

    if (baseRevision < doc.revision) {
      const missed = store.getRevisionsSince(docId, baseRevision);
      for (const serverRev of missed) {
        // Server operation always sits on the LEFT for deterministic TP1 tie-breaking
        [, op] = transform(serverRev.op, op);
      }
    }

    if (isNoop(op)) {
      return {
        duplicate: false,
        noop: true,
        revision: doc.revision,
        op: [],
        createdAt: new Date().toISOString()
      };
    }

    const nextContent = applyOp(doc.content, op);
    const nextRevision = doc.revision + 1;
    const committed = store.commitRevision({
      docId,
      nextContent,
      nextRevision,
      op,
      authorId,
      clientOpId
    });

    return {
      duplicate: false,
      noop: false,
      revision: committed.revision,
      op,
      createdAt: committed.createdAt
    };
  }

  /**
   * Reconstructs document text at any historical revision (0 .. currentRevision).
   */
  function getContentAtRevision(docId, targetRevision) {
    const doc = store.getDocumentById(docId);
    if (!doc) {
      const err = new Error('Document not found');
      err.code = 'NOT_FOUND';
      throw err;
    }
    if (
      !Number.isInteger(targetRevision) ||
      targetRevision < 0 ||
      targetRevision > doc.revision
    ) {
      const err = new Error(`Revision ${targetRevision} out of range [0..${doc.revision}]`);
      err.code = 'INVALID_REVISION';
      throw err;
    }
    if (targetRevision === 0) return doc.initialContent;
    if (targetRevision === doc.revision) return doc.content;

    const snapRow = store.db
      .prepare(
        `SELECT revision, snapshot
         FROM document_revisions
         WHERE doc_id = ? AND revision <= ? AND snapshot IS NOT NULL
         ORDER BY revision DESC
         LIMIT 1`
      )
      .get(docId, targetRevision);

    let startRev = 0;
    let text = doc.initialContent;
    if (snapRow) {
      startRev = snapRow.revision;
      text = snapRow.snapshot;
    }

    if (startRev === targetRevision) return text;

    const rows = store.db
      .prepare(
        `SELECT op_json
         FROM document_revisions
         WHERE doc_id = ? AND revision > ? AND revision <= ?
         ORDER BY revision ASC`
      )
      .all(docId, startRev, targetRevision);

    for (const r of rows) {
      text = applyOp(text, JSON.parse(r.op_json));
    }
    return text;
  }

  /**
   * Restores a document to `targetRevision` by computing a minimal OT diff from current content
   * and committing it as a new revision so all active collaborators stay synchronized.
   */
  function restoreRevision({ docId, targetRevision, authorId }) {
    const doc = store.getDocumentById(docId);
    if (!doc) {
      const err = new Error('Document not found');
      err.code = 'NOT_FOUND';
      throw err;
    }
    const targetText = getContentAtRevision(docId, targetRevision);
    const op = diffToOp(doc.content, targetText);
    if (isNoop(op)) {
      return {
        noop: true,
        revision: doc.revision,
        op: [],
        content: doc.content,
        createdAt: new Date().toISOString()
      };
    }

    const nextRevision = doc.revision + 1;
    const committed = store.commitRevision({
      docId,
      nextContent: targetText,
      nextRevision,
      op,
      authorId,
      clientOpId: null
    });

    return {
      noop: false,
      revision: committed.revision,
      op,
      content: targetText,
      createdAt: committed.createdAt
    };
  }

  return {
    applyClientOp,
    getContentAtRevision,
    restoreRevision
  };
}
