import { loadPolicy } from '../../../core/policy.mjs';
import { getDashCtx } from '../shared.mjs';
import {
  handleV2CategoriesAction,
  handleV2ClassifyAction,
  handleV2ConflictsAction,
  handleV2CorpusAction,
  handleV2MigrateAction,
  handleV2PrelearnAction,
  handleV2SessionsAction,
} from './action-v2-handlers.mjs';
import { handleFinalLearningPackAction, handleV2Stage4PackAction } from './action-pack-handlers.mjs';
import {
  handleLearningCancelAction,
  handleLearningPreviewAction,
  handleLearningResumeAction,
  handleLearningStartAction,
  handleLearningStatusAction,
  handleRelearnAction,
} from './action-run-handlers.mjs';

export async function handleLearningAction(name, args, { root, stateDb, indexDb, host, runtimeDir, deps = {} }) {
  const policy = loadPolicy(root, { host, runtimeDir });
  const ctx = getDashCtx(root);
  const actionCtx = { root, stateDb, indexDb, host, runtimeDir, deps, policy, ctx };

  switch (name) {
    case 'ym_v2_corpus':
      return handleV2CorpusAction(args, actionCtx);
    case 'ym_v2_categories':
      return handleV2CategoriesAction(args, actionCtx);
    case 'ym_v2_classify':
      return handleV2ClassifyAction(args, actionCtx);
    case 'ym_v2_sessions':
      return handleV2SessionsAction(args, actionCtx);
    case 'ym_v2_conflicts':
      return handleV2ConflictsAction(args, actionCtx);
    case 'ym_v2_prelearn':
      return handleV2PrelearnAction(args, actionCtx);
    case 'ym_final_learning_pack':
      return handleFinalLearningPackAction(args, actionCtx);
    case 'ym_v2_stage4_pack':
      return handleV2Stage4PackAction(args, actionCtx);
    case 'ym_v2_migrate':
      return handleV2MigrateAction(actionCtx);
    case 'ym_learning_preview':
      return handleLearningPreviewAction(args, actionCtx);
    case 'ym_learning_start':
      return handleLearningStartAction(args, actionCtx);
    case 'ym_relearn':
      return handleRelearnAction(args, actionCtx);
    case 'ym_learning_status':
      return handleLearningStatusAction(args, actionCtx);
    case 'ym_learning_resume':
      return handleLearningResumeAction(args, actionCtx);
    case 'ym_learning_cancel':
      return handleLearningCancelAction(args, actionCtx);
    default:
      return undefined;
  }
}
