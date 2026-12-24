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

  _validateTaskAndTargetLinks(args) {
    return validateTaskAndTargetLinks(this.stateDb, args);
  }

  _persistReceiptAndTargets(args) {
    return persistReceiptAndTargets(this.stateDb, args);
  }

  // Evaluate and commit a learning submission atomically
  evaluateAndCommit(args) {
    return evaluateAndCommitImpl(this, args);
  }

  // Rule 4 verification promotion check: requires cross-task independent (experiment|proof|primary-source) support distinct from original basis
  canPromoteVerification(entryId, claimId = '', claimVersion) {
    return canPromoteVerification(this.indexDb, entryId, claimId, claimVersion);
  }
}
