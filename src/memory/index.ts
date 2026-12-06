export { ToolError } from "./errors.js";
export {
  RECORD_TYPES,
  RECORD_STATES,
  STATE_TRANSITIONS,
  isValidTransition,
  vecToSql,
  type RecordType,
  type RecordState,
  type RecordRow,
  type RawEntryRow,
} from "./types.js";
export {
  PgMemoryRepository,
  type MemoryRepository,
  type InsertRecordRow,
  type InsertRawEntryRow,
  type InsertStateChangeRow,
  type UpdateRecordFields,
  type IndexMeta,
  type DuplicateCandidate,
} from "./repository.js";
export {
  MemoryService,
  type CaptureInput,
  type CaptureSource,
  type RememberInput,
  type UpdateRecordInput,
  type RememberResult,
  type UpdateRecordResult,
  type DuplicateHit,
} from "./service.js";