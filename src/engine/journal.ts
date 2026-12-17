import type { EngineState, Journal } from '../contracts';
import { copy, EngineError } from './utils';
import { validateIntent } from './validation';
export class MemoryJournal implements Journal {
  private state: EngineState | null = null;
  constructor(initial?: EngineState) {
    this.state = initial ? copy(initial) : null;
  }
  async load(): Promise<EngineState | null> {
    return this.state ? copy(this.state) : null;
  }
  async save(state: EngineState): Promise<void> {
    this.state = copy(state);
  }
}
export function validateJournal(state: unknown): asserts state is EngineState {
  if (!state || typeof state !== 'object' || (state as EngineState).schemaVersion !== 1)
    throw new EngineError(
      'journal_version',
      'Unsupported journal version. Original storage is retained; automatic destructive migration is disabled.',
    );
  const s = state as EngineState;
  if (
    !Array.isArray(s.plans) ||
    !Array.isArray(s.tasks) ||
    s.plans.length > 10000 ||
    s.tasks.length > 10000
  )
    throw new EngineError('journal_invalid', 'Invalid journal collections.');
  if (
    new Set(s.plans.map((p) => p.id)).size !== s.plans.length ||
    new Set(s.tasks.map((t) => t.id)).size !== s.tasks.length
  )
    throw new EngineError('journal_invalid', 'Duplicate journal identities.');
  for (const plan of s.plans) {
    if (
      typeof plan.id !== 'string' ||
      typeof plan.taskId !== 'string' ||
      typeof plan.sourceFingerprint !== 'string' ||
      typeof plan.protectedFingerprint !== 'string' ||
      !Array.isArray(plan.operations) ||
      plan.operations.length > 512
    )
      throw new EngineError('journal_invalid', 'Invalid stored plan structure.');
    validateIntent(plan.intent);
    for (const op of plan.operations)
      if (
        !['add_clip', 'add_automation'].includes(op.type) ||
        typeof op.id !== 'string' ||
        op.taskId !== plan.taskId
      )
        throw new EngineError('journal_invalid', 'Invalid stored operation ownership.');
  }
  const statuses = [
    'planned',
    'applying',
    'stopping',
    'stopped',
    'unknown_completion',
    'partial_failure',
    'verifying',
    'verified',
    'auditioned',
    'kept',
    'restoring',
    'restored',
    'recovery_conflict',
    'failed',
  ];
  for (const task of s.tasks) {
    const plan = s.plans.find((p) => p.id === task.planId && p.taskId === task.id);
    if (
      !plan ||
      !Array.isArray(task.receipts) ||
      !Array.isArray(task.events) ||
      !statuses.includes(task.status) ||
      !Number.isInteger(task.nextOperation) ||
      task.nextOperation < 0 ||
      task.nextOperation > plan.operations.length ||
      task.receipts.length !== task.nextOperation
    )
      throw new EngineError('journal_invalid', 'Broken task journal reference or progress.');
    if (new Set(task.receipts.map((r) => r.operationId)).size !== task.receipts.length)
      throw new EngineError('journal_invalid', 'Duplicate stored receipt.');
    for (const receipt of task.receipts)
      if (
        receipt.taskId !== task.id ||
        !plan.operations.some((op) => op.id === receipt.operationId) ||
        !['applied', 'restored'].includes(receipt.status) ||
        typeof receipt.fingerprint !== 'string' ||
        (receipt.completion !== undefined && receipt.completion !== 'partial')
      )
        throw new EngineError('journal_invalid', 'Invalid receipt ownership.');
    if (
      task.inFlightOperationId &&
      (task.inFlightAction === 'restore'
        ? !task.receipts.some((r) => r.operationId === task.inFlightOperationId)
        : plan.operations[task.nextOperation]?.id !== task.inFlightOperationId)
    )
      throw new EngineError(
        'journal_invalid',
        'In-flight identity does not match the saved progress.',
      );
  }
}
