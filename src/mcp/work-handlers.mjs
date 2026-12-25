import path from 'node:path';
import { TaskSessionManager } from '../contracts/task-session.mjs';
import { PENDING_SESSION_OPS } from './work/entry-loader.mjs';
import { handleCatalog as handleCatalogImpl } from './work/catalog-handler.mjs';
import { handleSearch as handleSearchImpl } from './work/search-handler.mjs';
import { handleRead as handleReadImpl } from './work/read-handler.mjs';
import {
  commitDirectVerified,
  loadIntersectingPendingCaseEvents,
  loadVerifiedRaw,
  queryPendingEscalationsForId,
  recordMaintenanceAudit,
} from './work/remember-helpers.mjs';
import { handleRemember as handleRememberImpl } from './work/remember-handler.mjs';
import {
  handleFeedback as handleFeedbackImpl,
  handleOpenDashboard as handleOpenDashboardImpl,
  handleRetrievalFeedback as handleRetrievalFeedbackImpl,
  handleStatus as handleStatusImpl,
} from './work/feedback-status-handler.mjs';

export { PENDING_SESSION_OPS };

export class WorkHandlers {
  constructor({ root, stateDb, indexDb, writerBridge = null, host, runtimeDir } = {}) {
    this.root = path.resolve(root);
    this.stateDb = stateDb;
    this.indexDb = indexDb;
    this.writerBridge = writerBridge; // If present (main MCP thread), writes delegate to control-worker
    this.host = host;
    this.runtimeDir = runtimeDir;
    this.session = stateDb && !stateDb._isReadOnly ? new TaskSessionManager(stateDb) : null;
    this.readSession = stateDb ? new TaskSessionManager(stateDb) : null;
  }

  _bindRefSafe(taskId, info) {
    if (this.session) {
      return this.session.bindRef(taskId, info);
    }
    return null;
  }

  handleCatalog(args = {}) {
    return handleCatalogImpl(this, args);
  }

  handleSearch(args = {}) {
    return handleSearchImpl(this, args);
  }

  handleRead(args = {}) {
    return handleReadImpl(this, args);
  }

  _commitDirectVerified({ ops, requestIdPrefix, txKind = 'remember_direct' }) {
    return commitDirectVerified(this, { ops, requestIdPrefix, txKind });
  }

  _loadVerifiedRaw(id) {
    return loadVerifiedRaw(this, id);
  }

  _queryPendingEscalationsForId(id) {
    return queryPendingEscalationsForId(this, id);
  }

  _recordMaintenanceAudit({
    opId,
    requestId,
    directiveRef,
    actor = 'work_model_explicit',
    action,
    entryId,
    prevVersion = null,
    nextVersion = null,
    commitId = null,
    snapshotId = null,
    patchSummary = {},
    originalExpression = null,
    verificationStatus = 'pending_corpus_audit',
    sessionMeta = {},
    now = Date.now(),
  }) {
    return recordMaintenanceAudit(this, {
      opId,
      requestId,
      directiveRef,
      actor,
      action,
      entryId,
      prevVersion,
      nextVersion,
      commitId,
      snapshotId,
      patchSummary,
      originalExpression,
      verificationStatus,
      sessionMeta,
      now,
    });
  }

  _loadIntersectingPendingCaseEvents(entryId, { opId, action, nextVersion, now = Date.now() }) {
    return loadIntersectingPendingCaseEvents(this, entryId, { opId, action, nextVersion, now });
  }

  handleRemember(args = {}) {
    return handleRememberImpl(this, args);
  }

  handleFeedback(args = {}) {
    return handleFeedbackImpl(this, args);
  }

  handleRetrievalFeedback(args = {}) {
    return handleRetrievalFeedbackImpl(this, args);
  }

  handleStatus(args = {}, { fast = false } = {}) {
    return handleStatusImpl(this, args, { fast });
  }

  handleOpenDashboard(args = {}) {
    return handleOpenDashboardImpl(this, args);
  }
}
