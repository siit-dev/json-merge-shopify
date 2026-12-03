export {
  Merger,
  MergerConstructorOptions,
  MergeResolution,
  ConflictNode,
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
  SeedOptions,
  SeedResult,
  defaultGitMergerOptions,
  AncestorIdentifier,
  possibleConfigFiles,
} from './git-integration/GitMerger';

export {
  BASELINE_DIR,
  BASELINE_INDEX,
  BaselineEntry,
  BaselineError,
  BaselineIndex,
  BaselineState,
  DeployProvenance,
  baselineContentPath,
  isBaselinePath,
  parseBaselineIndex,
  parseDeployTrailers,
  serializeBaselineIndex,
} from './git-integration/baseline';

export {
  SeedDecision,
  SeedDecisions,
  SeedDifference,
  SeedError,
  diffFile,
  formatSeedReport,
  parseSeedDecisions,
  resolveSeedDecisions,
} from './git-integration/seed';
