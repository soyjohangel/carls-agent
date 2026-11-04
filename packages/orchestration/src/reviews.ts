import { randomUUID } from 'node:crypto';
import {
  reviewVerdictSchema, persistedReviewSchema,
  type PersistedReview, type ReviewVerdict
} from '@carls/contracts';
import type { Database } from '@carls/storage';
import type { Scheduler } from '@carls/scheduler';

// Integration is a privilege that must be EARNED by a persisted review, not
// assumed from wave order. Two rules are enforced here rather than by convention:
//
//   1. Only a reviewer may author a verdict, and never about its own task.
//   2. The integrator may not be the author of the verdict it relies on, even when
//      both roles run on the same machine under the same operator.

export class ReviewError extends Error {}

export interface IntegrationCheck {
  allowed: boolean;
  reasons: string[];
  targetTaskIds: string[];
}

interface MemberRow { role: string; run_id: string }
interface VerdictRow {
  id: string; campaign_id: string; target_task_id: string; reviewer_task_id: string;
  reviewer_run_id: string; decision: string; evidence_reviewed: string;
  criterion: string; summary: string; author: string; created_at: string;
}

export class ReviewRegistry {
  constructor(
    private readonly database: Database,
    private readonly scheduler: Scheduler,
    private readonly now: () => number = () => Date.now()
  ) {}

  private member(campaignId: string, taskId: string): MemberRow {
    const row = this.database.db.prepare(`
      SELECT ct.role, t.run_id FROM campaign_tasks ct JOIN tasks t ON t.id=ct.task_id
      WHERE ct.campaign_id=? AND ct.task_id=?`).get(campaignId, taskId) as MemberRow | undefined;
    if (!row) throw new ReviewError(`task ${taskId} is not a member of campaign ${campaignId}`);
    return row;
  }

  /**
   * Persist a reviewer's verdict. The author is derived from the reviewer's own
   * task, never taken from the verdict body: external content cannot name itself.
   */
  recordVerdict(input: {
    campaignId: string; targetTaskId: string; reviewerTaskId: string; verdict: ReviewVerdict;
  }): PersistedReview {
    const verdict = reviewVerdictSchema.parse(input.verdict);
    const reviewer = this.member(input.campaignId, input.reviewerTaskId);
    const target = this.member(input.campaignId, input.targetTaskId);

    if (reviewer.role !== 'reviewer') {
      throw new ReviewError(`task ${input.reviewerTaskId} has role ${reviewer.role}; only a reviewer may author a verdict`);
    }
    if (input.reviewerTaskId === input.targetTaskId) {
      throw new ReviewError('a reviewer may not review its own task');
    }
    if (target.role === 'coordinator') {
      throw new ReviewError('the coordinator plan is gated at compile time, not by review');
    }

    const persisted: PersistedReview = {
      ...verdict,
      id: randomUUID(),
      campaignId: input.campaignId,
      targetTaskId: input.targetTaskId,
      reviewerTaskId: input.reviewerTaskId,
      reviewerRunId: reviewer.run_id,
      author: `reviewer:${input.reviewerTaskId}`,
      createdAt: new Date(this.now()).toISOString()
    };
    persistedReviewSchema.parse(persisted);

    this.database.db.prepare(`
      INSERT INTO review_verdicts(id,campaign_id,target_task_id,reviewer_task_id,reviewer_run_id,decision,evidence_reviewed,criterion,summary,author,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(target_task_id) DO UPDATE SET
        id=excluded.id, reviewer_task_id=excluded.reviewer_task_id, reviewer_run_id=excluded.reviewer_run_id,
        decision=excluded.decision, evidence_reviewed=excluded.evidence_reviewed, criterion=excluded.criterion,
        summary=excluded.summary, author=excluded.author, created_at=excluded.created_at`)
      .run(persisted.id, persisted.campaignId, persisted.targetTaskId, persisted.reviewerTaskId, persisted.reviewerRunId,
        persisted.decision, JSON.stringify(persisted.evidenceReviewed), persisted.criterion, persisted.summary,
        persisted.author, persisted.createdAt);
    return persisted;
  }

  verdictFor(targetTaskId: string): PersistedReview | null {
    const row = this.database.db.prepare('SELECT * FROM review_verdicts WHERE target_task_id=?').get(targetTaskId) as VerdictRow | undefined;
    if (!row) return null;
    return persistedReviewSchema.parse({
      id: row.id, campaignId: row.campaign_id, targetTaskId: row.target_task_id,
      reviewerTaskId: row.reviewer_task_id, reviewerRunId: row.reviewer_run_id,
      decision: row.decision, evidenceReviewed: JSON.parse(row.evidence_reviewed) as string[],
      criterion: row.criterion, summary: row.summary, author: row.author, createdAt: row.created_at
    });
  }

  verdicts(campaignId: string): PersistedReview[] {
    const rows = this.database.db.prepare('SELECT target_task_id FROM review_verdicts WHERE campaign_id=? ORDER BY created_at').all(campaignId) as { target_task_id: string }[];
    return rows.map(row => this.verdictFor(row.target_task_id)).filter((verdict): verdict is PersistedReview => verdict !== null);
  }

  /**
   * May this integrator start? Every worker task it depends on must carry a
   * favourable verdict authored by someone else. Missing verdict means WAIT.
   */
  canIntegrate(campaignId: string, integratorTaskId: string): IntegrationCheck {
    const integrator = this.member(campaignId, integratorTaskId);
    if (integrator.role !== 'integrator') {
      return { allowed: false, reasons: [`task ${integratorTaskId} is ${integrator.role}, not an integrator`], targetTaskIds: [] };
    }

    const dependencies = this.scheduler.dependencies(integratorTaskId);
    const targets: string[] = [];
    for (const dependency of dependencies) {
      const row = this.database.db.prepare('SELECT role FROM campaign_tasks WHERE campaign_id=? AND task_id=?').get(campaignId, dependency) as { role: string } | undefined;
      if (row?.role === 'worker') targets.push(dependency);
    }
    if (targets.length === 0) {
      return { allowed: false, reasons: ['integrator has no worker dependency to integrate'], targetTaskIds: [] };
    }

    const reasons: string[] = [];
    for (const target of targets) {
      const verdict = this.verdictFor(target);
      if (!verdict) { reasons.push(`no review verdict for task ${target}; integration waits`); continue; }
      if (verdict.decision !== 'approve') { reasons.push(`task ${target} was rejected by review: ${verdict.summary.slice(0, 200)}`); continue; }
      if (verdict.reviewerTaskId === integratorTaskId || verdict.reviewerRunId === integrator.run_id) {
        reasons.push(`verdict for ${target} was authored by the integrator itself; self-approval is not allowed`);
      }
    }
    return { allowed: reasons.length === 0, reasons, targetTaskIds: targets };
  }
}
