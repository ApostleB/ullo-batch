import { AppDataSource } from '../db/data-source';
import { ScheduleStatus, SessionStatus } from '../entities/enums';
import { createJobLogger } from '../logger';

export const JOB_NAME = 'session-complete';

type Log = ReturnType<typeof createJobLogger>;

const CLASS_START = `(sch.scheduled_date + COALESCE(sch.start_time, TIME '00:00:00'))`;
const CLASS_END = `(sch.scheduled_date + COALESCE(sch.end_time, TIME '23:59:59'))`;

/**
 * 수업 종료 처리 — docs/session-finalize-design.md 의 확정 설계.
 *
 * A. 시작 처리: OPEN & 시작시각 경과 → STARTED (CLOSED 는 STARTED 로 바꾸지 않는다)
 * B. 종료 처리 (수업 단위 판정, 트랜잭션):
 *    - 컷오프 = 종료시각 (미체크인 BOOKED 멤버가 있으면 +1시간 유예)
 *    - 컷오프 경과 OPEN·STARTED·CLOSED 수업 → status COMPLETED
 *      (HOLD는 대상 제외 = PARTNER/ADMIN이 처리 중, CANCELLED·COMPLETED도 제외)
 *    - 해당 수업의 BOOKED 세션: 체크인 → COMPLETED / 미체크인 → NO_SHOW
 *      단 취소 유예 중(session_cancel_hold.status = 'HOLD')인 세션은 확정하지 않고 BOOKED 로 둔다
 *      (대기 S6). 유예는 ullo 1분 tick 이 release_at(≤ 수업 시작)에 풀어 환불·취소하므로 보통
 *      여기까지 남지 않는다 — tick 이 멈췄을 때의 안전망이다. 회차 클레임(B-1)은 그대로라
 *      회차가 COMPLETED 여도 ullo 가 세션 기준으로 나중에 release 한다.
 *      ⚠️ ullo 대기 DDL(`docs/ddl/2026-12-08_waitlist_engine.sql`) 적용 뒤에만 배포
 *      — session_cancel_hold 테이블이 없으면 SQL 오류.
 *    - 크레딧은 예약 시 이미 차감되므로 여기서는 건드리지 않는다 (이중 차감 방지)
 *
 * 시각 비교는 LOCALTIMESTAMP(DB 로컬시각) 기준 — date/time 컬럼과 동일한 wall-clock 기준.
 * AppDataSource.query()는 UPDATE에서 [rows, affected] 튜플을 반환하므로
 * QueryRunner + useStructuredResult(affected/records)로 집계한다.
 */
export async function execute(log: Log): Promise<void> {
  const runner = AppDataSource.createQueryRunner();
  await runner.connect();
  try {
    // A. 시작 처리 — OPEN & 시작시각 경과 → STARTED
    const started = await runner.query(
      `UPDATE studio_class_schedule AS sch
       SET status = $1, updated_at = now()
       WHERE sch.is_del = 'N' AND sch.status = $2
         AND ${CLASS_START} <= LOCALTIMESTAMP`,
      [ScheduleStatus.STARTED, ScheduleStatus.OPEN],
      true,
    );
    if ((started.affected ?? 0) > 0) {
      log.info(`수업 시작 처리: OPEN → STARTED ${started.affected}건`);
    }

    // B. 종료 처리 — 수업 클레임과 세션 확정을 원자적으로
    await runner.startTransaction();
    try {
      // B-1. 마감 대상 수업 클레임 (상태 조건을 UPDATE에 포함 → HOLD 전환과의 경합에도 안전)
      const claimed = await runner.query(
        `UPDATE studio_class_schedule AS sch
         SET status = $1, updated_at = now()
         WHERE sch.is_del = 'N' AND sch.status IN ($2, $3, $4)
           AND ${CLASS_END}
               + (CASE WHEN EXISTS (
                    SELECT 1 FROM member_class_session s
                    WHERE s.class_schedule_id = sch.class_schedule_id
                      AND s.is_del = 'N' AND s.session_status = $5
                      AND s.checked_in_at IS NULL)
                  THEN INTERVAL '1 hour' ELSE INTERVAL '0' END)
               < LOCALTIMESTAMP
         RETURNING sch.class_schedule_id`,
        [
          ScheduleStatus.COMPLETED,
          ScheduleStatus.OPEN,
          ScheduleStatus.STARTED,
          ScheduleStatus.CLOSED,
          SessionStatus.BOOKED,
        ],
        true,
      );
      const scheduleIds: string[] = (claimed.records ?? []).map(
        (r: { class_schedule_id: string }) => r.class_schedule_id,
      );

      if (scheduleIds.length > 0) {
        // B-2. 클레임된 수업의 BOOKED 세션 확정 — 체크인 → COMPLETED / 미체크인 → NO_SHOW
        //      취소 유예(HOLD) 중인 세션은 제외 — BOOKED 로 남기고 ullo tick 이 환불·취소한다
        const sessions = await runner.query(
          `UPDATE member_class_session AS s
           SET session_status = CASE WHEN s.checked_in_at IS NOT NULL THEN $1 ELSE $2 END,
               completed_at   = CASE WHEN s.checked_in_at IS NOT NULL THEN ${CLASS_END} ELSE NULL END,
               updated_at     = now()
           FROM studio_class_schedule AS sch
           WHERE sch.class_schedule_id = s.class_schedule_id
             AND s.class_schedule_id = ANY($3::uuid[])
             AND s.is_del = 'N' AND s.session_status = $4
             AND NOT EXISTS (SELECT 1 FROM session_cancel_hold h WHERE h.member_class_session_id = s.member_class_session_id AND h.status = 'HOLD')
           RETURNING s.session_status`,
          [SessionStatus.COMPLETED, SessionStatus.NO_SHOW, scheduleIds, SessionStatus.BOOKED],
          true,
        );
        const rows: Array<{ session_status: string }> = sessions.records ?? [];
        const completed = rows.filter((r) => r.session_status === SessionStatus.COMPLETED).length;
        const noShow = rows.length - completed;
        log.info(`수업 마감: ${scheduleIds.length}건 (세션 COMPLETED ${completed} / NO_SHOW ${noShow})`);
      } else {
        log.info('마감 대상 수업 없음');
      }

      await runner.commitTransaction();
    } catch (err) {
      await runner.rollbackTransaction();
      throw err;
    }
  } finally {
    await runner.release();
  }
}
