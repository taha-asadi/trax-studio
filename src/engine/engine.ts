import type {
  EngineSnapshot,
  EngineState,
  HostAdapter,
  Journal,
  Operation,
  OperationReceipt,
  Plan,
  ProducerIntent,
  Session,
  Task,
  TaskStatus,
} from '../contracts';
import { knowledgeSummary } from '../knowledge';
import { validateJournal } from './journal';
import { makePlan } from './planner';
import {
  annotatePlan,
  prepareRequest,
  type Interpreter,
  type PlanRequest,
  type PlanRequestResult,
} from './request';
import {
  assert,
  candidateContextFingerprint,
  copy,
  fingerprint,
  HostOperationError,
  now,
  protectedFingerprint,
  sourceFingerprint,
} from './utils';
import { validateIntent, validateSession } from './validation';

const terminal: TaskStatus[] = ['verified', 'auditioned', 'kept', 'restored'];
function objectOf(operation: Operation) {
  return operation.type === 'add_clip' ? operation.clip : operation.automation;
}
function normalizedOperation(operation: Operation): unknown {
  const object = { ...objectOf(operation) } as Record<string, unknown>;
  delete object.id;
  delete object.ownerTaskId;
  return {
    type: operation.type,
    sourceClipId: operation.type === 'add_clip' ? operation.sourceClipId : undefined,
    object,
  };
}

export class Engine {
  private state: EngineState = { schemaVersion: 1, plans: [], tasks: [] };
  private initialized = false;
  private saving: Promise<void> = Promise.resolve();
  private active = new Map<string, Promise<Task>>();
  private mutatingTaskId: string | undefined;
  /** The session the running task last read; served to observers while the task mutates. */
  private taskSession?: Session;
  constructor(
    private readonly host: HostAdapter,
    private readonly journal: Journal,
  ) {}

