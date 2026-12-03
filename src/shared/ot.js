/**
 * Isomorphic Operational Transformation (OT) Engine & 3-State Client Protocol
 *
 * Canonical operation format: Array of components:
 *   - { retain: number }   (n > 0)
 *   - { insert: string }   (s.length > 0)
 *   - { delete: number }   (n > 0)
 *
 * Canonical ordering rule: adjacent insert & delete are ordered insert-before-delete.
 * Tie-breaking rule in transform(leftOp, rightOp): leftOp inserts precede rightOp inserts.
 * Server always passes (serverOp, clientOp) and clients pass (remoteOp, localOp) so
 * every node converges to the exact same document state (TP1).
 */

export function isRetain(c) {
  return c != null && typeof c.retain === 'number';
}

export function isInsert(c) {
  return c != null && typeof c.insert === 'string';
}

export function isDelete(c) {
  return c != null && typeof c.delete === 'number';
}

export function componentLength(c) {
  if (isRetain(c)) return c.retain;
  if (isInsert(c)) return c.insert.length;
  if (isDelete(c)) return c.delete;
  throw new Error(`Invalid OT component: ${JSON.stringify(c)}`);
}

/**
 * Normalizes an operation into canonical form:
 * - Drops zero-length components
 * - Merges consecutive retain/insert/delete components
 * - Orders adjacent delete+insert as insert+delete
 */
export function normalizeOp(ops) {
  const out = [];
  for (const raw of ops) {
    if (isRetain(raw)) {
      if (raw.retain <= 0) continue;
      const last = out[out.length - 1];
      if (last && isRetain(last)) {
        last.retain += raw.retain;
      } else {
        out.push({ retain: raw.retain });
      }
    } else if (isInsert(raw)) {
      if (raw.insert.length === 0) continue;
      const last = out[out.length - 1];
      const prev = out[out.length - 2];
      if (last && isInsert(last)) {
        last.insert += raw.insert;
      } else if (last && isDelete(last)) {
        // Keep insert before delete for canonical uniqueness
        if (prev && isInsert(prev)) {
          prev.insert += raw.insert;
        } else {
          out.splice(out.length - 1, 0, { insert: raw.insert });
        }
      } else {
        out.push({ insert: raw.insert });
      }
    } else if (isDelete(raw)) {
      if (raw.delete <= 0) continue;
      const last = out[out.length - 1];
      if (last && isDelete(last)) {
        last.delete += raw.delete;
      } else {
        out.push({ delete: raw.delete });
      }
    } else {
      throw new Error(`Invalid OT component: ${JSON.stringify(raw)}`);
    }
  }
  return out;
}

export function isNoop(op) {
  for (const c of op) {
    if (isInsert(c) || isDelete(c)) return false;
  }
  return true;
}

export function baseLength(op) {
  let len = 0;
  for (const c of op) {
    if (isRetain(c)) len += c.retain;
    else if (isDelete(c)) len += c.delete;
  }
  return len;
}

export function targetLength(op) {
  let len = 0;
  for (const c of op) {
    if (isRetain(c)) len += c.retain;
    else if (isInsert(c)) len += c.insert.length;
  }
  return len;
}

export function validateOp(op) {
  if (!Array.isArray(op)) {
    throw new Error('Operation must be an array');
  }
  for (const c of op) {
    if (isRetain(c)) {
      if (!Number.isInteger(c.retain) || c.retain <= 0) {
        throw new Error(`Invalid retain component: ${JSON.stringify(c)}`);
      }
    } else if (isInsert(c)) {
      if (c.insert.length === 0) {
        throw new Error('Insert component must be non-empty');
      }
    } else if (isDelete(c)) {
      if (!Number.isInteger(c.delete) || c.delete <= 0) {
        throw new Error(`Invalid delete component: ${JSON.stringify(c)}`);
      }
    } else {
      throw new Error(`Unknown OT component: ${JSON.stringify(c)}`);
    }
  }
  return normalizeOp(op);
}

/**
 * Applies a canonical or valid operation to a document string.
 */
export function applyOp(doc, op) {
  const expected = baseLength(op);
  if (doc.length !== expected) {
    throw new Error(
      `OT applyOp length mismatch: doc.length=${doc.length}, op.baseLength=${expected}`
    );
  }
  let idx = 0;
  const parts = [];
  for (const c of op) {
    if (isRetain(c)) {
      parts.push(doc.slice(idx, idx + c.retain));
      idx += c.retain;
    } else if (isInsert(c)) {
      parts.push(c.insert);
    } else if (isDelete(c)) {
      idx += c.delete;
    }
  }
  return parts.join('');
}

/**
 * Computes the inverse of `op` relative to the original `doc` (for undo / restore).
 */
export function invertOp(op, doc) {
  let idx = 0;
  const inv = [];
  for (const c of op) {
    if (isRetain(c)) {
      inv.push({ retain: c.retain });
      idx += c.retain;
    } else if (isInsert(c)) {
      inv.push({ delete: c.insert.length });
    } else if (isDelete(c)) {
      inv.push({ insert: doc.slice(idx, idx + c.delete) });
      idx += c.delete;
    }
  }
  return normalizeOp(inv);
}

