export {
  Merger,
  MergerConstructorOptions,
  ConflictNode,
  MergeResolution,
  PreferredSide,
} from './merger/Merger';

export { formatJson, FormatterOptions } from './formatter/formatJson';

export { restoreDroppedKeys, isLocaleFile } from './merger/restoreDroppedKeys';

export {
  Comparer,
  ComparisonResult,
  NormalizedComparisonResult,
  ArrayComparisonSource,
  ArrayElementPosition,
  ArrayElementResult,
} from './merger/Comparer';

export {
  ArrayMerger,
  ArrayMergerOptions,
  ArrayMergerVariant,
  SourceType,
} from './merger/ArrayMerger';

export {
  GitMerger,
  Logger,
  GitMergerOptions,
  GitMergerResult,
  JsonValidationError,
  SeedResult,
  defaultGitMergerOptions,
  AncestorIdentifier,
  possibleConfigFiles,
} from './git-integration/GitMerger';

export {
  BASELINE_DIR,
  BASELINE_INDEX,
  BASELINE_SEED_RECORD,
  BaselineEntry,
  BaselineError,
  BaselineIndex,
  DeployProvenance,
  parseBaselineIndex,
  parseDeployTrailers,
} from './git-integration/baseline';

export {
  SeedChange,
  SeedDecision,
  SeedDecisionItem,
  SeedDecisionsFile,
  SeedDifference,
  SeedFile,
  SeedPlan,
  formatSeedPlan,
  seedDecisionsTemplate,
  semanticDifferences,
} from './git-integration/seed';
