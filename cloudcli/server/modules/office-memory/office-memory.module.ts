import { createOfficeMemoryService } from '@/modules/office-memory/work-records.service.js';

/**
 * Office memory composition root.
 *
 * The Tasks module imports `officeMemoryService` through this barrel and never
 * touches the vault or ai-memory internals, so tests can swap the whole memory
 * layer by overriding one field.
 */
export const officeMemoryService = createOfficeMemoryService();
export type { OfficeMemoryService } from '@/modules/office-memory/work-records.service.js';