/**
 * Composes two sequential operations: apply(apply(doc, opA), opB) === apply(doc, compose(opA, opB)).
 */
export function compose(opA, opB) {
  if (targetLength(opA) !== baseLength(opB)) {
    throw new Error(
      `OT compose length mismatch: target(A)=${targetLength(opA)}, base(B)=${baseLength(opB)}`
    );
  }
  const out = [];
  let iA = 0;
  let iB = 0;
  let offA = 0;
  let offB = 0;

  while (iA < opA.length || iB < opB.length) {
    const cA = iA < opA.length ? opA[iA] : null;
    const cB = iB < opB.length ? opB[iB] : null;

    if (cA && isDelete(cA)) {
      const rem = cA.delete - offA;
      out.push({ delete: rem });
      iA++;
      offA = 0;
      continue;
    }

    if (cB && isInsert(cB)) {
      const rem = cB.insert.slice(offB);
      out.push({ insert: rem });
      iB++;
      offB = 0;
      continue;
    }

    if (!cA || !cB) {
      throw new Error('OT compose invariant broken: unexpected end of operation');
    }

    const remA = componentLength(cA) - offA;
    const remB = componentLength(cB) - offB;
    const take = Math.min(remA, remB);

    if (isRetain(cA) && isRetain(cB)) {
      out.push({ retain: take });
    } else if (isInsert(cA) && isRetain(cB)) {
      out.push({ insert: cA.insert.slice(offA, offA + take) });
    } else if (isInsert(cA) && isDelete(cB)) {
      // Insert in A cancelled out by delete in B
    } else if (isRetain(cA) && isDelete(cB)) {
      out.push({ delete: take });
    }

    if (remA === take) {
      iA++;
      offA = 0;
    } else {
      offA += take;
    }

    if (remB === take) {
      iB++;
      offB = 0;
    } else {
      offB += take;
    }
  }

  return normalizeOp(out);
}

/**
 * Operational Transformation (TP1):
 * Given two concurrent operations on the same base document:
 *   leftOp (wins insert tie-breaks) and rightOp,
 * returns [leftPrime, rightPrime] such that:
 *   apply(apply(doc, leftOp), rightPrime) === apply(apply(doc, rightOp), leftPrime)
 */
export function transform(leftOp, rightOp) {
  if (baseLength(leftOp) !== baseLength(rightOp)) {
    throw new Error(
      `OT transform baseLength mismatch: left=${baseLength(leftOp)}, right=${baseLength(rightOp)}`
    );
  }

  const leftPrime = [];
  const rightPrime = [];
  let iL = 0;
  let iR = 0;
  let offL = 0;
  let offR = 0;

  while (iL < leftOp.length || iR < rightOp.length) {
    const cL = iL < leftOp.length ? leftOp[iL] : null;
    const cR = iR < rightOp.length ? rightOp[iR] : null;

    // Left insert goes first (tie-breaker)
    if (cL && isInsert(cL)) {
      const rem = cL.insert.slice(offL);
      leftPrime.push({ insert: rem });
      rightPrime.push({ retain: rem.length });
      iL++;
      offL = 0;
      continue;
    }

    if (cR && isInsert(cR)) {
      const rem = cR.insert.slice(offR);
      leftPrime.push({ retain: rem.length });
      rightPrime.push({ insert: rem });
      iR++;
      offR = 0;
      continue;
    }

    if (!cL || !cR) {
      throw new Error('OT transform invariant broken: unexpected end of operation');
    }

    const remL = componentLength(cL) - offL;
    const remR = componentLength(cR) - offR;
    const take = Math.min(remL, remR);

    if (isRetain(cL) && isRetain(cR)) {
      leftPrime.push({ retain: take });
      rightPrime.push({ retain: take });
    } else if (isDelete(cL) && isDelete(cR)) {
      // Both deleted the same characters; neither prime deletes them again
    } else if (isDelete(cL) && isRetain(cR)) {
      leftPrime.push({ delete: take });
    } else if (isRetain(cL) && isDelete(cR)) {
      rightPrime.push({ delete: take });
    }

    if (remL === take) {
      iL++;
      offL = 0;
    } else {
      offL += take;
    }

    if (remR === take) {
      iR++;
      offR = 0;
    } else {
      offR += take;
    }
  }

  return [normalizeOp(leftPrime), normalizeOp(rightPrime)];
}

/**
 * Transforms a single cursor index through an operation.
 * When `isOwnOp` is true, an insert exactly at `pos` pushes the cursor after the inserted text.
 * When `isOwnOp` is false (remote op), an insert exactly at `pos` leaves the cursor before it.
 */
