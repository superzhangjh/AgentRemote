// officeMemoryService: used by the Tasks module to record employee work logs and handoffs.
import { createNoopOfficeMemoryService } from './work-records.service.js';

export { officeMemoryService } from './office-memory.module.js';
// noopOfficeMemoryService keeps scheduler/service tests hermetic (no vault or network).
export const noopOfficeMemoryService = createNoopOfficeMemoryService();
export { createNoopOfficeMemoryService } from './work-records.service.js';
// Type-only surface consumed by the Tasks module's dependency contract.
export type {
  CreateWorkRecordInput,
  OfficeMemoryService,
  WorkRecordOutcome,
} from './work-records.service.js';
