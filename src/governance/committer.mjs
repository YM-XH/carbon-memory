export {
  classifyHoldBucket,
  isProjectDynamicSurfaceOnlyRevise,
  normalizeLatexDelimiters,
} from './committer/helpers.mjs';
export { evaluateDualEscalationThresholds } from './committer/escalation-thresholds.mjs';
import { evaluateAndCommitImpl } from './committer/evaluate-and-commit.mjs';
import {
  canPromoteVerification,
  persistReceiptAndTargets,
  validateTaskAndTargetLinks,
} from './committer/persistence.mjs';

// Full Programmatic Governance & Commit Gate (v0.14 Pure 5+1)
export class GovernanceCommitter {
  constructor({ root, stateDb, indexDb, host, runtimeDir } = {}) {
    this.root = root;
    this.stateDb = stateDb;
    this.indexDb = indexDb;
    this.host = host;
    this.runtimeDir = runtimeDir;
  }

  _validateTaskAndTargetLinks({ taskId, effReceiptId, perTargetResults }) {
    return validateTaskAndTargetLinks(this.stateDb, { taskId, effReceiptId, perTargetResults });
  }

  _persistReceiptAndTargets({
    requestId,
    effReceiptId,
    effPayloadHash,
    runId,
    taskId,
    unitId,
    modelVersion,
    commitId,
    perTargetResults,
    writeSpace,
    stagedDraftPlans = [],
    draftResolutions = [],
    draftTtlHours = 720,
    now,
  }) {
    return persistReceiptAndTargets(this.stateDb, {
      requestId,
      effReceiptId,
      effPayloadHash,
      runId,
      taskId,
      unitId,
      modelVersion,
      commitId,
      perTargetResults,
      writeSpace,
      stagedDraftPlans,
      draftResolutions,
      draftTtlHours,
      now,
    });
  }

  // Evaluate and commit a learning submission atomically
  evaluateAndCommit({
    requestId,
    taskId,
    runId = null,
    unitId = null,
    modelVersion = null,
    payloadHash = null,
    receiptId = null,
    txKind = 'formal_learning',
    submission,
    context = {},
    now = Date.now(),
  }) {
    return evaluateAndCommitImpl(this, {
      requestId,
      taskId,
      runId,
      unitId,
      modelVersion,
      payloadHash,
      receiptId,
      txKind,
      submission,
      context,
      now,
    });
  }

  // Rule 4 verification promotion check: requires cross-task independent (experiment|proof|primary-source) support distinct from original basis
  canPromoteVerification(entryId, claimId = '', claimVersion) {
    return canPromoteVerification(this.indexDb, entryId, claimId, claimVersion);
  }
}