  async init(): Promise<void> {
    if (this.initialized) return;
    const saved = await this.journal.load();
    if (saved) {
      validateJournal(saved);
      this.state = copy(saved);
      for (const plan of this.state.plans) validateIntent(plan.intent);
    }
    this.initialized = true;
    for (const task of this.state.tasks) {
      if (
        ['applying', 'stopping', 'verifying', 'restoring', 'unknown_completion'].includes(
          task.status,
        )
      ) {
        task.stopRequested = true;
        if (task.inFlightOperationId) {
          await this.reconcile(task);
          if (task.status !== 'unknown_completion' && task.status !== 'partial_failure')
            this.event(
              task,
              'stopped',
              'Recovered the known operation status after restart. Review before continuing.',
            );
        } else
          this.event(
            task,
            'stopped',
            'Application stopped between operations. No automatic replay was performed.',
          );
      }
    }
    await this.persist();
  }
  private ready(): void {
    assert(this.initialized, 'not_initialized', 'Initialize the engine before using it.');
  }
  private async persist(): Promise<void> {
    const snapshot = copy(this.state);
    const save = this.saving.then(() => this.journal.save(snapshot));
    this.saving = save.catch(() => undefined);
    await save;
  }
  private event(task: Task, status: TaskStatus, message: string): void {
    task.status = status;
    task.updatedAt = now();
    task.events.push({ at: task.updatedAt, message });
    if (task.events.length > 300) task.events = task.events.slice(-300);
  }
  private task(id: string): Task {
    const task = this.state.tasks.find((t) => t.id === id);
    assert(task, 'task_missing', 'Task does not exist.');
    return task;
  }
  private taskPlan(task: Task): Plan {
    const plan = this.state.plans.find((p) => p.id === task.planId);
    assert(plan, 'plan_missing', 'Task plan does not exist.');
    return plan;
  }
  async snapshot(): Promise<EngineSnapshot> {
    this.ready();
    // While a task is mutating, observers get the session that task last read together with the
    // live task state, instead of forcing another complete host observation between operations.
    const session =
      this.mutatingTaskId && this.taskSession ? this.taskSession : await this.host.read();
    validateSession(session);
    return { ...copy(this.state), session: copy(session), knowledge: copy(knowledgeSummary) };
  }
  isBusy(): boolean {
    return this.mutatingTaskId !== undefined;
  }
  async plan(intent: ProducerIntent): Promise<Plan> {
    this.ready();
    validateIntent(intent);
    assert(
      !this.mutatingTaskId,
      'busy',
      'Finish or stop the current task before creating another plan.',
    );
    const plan = makePlan(await this.host.read(), copy(intent));
    this.register(plan);
    await this.persist();
    return copy(plan);
  }
  /**
   * The app-level path: a working region and a goal in, a proposal (or one question) out.
   * Interpretation and layer decisions happen before the same bounded preflight as plan().
   */
  async planRequest(
    request: PlanRequest,
    interpreter?: Interpreter,
    signal?: AbortSignal,
  ): Promise<{ result: PlanRequestResult; plan?: Plan }> {
    this.ready();
    assert(
      !this.mutatingTaskId,
      'busy',
      'Finish or stop the current task before creating another plan.',
    );
    const session = await this.host.read();
    validateSession(session);
    const superseded = (result: PlanRequestResult) => {
      result.interpretation = {
        mode: result.interpretation.mode,
        status: 'unsupported',
        explanation: 'This request was replaced by a newer one before it finished.',
      };
      result.intent = undefined;
      result.question = undefined;
      return { result, superseded: true } as { result: PlanRequestResult; plan?: Plan };
    };
    let result: PlanRequestResult;
    try {
      result = await prepareRequest(session, request, interpreter, signal);
    } catch (error) {
      // An interpreter that stops on the abort signal rejects; the outcome is the same
      // superseded result, not a failure the producer has to read.
      if (signal?.aborted)
        return superseded({
          region: copy(request.source),
          destination: request.destination
            ? copy(request.destination)
            : { ...request.source, unit: 'beats' },
          summary: '',
          tracks: [],
          scope: { trackIds: [], excluded: [] },
          interpretation: { mode: 'none', status: 'not_needed', explanation: '' },
          decisions: [],
          suggestedRegion: null,
        });
      throw error;
    }
    // A request the producer superseded while it was being interpreted registers nothing: its
    // reply must not become a proposal or a task, whatever the interpreter answered.
    if (signal?.aborted) return superseded(result);
    if (!result.intent) return { result };
    validateIntent(result.intent);
    const plan = annotatePlan(makePlan(session, copy(result.intent)), result);
    this.register(plan);
    await this.persist();
    // The abort can also land while the journal write is in flight; a plan registered for a
    // request the producer has since replaced is withdrawn again before it is returned.
    if (signal?.aborted) {
      this.unregister(plan.id);
      await this.persist();
      return superseded(result);
    }
    return { result, plan: copy(plan) };
  }
  /** Remove a plan and its untouched task (no receipts, nothing in flight) from the journal. */
  private unregister(planId: string): void {
    const task = this.state.tasks.find((t) => t.planId === planId);
    if (task && (task.receipts.length || task.inFlightOperationId)) return;
    this.state.tasks = this.state.tasks.filter((t) => t.planId !== planId);
    this.state.plans = this.state.plans.filter((p) => p.id !== planId);
  }
  private register(plan: Plan): void {
    this.state.plans.push(plan);
    if (plan.status === 'ready') {
      const task: Task = {
        id: plan.taskId,
        planId: plan.id,
        status: 'planned',
        createdAt: now(),
        updatedAt: now(),
        nextOperation: 0,
        receipts: [],
        stopRequested: false,
        events: [
          {
            at: now(),
            message: 'Plan prepared. Applying this plan is explicit approval of this exact scope.',
          },
        ],
        producerVerdict: 'pending',
      };
      this.state.tasks.push(task);
    }
  }
  async apply(planId: string): Promise<Task> {
    this.ready();
    const plan = this.state.plans.find((p) => p.id === planId);
    assert(plan, 'plan_missing', 'Plan does not exist.');
    assert(
      plan.status === 'ready',
      'preflight_blocked',
      plan.reasons.join(' ') || 'This plan is not ready.',
    );
    const task = this.task(plan.taskId);
    if (this.active.has(task.id)) return copy(await this.active.get(task.id)!);
    if (terminal.includes(task.status) && task.status !== 'restored') return copy(task);
    assert(
      task.status !== 'partial_failure' &&
        !task.receipts.some(
          (receipt) => receipt.completion === 'partial' && receipt.status === 'applied',
        ),
      'partial_failure',
      'This native operation completed only partially. Restore its unchanged owned result before creating a new plan.',
    );
    assert(
      task.status !== 'restored',
      'already_restored',
      'The candidate was restored. Create a new plan to apply again.',
    );
    assert(!this.mutatingTaskId, 'busy', 'Another task is changing the session.');
    assert(
      task.inFlightAction !== 'restore',
      'recovery_pending',
      'Complete restoration reconciliation before applying another operation.',
    );
    this.mutatingTaskId = task.id;
    const running = this.applyTask(task).finally(() => {
      this.active.delete(task.id);
      this.mutatingTaskId = undefined;
      this.taskSession = undefined;
    });
    this.active.set(task.id, running);
    return copy(await running);
  }
  private async applyTask(task: Task): Promise<Task> {
    const plan = this.taskPlan(task);
    try {
      if (task.inFlightOperationId) {
        await this.reconcile(task);
        if (task.status === 'unknown_completion' || task.status === 'partial_failure')
          return copy(task);
      }
      task.stopRequested = false;
      delete task.error;
      let session = await this.host.read();
      validateSession(session);
      this.taskSession = session;
      this.assertIdentity(plan, session);
      const expectedRevision = task.receipts.at(-1)?.revision ?? plan.sourceRevision;
      assert(
        session.revision === expectedRevision,
        'stale_plan',
        'The session changed after this plan was prepared. No further edits were made. Restore this candidate or create a fresh plan.',
      );
      this.assertPlanAuthenticity(plan, task, session);
      await this.host.preparePlan?.(copy(plan));
      this.event(task, 'applying', 'Applying the approved additive operations.');
      await this.persist();
      while (task.nextOperation < plan.operations.length) {
        if (task.stopRequested) {
          this.event(
            task,
            'stopped',
            'Stopped before the next operation. Applied material remains available to inspect or restore.',
          );
          await this.persist();
          return copy(task);
        }
        const operation = plan.operations[task.nextOperation]!;
        // A host that observes at its own mutation boundary may answer from the state it just
        // verified; a host without that method is fully re-read before every operation.
        session = this.host.readBetweenOperations
          ? await this.host.readBetweenOperations()
          : await this.host.read();
        this.taskSession = session;
        this.assertIdentity(plan, session);
        const expected = task.receipts.at(-1)?.revision ?? plan.sourceRevision;
        assert(
          session.revision === expected,
          'stale_plan',
          'A concurrent session change stopped this task before the next operation.',
        );
        const appliedIds = task.receipts
          .filter((r) => r.status === 'applied')
          .map((r) => r.objectId);
        assert(
          protectedFingerprint(session, appliedIds) === plan.protectedFingerprint,
          'protected_changed',
          'A host operation changed protected or unrelated state. Further operations were stopped.',
        );
        for (const previous of task.receipts.filter((r) => r.status === 'applied')) {
          const actual =
            previous.type === 'add_clip'
              ? session.clips.find((c) => c.id === previous.objectId)
              : session.automation.find((a) => a.id === previous.objectId);
          assert(
            actual && fingerprint(actual) === previous.fingerprint,
            'verification_failed',
            'An acknowledged host operation failed exact readback. Further operations were stopped.',
          );
        }
        task.inFlightOperationId = operation.id;
        task.inFlightAction = 'apply';
        await this.persist();
        let receipt: OperationReceipt;
        try {
          receipt = await this.host.apply(copy(operation), {
            sessionId: plan.sessionId,
            connectionId: plan.connectionId,
            expectedRevision: session.revision,
          });
        } catch (error) {
          if (error instanceof HostOperationError && error.code === 'rejected') {
            delete task.inFlightOperationId;
            delete task.inFlightAction;
            throw error;
          }
          task.error = error instanceof Error ? error.message : 'Host response unavailable.';
          this.event(
            task,
            'unknown_completion',
            'The operation response is uncertain. Reconcile its saved identity before any retry.',
          );
          await this.persist();
          return copy(task);
        }
        if (receipt.completion === 'partial') {
          await this.recordPartial(task, operation, receipt, plan);
          return copy(task);
        }
        this.validateReceipt(operation, receipt, plan);
        task.receipts.push(copy(receipt));
        task.nextOperation++;
        delete task.inFlightOperationId;
        delete task.inFlightAction;
        task.events.push({
          at: now(),
          message: `Verified operation receipt ${task.nextOperation} of ${plan.operations.length}. Musical outcome still unassessed.`,
        });
        await this.persist();
      }
      if (task.stopRequested) {
        this.event(
          task,
          'stopped',
          'Stopped after the last acknowledged operation. Verification can be resumed explicitly.',
        );
        await this.persist();
        return copy(task);
      }
      await this.verifyTask(task);
      return copy(task);
    } catch (error) {
      task.error = error instanceof Error ? error.message : 'Task failed.';
      if (task.inFlightOperationId)
        this.event(
          task,
          'unknown_completion',
          'Operation completion requires reconciliation. No blind replay is allowed.',
        );
      else this.event(task, 'failed', task.error);
      await this.persist();
      return copy(task);
    }
  }
  private assertIdentity(plan: Plan, session: Session): void {
    assert(
      session.id === plan.sessionId && session.connectionId === plan.connectionId,
      'session_changed',
      'The current session or connection differs from the approved plan.',
    );
  }
  private assertPlanAuthenticity(plan: Plan, task: Task, session: Session): void {
    const owned = task.receipts.filter((r) => r.status === 'applied').map((r) => r.objectId);
    assert(
      sourceFingerprint(session, plan.intent.source, plan.intent.trackIds) ===
        plan.sourceFingerprint,
      'source_changed',
      'The protected source changed. A fresh plan is required.',
    );
    assert(
      protectedFingerprint(session, owned) === plan.protectedFingerprint,
      'protected_changed',
      'Protected or unrelated state changed. A fresh plan is required.',
    );
    const baseline = copy(session);
    baseline.clips = baseline.clips.filter((c) => !owned.includes(c.id));
    baseline.automation = baseline.automation.filter((a) => !owned.includes(a.id));
    const rebuilt = makePlan(baseline, plan.intent);
    assert(
      rebuilt.status === 'ready',
      'plan_invalid',
      'The requested operation no longer passes preflight.',
    );
    assert(
      fingerprint(rebuilt.operations.map(normalizedOperation)) ===
        fingerprint(plan.operations.map(normalizedOperation)),
      'plan_tampered',
      'Stored operations do not match the deterministic plan. No edits were made.',
    );
    const ids = new Set<string>();
    for (const [i, op] of plan.operations.entries()) {
      assert(
        op.id === `${task.id}-op-${i}` &&
          op.taskId === task.id &&
          objectOf(op).ownerTaskId === task.id &&
          !ids.has(objectOf(op).id),
        'plan_tampered',
        'Operation identity or ownership is invalid.',
      );
      ids.add(objectOf(op).id);
    }
    for (const receipt of task.receipts.filter((r) => r.status === 'applied')) {
      const object =
        receipt.type === 'add_clip'
          ? session.clips.find((c) => c.id === receipt.objectId)
          : session.automation.find((a) => a.id === receipt.objectId);
      assert(
        object && fingerprint(object) === receipt.fingerprint,
        'candidate_changed',
        'A previously created object was edited. It will not be overwritten or replayed.',
      );
    }
  }
  private validateReceipt(operation: Operation, receipt: OperationReceipt, plan: Plan): void {
    assert(
      receipt.completion === undefined &&
        receipt.operationId === operation.id &&
        receipt.taskId === operation.taskId &&
        receipt.sessionId === plan.sessionId &&
        receipt.type === operation.type &&
        receipt.objectId === objectOf(operation).id &&
        receipt.fingerprint === fingerprint(objectOf(operation)) &&
        receipt.status === 'applied',
      'receipt_mismatch',
      'Host receipt does not match the requested operation. Completion is uncertain.',
    );
  }
  private async recordPartial(
    task: Task,
    operation: Operation,
    receipt: OperationReceipt,
    plan: Plan,
  ): Promise<void> {
    const session = await this.host.read();
    this.assertIdentity(plan, session);
    const object =
      receipt.type === 'add_clip'
        ? session.clips.find((clip) => clip.id === receipt.objectId)
        : session.automation.find((lane) => lane.id === receipt.objectId);
    assert(
      session.mode === 'native' &&
        receipt.completion === 'partial' &&
        receipt.operationId === operation.id &&
        receipt.taskId === task.id &&
        receipt.sessionId === plan.sessionId &&
        receipt.type === operation.type &&
        receipt.objectId === objectOf(operation).id &&
        receipt.status === 'applied' &&
        object?.ownerTaskId === task.id &&
        fingerprint(object) === receipt.fingerprint,
      'partial_receipt_invalid',
      'The partial operation cannot be linked to exact unchanged native readback. Recovery remains blocked.',
    );
    const existing = task.receipts.findIndex((item) => item.operationId === receipt.operationId);
    if (existing < 0) task.receipts.push(copy(receipt));
    else task.receipts[existing] = copy(receipt);
    task.nextOperation = Math.max(
      task.nextOperation,
      plan.operations.findIndex((item) => item.id === operation.id) + 1,
    );
    delete task.inFlightOperationId;
    delete task.inFlightAction;
    task.stopRequested = true;
    const cause = receipt.hostError
      ? ` ${receipt.hostError.code}: ${receipt.hostError.message}`
      : '';
    task.error = `The native result did not complete the approved operation.${cause} Its exact observed owned object is retained for supported restoration. No later operation ran.`;
    this.event(task, 'partial_failure', task.error);
    await this.persist();
  }
  private async reconcile(task: Task): Promise<void> {
    const id = task.inFlightOperationId;
    if (!id) return;
    const plan = this.taskPlan(task),
      operation = plan.operations.find((op) => op.id === id);
    assert(operation, 'journal_invalid', 'In-flight operation is absent from its plan.');
    try {
      const session = await this.host.read();
      this.assertIdentity(plan, session);
      const status = await this.host.operationStatus(id);
      if (status.status === 'unknown') {
        this.event(
          task,
          'unknown_completion',
          'The host cannot yet determine whether the operation ran. Retry remains blocked.',
        );
        await this.persist();
        return;
      }
      if (task.inFlightAction === 'restore') {
        if (status.status === 'restored') {
          const index = task.receipts.findIndex((r) => r.operationId === id);
          assert(index >= 0, 'journal_invalid', 'Restore receipt is absent.');
          task.receipts[index] = copy(status.receipt);
          delete task.inFlightOperationId;
          delete task.inFlightAction;
          this.event(task, 'stopped', 'Confirmed restoration of the interrupted operation.');
        } else if (status.status === 'partial') {
          await this.recordPartial(task, operation, status.receipt, plan);
        } else if (status.status === 'applied') {
          delete task.inFlightOperationId;
          delete task.inFlightAction;
          this.event(
            task,
            'stopped',
            'The restore did not complete. Existing candidate is retained for explicit restoration.',
          );
        } else {
          this.event(
            task,
            'unknown_completion',
            'The host lost restoration history. Candidate ownership must be reconciled manually.',
          );
        }
      } else if (status.status === 'partial') {
        await this.recordPartial(task, operation, status.receipt, plan);
      } else if (status.status === 'applied') {
        this.validateReceipt(operation, status.receipt, plan);
        if (!task.receipts.some((r) => r.operationId === id))
          task.receipts.push(copy(status.receipt));
        task.nextOperation = Math.max(task.nextOperation, plan.operations.indexOf(operation) + 1);
        delete task.inFlightOperationId;
        delete task.inFlightAction;
        this.event(task, 'stopped', 'Recovered a completed operation without duplicating it.');
      } else if (status.status === 'not_found') {
        delete task.inFlightOperationId;
        delete task.inFlightAction;
        this.event(
          task,
          'stopped',
          'The host certifies this operation did not run. A deliberate retry is now safe.',
        );
      } else {
        this.event(
          task,
          'unknown_completion',
          'The operation was restored outside this task flow. A fresh reconciliation is required.',
        );
      }
    } catch (error) {
      task.error = error instanceof Error ? error.message : 'Reconciliation failed.';
      this.event(
        task,
        'unknown_completion',
        'Could not safely reconcile the operation. No retry was performed.',
      );
    }
    await this.persist();
  }
  private async verifyTask(task: Task): Promise<void> {
    const plan = this.taskPlan(task);
    this.event(task, 'verifying', 'Reading back the exact candidate and protected state.');
    await this.persist();
    const session = await this.host.read();
    this.assertIdentity(plan, session);
    validateSession(session);
    const owned = plan.operations.map((op) => objectOf(op).id);
    const checks: string[] = [];
    assert(
      sourceFingerprint(session, plan.intent.source, plan.intent.trackIds) ===
        plan.sourceFingerprint,
      'verification_failed',
      'The original source did not match its baseline.',
    );
    checks.push(
      session.mode === 'native'
        ? 'Observed source MIDI notes, loops, offsets and track metadata match the baseline.'
        : 'Source notes, loops, offsets, timing and selected track state unchanged.',
    );
    assert(
      protectedFingerprint(session, owned) === plan.protectedFingerprint,
      'verification_failed',
      'Unrelated arrangement or track state changed.',
    );
    checks.push(
      session.mode === 'native'
        ? 'Observed unrelated clip and track fields match the baseline. Unobserved automation, routing and expression are not certified.'
        : 'All unrelated clips, automation, devices, gains and routing unchanged.',
    );
    for (const operation of plan.operations) {
      const expected = objectOf(operation),
        actual =
          operation.type === 'add_clip'
            ? session.clips.find((c) => c.id === expected.id)
            : session.automation.find((a) => a.id === expected.id);
      assert(
        actual && fingerprint(actual) === fingerprint(expected),
        'verification_failed',
        'A candidate object did not match the approved plan.',
      );
    }
    checks.push(`All ${plan.operations.length} candidate objects exactly match the plan.`);
    task.verification = {
      passed: true,
      checkedAt: now(),
      checks,
      contextFingerprint: candidateContextFingerprint(
        session,
        plan.intent.destination,
        plan.intent.trackIds,
      ),
    };
    this.event(task, 'verified', 'Arrangement verified. Musical acceptance awaits your audition.');
    await this.persist();
  }
  async stop(taskId: string): Promise<Task> {
    this.ready();
    const task = this.task(taskId);
    if (terminal.includes(task.status) || task.status === 'partial_failure') return copy(task);
    task.stopRequested = true;
    this.event(
      task,
      task.inFlightOperationId ? 'stopping' : 'stopped',
      'Stop requested. An in-flight host operation may still finish; no further operations will start.',
    );
    await this.persist();
    return copy(task);
  }
  async markAuditioned(taskId: string): Promise<Task> {
    this.ready();
    const task = this.task(taskId);
    assert(
      task.status === 'verified' || task.status === 'auditioned',
      'audition_state',
      'Verify the candidate before marking a real playback audition.',
    );
    await this.assertCandidateStillValid(task);
    task.auditionedAt = now();
    this.event(
      task,
      'auditioned',
      'Playback of the candidate range completed. Listening and acceptance remain your decision; no musical preference has been inferred.',
    );
    await this.persist();
    return copy(task);
  }
  async keep(taskId: string): Promise<Task> {
    this.ready();
    const task = this.task(taskId);
    if (task.status === 'kept') return copy(task);
    // Keep needs a verified candidate, not a listening attestation. Whether playback of the
    // arrangement was recorded is stated in the event; it is never invented.
    assert(
      (task.status === 'auditioned' || task.status === 'verified') && task.verification?.passed,
      'acceptance_state',
      'Apply and verify the candidate before keeping it.',
    );
    await this.assertCandidateStillValid(task);
    task.producerVerdict = 'kept';
    this.event(
      task,
      'kept',
      task.auditionedAt
        ? 'You kept this candidate after playback of the arrangement was recorded. This records a local outcome, not a permanent preference or training event.'
        : 'You kept this candidate. No playback of the arrangement was recorded before this decision. This records a local outcome, not a permanent preference or training event.',
    );
    await this.persist();
    return copy(task);
  }
  private async assertCandidateStillValid(task: Task): Promise<void> {
    const plan = this.taskPlan(task),
      session = await this.host.read();
    this.assertIdentity(plan, session);
    for (const op of plan.operations) {
      const expected = objectOf(op),
        actual =
          op.type === 'add_clip'
            ? session.clips.find((c) => c.id === expected.id)
            : session.automation.find((a) => a.id === expected.id);
      assert(
        actual && fingerprint(actual) === fingerprint(expected),
        'candidate_changed',
        'The candidate changed since verification. Its previous audition/acceptance cannot be reused.',
      );
    }
    assert(
      sourceFingerprint(session, plan.intent.source, plan.intent.trackIds) ===
        plan.sourceFingerprint,
      'source_changed',
      'The source changed since comparison. Reassess the candidate in context.',
    );
    assert(
      !task.verification?.contextFingerprint ||
        candidateContextFingerprint(session, plan.intent.destination, plan.intent.trackIds) ===
          task.verification.contextFingerprint,
      'candidate_context_changed',
      'The candidate automation, routing or passage context changed since verification. Reassess it before acceptance.',
    );
  }
  async restore(taskId: string): Promise<Task> {
    this.ready();
    const task = this.task(taskId);
    if (task.status === 'restored') return copy(task);
    assert(!this.mutatingTaskId, 'busy', 'Stop and wait for the in-flight task before restoring.');
    this.mutatingTaskId = task.id;
    try {
      if (task.inFlightOperationId) {
        await this.reconcile(task);
        if (task.status === 'unknown_completion') return copy(task);
      }
      const plan = this.taskPlan(task);
      let session = await this.host.read();
      this.assertIdentity(plan, session);
      const pending = task.receipts.filter((r) => r.status === 'applied').reverse();
      for (const receipt of pending) {
        const object =
          receipt.type === 'add_clip'
            ? session.clips.find((c) => c.id === receipt.objectId)
            : session.automation.find((a) => a.id === receipt.objectId);
        if (
          !object ||
          fingerprint(object) !== receipt.fingerprint ||
          object.ownerTaskId !== task.id
        ) {
          task.error =
            'An owned object has a later edit or was removed. TRAX preserved it and all unrelated human work.';
          this.event(task, 'recovery_conflict', task.error);
          await this.persist();
          return copy(task);
        }
      }
      this.event(task, 'restoring', 'Restoring only unchanged objects created by this task.');
      await this.persist();
      for (const receipt of pending) {
        session = this.host.readBetweenOperations
          ? await this.host.readBetweenOperations()
          : await this.host.read();
        this.taskSession = session;
        this.assertIdentity(plan, session);
        const outsideBefore = protectedFingerprint(session, [receipt.objectId]);
        task.inFlightOperationId = receipt.operationId;
        task.inFlightAction = 'restore';
        await this.persist();
        let restored: OperationReceipt;
        try {
          restored = await this.host.restore(copy(receipt), {
            sessionId: plan.sessionId,
            connectionId: plan.connectionId,
            expectedRevision: session.revision,
          });
        } catch (error) {
          task.error = error instanceof Error ? error.message : 'Restoration response unavailable.';
          if (
            error instanceof HostOperationError &&
            ['rejected', 'recovery_conflict'].includes(error.code)
          ) {
            delete task.inFlightOperationId;
            delete task.inFlightAction;
            this.event(task, 'recovery_conflict', task.error);
          } else
            this.event(
              task,
              'unknown_completion',
              'Restoration completion is uncertain. Reconcile before any further attempt.',
            );
          await this.persist();
          return copy(task);
        }
        assert(
          restored.status === 'restored' &&
            restored.operationId === receipt.operationId &&
            restored.fingerprint === receipt.fingerprint,
          'restore_receipt',
          'Restore receipt does not match.',
        );
        const after = this.host.readBetweenOperations
          ? await this.host.readBetweenOperations()
          : await this.host.read();
        this.assertIdentity(plan, after);
        assert(
          !after.clips.some((c) => c.id === receipt.objectId) &&
            !after.automation.some((a) => a.id === receipt.objectId) &&
            protectedFingerprint(after) === outsideBefore,
          'restore_verification',
          'Restore readback did not match the targeted change.',
        );
        task.receipts[task.receipts.findIndex((r) => r.operationId === receipt.operationId)] =
          copy(restored);
        delete task.inFlightOperationId;
        delete task.inFlightAction;
        await this.persist();
      }
      // One complete observation closes the task: every owned object must be gone, and the
      // protected state is compared with the plan's baseline and reported either way.
      const final = await this.host.read();
      this.assertIdentity(plan, final);
      assert(
        !pending.some(
          (r) =>
            final.clips.some((c) => c.id === r.objectId) ||
            final.automation.some((a) => a.id === r.objectId),
        ),
        'restore_verification',
        'A task-owned object is still present after restoration.',
      );
      task.events.push({
        at: now(),
        message:
          protectedFingerprint(final) === plan.protectedFingerprint
            ? 'Complete readback after Revert matches the state before this task.'
            : 'Complete readback after Revert differs from the state before this task in material this task never touched (changed during or after it); Revert removed only its own objects.',
      });
      task.producerVerdict = 'restored';
      this.event(
        task,
        'restored',
        'Removed only this task’s unchanged objects. Original and unrelated human material remains.',
      );
      delete task.error;
      await this.persist();
      return copy(task);
    } catch (error) {
      task.error = error instanceof Error ? error.message : 'Restoration failed.';
      this.event(
        task,
        task.inFlightOperationId ? 'unknown_completion' : 'recovery_conflict',
        task.error,
      );
      await this.persist();
      return copy(task);
    } finally {
      this.mutatingTaskId = undefined;
      this.taskSession = undefined;
    }
  }
}