export function transformIndex(pos, op, isOwnOp = false) {
  let oldIdx = 0;
  let newIdx = 0;

  for (const c of op) {
    if (isRetain(c)) {
      if (pos < oldIdx + c.retain) {
        return newIdx + (pos - oldIdx);
      }
      oldIdx += c.retain;
      newIdx += c.retain;
    } else if (isInsert(c)) {
      if (oldIdx < pos || (oldIdx === pos && isOwnOp)) {
        newIdx += c.insert.length;
      }
    } else if (isDelete(c)) {
      if (pos <= oldIdx) {
        return newIdx;
      }
      if (pos <= oldIdx + c.delete) {
        return newIdx;
      }
      oldIdx += c.delete;
    }
  }

  return newIdx;
}

export function transformSelection(selection, op, isOwnOp = false) {
  if (!selection) return null;
  return {
    start: transformIndex(selection.start, op, isOwnOp),
    end: transformIndex(selection.end, op, isOwnOp)
  };
}

/**
 * Computes a minimal canonical OT operation transforming `oldText` into `newText`,
 * optionally using `selectionEndAfterEdit` to disambiguate identical character runs.
 */
export function diffToOp(oldText, newText, selectionEndAfterEdit = null) {
  if (oldText === newText) return [];

  const oldLen = oldText.length;
  const newLen = newText.length;

  let prefixLimit = Math.min(oldLen, newLen);
  if (typeof selectionEndAfterEdit === 'number' && selectionEndAfterEdit >= 0) {
    if (newLen > oldLen) {
      const delta = newLen - oldLen;
      prefixLimit = Math.min(prefixLimit, Math.max(0, selectionEndAfterEdit - delta));
    } else {
      prefixLimit = Math.min(prefixLimit, selectionEndAfterEdit);
    }
  }

  let prefix = 0;
  while (prefix < prefixLimit && oldText[prefix] === newText[prefix]) {
    prefix++;
  }

  let suffix = 0;
  const maxSuffix = Math.min(oldLen - prefix, newLen - prefix);
  while (
    suffix < maxSuffix &&
    oldText[oldLen - 1 - suffix] === newText[newLen - 1 - suffix]
  ) {
    suffix++;
  }

  const deleted = oldLen - prefix - suffix;
  const inserted = newText.slice(prefix, newLen - suffix);

  const raw = [];
  if (prefix > 0) raw.push({ retain: prefix });
  if (inserted.length > 0) raw.push({ insert: inserted });
  if (deleted > 0) raw.push({ delete: deleted });
  if (suffix > 0) raw.push({ retain: suffix });
  return normalizeOp(raw);
}

/**
 * 3-State OT Client State Machine (Jupiter / Google Wave protocol):
 *   1. synchronized:      inflight === null && buffer === null
 *   2. awaitingConfirm:   inflight !== null && buffer === null
 *   3. awaitingWithBuffer: inflight !== null && buffer !== null
 */
export class OTClient {
  constructor(revision = 0) {
    this.revision = revision;
    this.inflight = null;
    this.buffer = null;
  }

  get stateName() {
    if (!this.inflight) return 'synchronized';
    if (!this.buffer) return 'awaitingConfirm';
    return 'awaitingWithBuffer';
  }

  hasPending() {
    return this.inflight !== null || this.buffer !== null;
  }

  /**
   * Call when the user performs a local edit.
   * Returns an op to emit immediately if channel is idle, or null if buffered.
   */
  applyLocal(op) {
    if (isNoop(op)) return null;
    if (!this.inflight) {
      this.inflight = op;
      return { revision: this.revision, op };
    }
    if (!this.buffer) {
      this.buffer = op;
      return null;
    }
    this.buffer = compose(this.buffer, op);
    return null;
  }

  /**
   * Call when the server acknowledges the inflight operation at `newRevision`.
   * Returns the next buffered operation to send, or null if now synchronized.
   */
  serverAck(newRevision) {
    if (!this.inflight) {
      this.revision = newRevision;
      return null;
    }
    this.revision = newRevision;
    if (!this.buffer) {
      this.inflight = null;
      return null;
    }
    this.inflight = this.buffer;
    this.buffer = null;
    return { revision: this.revision, op: this.inflight };
  }

  /**
   * Call when a remote operation arrives from the server at `newRevision`.
   * Returns the transformed remote operation to apply to the local document.
   */
  applyRemote(remoteOp, newRevision) {
    this.revision = newRevision;
    if (!this.inflight) {
      return remoteOp;
    }
    const [remote1, inflightPrime] = transform(remoteOp, this.inflight);
    this.inflight = inflightPrime;

    if (!this.buffer) {
      return remote1;
    }
    const [remote2, bufferPrime] = transform(remote1, this.buffer);
    this.buffer = bufferPrime;
    return remote2;
  }

  /**
   * Transforms a remote user's cursor/selection from server revision space
   * into the local client's current unacknowledged document space.
   */
  transformRemoteSelection(selection) {
    if (!selection) return null;
    let sel = selection;
    if (this.inflight) {
      sel = transformSelection(sel, this.inflight, false);
    }
    if (this.buffer) {
      sel = transformSelection(sel, this.buffer, false);
    }
    return sel;
  }

  reset(revision) {
    this.revision = revision;
    this.inflight = null;
    this.buffer = null;
  }
}
