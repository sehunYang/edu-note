import { and, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "../schema";
import {
  reportTracking,
  attendanceRecords,
  fieldTripReports,
} from "../schema/attendance";
import { schoolDayCalendar } from "../schema/misc";
import { studentYears } from "../schema/identity";
import { computeTierFromRemaining, tierFromDates } from "@/lib/domain/escalation";
import { activeSchoolYear, schoolYearRange } from "@/lib/domain/school-year";
import type { ReportTier } from "@/lib/domain/types";
import { applyPaging } from "../pagination";
import { writeAudit } from "./audit";

/**
 * 신고서 에스컬레이션 재계산 (계획 §3.3 F, §3.4 escalation, AC-F).
 *
 * 미제출 신고서(출결/교외체험 사후보고서)의 경과 수업일을 school_day_calendar 로
 * 세어 티어를 재계산하고 report_tracking 스냅샷을 갱신한다. 티어 규칙은 미제출
 * 화면과 동일(남은 수업일 ≥3 정상 / 2 위험 / ≤1 심각, 마감=출결 5·교외체험 10수업일).
 * 티어가 바뀌면 audit_log(escalation_transition)에 전이를 남긴다.
 * 제출된 신고서는 정상으로 정리한다. 일일 pg_cron(0005)이 이 로직의 SQL 백스톱.
 */
type DB = PostgresJsDatabase<typeof schema>;

function dateAtUtc(dateStr: string): Date {
  return new Date(dateStr + "T00:00:00Z");
}

/** 출결 신고서 마감 = 기준일 이후 수업일 5일. */
export const ATTENDANCE_REPORT_DEADLINE_SCHOOL_DAYS = 5;
/** 교외체험 사후보고서 마감 = 체험일 이후 수업일 10일(QC v3 Part B, AC-7.2). */
export const FIELD_TRIP_POST_REPORT_DEADLINE_SCHOOL_DAYS = 10;

/** base 이후 n번째 수업일(신고서 마감일). 없으면 null. */
export function nthSchoolDayAfter(
  sortedSchoolDays: string[],
  base: string,
  n: number,
): string | null {
  const after = sortedSchoolDays.filter((d) => d > base);
  return after.length >= n ? after[n - 1] : null;
}

/** base 가 속한 학년도의 마지막 날(익년 2월 말). */
function schoolYearEndOf(base: string): string {
  return schoolYearRange(activeSchoolYear(new Date(base + "T00:00:00Z"))).end;
}

/**
 * 신고서 마감일 = base 이후 n번째 수업일. 단, 그 날이 base 의 학년도를 넘어가면
 * (예: 12월 말 체험 → 10수업일째가 다음 학년도 3월) 그 학년도의 마지막 수업일로
 * 당긴다. 출결은 학년말에 마감되므로 서류도 그 전에 받아야 하고, 다음 학년도
 * 학사일정은 아직 없어 마감이 아예 안 잡히던 문제(마감 null → 표시 없음·늘 정상)도
 * 함께 막는다. 학사일정은 학년도 단위로 통째로 동기화되므로, base 뒤에 같은
 * 학년도 수업일이 하나라도 있으면 그 학년도는 끝까지 들어와 있다.
 * 학년도 안에 base 뒤 수업일이 없으면(학사일정 미동기화 등) 기존처럼 n번째 수업일(없으면 null).
 */
export function reportDeadline(
  sortedSchoolDays: string[],
  base: string,
  n: number,
): string | null {
  const nth = nthSchoolDayAfter(sortedSchoolDays, base, n);
  const yearEnd = schoolYearEndOf(base);
  if (nth != null && nth <= yearEnd) return nth;
  const inYear = sortedSchoolDays.filter((d) => d > base && d <= yearEnd);
  return inYear.length > 0 ? inYear[inYear.length - 1] : nth;
}

/** 마감이 학년말로 당겨졌는가(화면의 '학년말' 표시용). */
export function isYearEndDeadline(
  sortedSchoolDays: string[],
  base: string,
  n: number,
  deadline: string | null,
): boolean {
  return deadline != null && deadline !== nthSchoolDayAfter(sortedSchoolDays, base, n);
}

/** today(제외) 다음 날부터 deadline(포함)까지 남은 수업일. deadline 지났으면 음수. */
export function remainingSchoolDays(
  sortedSchoolDays: string[],
  today: string,
  deadline: string,
): number {
  if (deadline >= today) {
    // (today, deadline] 구간의 수업일 수.
    return sortedSchoolDays.filter((d) => d > today && d <= deadline).length;
  }
  // 마감 경과: (deadline, today] 구간 수업일 수의 음수.
  return -sortedSchoolDays.filter((d) => d > deadline && d <= today).length;
}

export interface FieldTripInput {
  studentYearId: string;
  tripDate: string;
  /** 기간 종료일(QC v4, 0031). 미지정=당일(=tripDate). */
  endDate?: string | null;
}

/**
 * 교외체험 사후보고서 추적 시작(보고서 행 + tracking 생성).
 * trip_date=start_date 미러, end_date=종료일(미지정 시 trip_date)로 영속.
 * 출결 자동생성이 필요하면 attendance.ts 의 addFieldTrip 을 사용한다.
 */
export async function addFieldTripReport(
  db: DB,
  ownerId: string,
  input: FieldTripInput,
): Promise<{ id: string }> {
  const endDate = input.endDate ?? input.tripDate;
  const [trip] = await db
    .insert(fieldTripReports)
    .values({
      ownerId,
      studentYearId: input.studentYearId,
      tripDate: input.tripDate,
      startDate: input.tripDate,
      endDate,
    })
    .returning({ id: fieldTripReports.id });
  await db.insert(reportTracking).values({ ownerId, fieldTripId: trip.id });
  return { id: trip.id };
}

/** 교외체험 사후보고서 제출 여부 마킹. */
export async function setFieldTripSubmitted(
  db: DB,
  ownerId: string,
  fieldTripId: string,
  submitted: boolean,
): Promise<void> {
  await db
    .update(fieldTripReports)
    .set({ postReportSubmitted: submitted, updatedAt: new Date() })
    .where(
      and(
        eq(fieldTripReports.id, fieldTripId),
        eq(fieldTripReports.ownerId, ownerId),
      ),
    );
}

export interface RecomputeResult {
  recomputed: number;
  transitions: number;
}

/**
 * 한 owner 의 모든 신고서 추적 티어를 재계산. asOf 기준(기본 오늘).
 * 기준일=결석일(출결)/종료일(교외체험), 마감=수업일 5일(출결)/10일(교외체험),
 * 학년도를 넘는 마감은 학년말 마지막 수업일(reportDeadline).
 */
export async function recomputeEscalation(
  db: DB,
  ownerId: string,
  asOf: Date = new Date(),
): Promise<RecomputeResult> {
  const cal = await db
    .select({ date: schoolDayCalendar.date })
    .from(schoolDayCalendar)
    .where(
      and(
        eq(schoolDayCalendar.ownerId, ownerId),
        eq(schoolDayCalendar.isSchoolDay, true),
      ),
    );
  const schoolDaySet = new Set(cal.map((c) => c.date));
  const sortedSchoolDays = [...schoolDaySet].sort();
  const isSchoolDay = (d: Date) => schoolDaySet.has(d.toISOString().slice(0, 10));

  // 추적행 + 기준일/제출여부 조인
  const rows = await db
    .select({
      id: reportTracking.id,
      lastTier: reportTracking.lastTier,
      attendanceRecordId: reportTracking.attendanceRecordId,
      fieldTripId: reportTracking.fieldTripId,
      attDate: attendanceRecords.date,
      attSubmitted: attendanceRecords.reportSubmitted,
      tripDate: fieldTripReports.tripDate,
      tripEndDate: fieldTripReports.endDate,
      tripSubmitted: fieldTripReports.postReportSubmitted,
    })
    .from(reportTracking)
    .leftJoin(
      attendanceRecords,
      eq(reportTracking.attendanceRecordId, attendanceRecords.id),
    )
    .leftJoin(fieldTripReports, eq(reportTracking.fieldTripId, fieldTripReports.id))
    .where(eq(reportTracking.ownerId, ownerId));

  let transitions = 0;
  for (const r of rows) {
    // 마감 기준일: 출결=결석일, 교외체험=종료일(end_date, 폴백 trip_date).
    const base = r.attDate ?? r.tripEndDate ?? r.tripDate;
    if (!base) continue; // 손상된 추적행 방어
    const submitted = r.attSubmitted ?? r.tripSubmitted ?? false;

    // 마감일: 출결=수업일 5일, 교외체험 사후보고서=수업일 10일.
    const deadlineDays = r.fieldTripId
      ? FIELD_TRIP_POST_REPORT_DEADLINE_SCHOOL_DAYS
      : ATTENDANCE_REPORT_DEADLINE_SCHOOL_DAYS;
    const deadline = reportDeadline(sortedSchoolDays, base, deadlineDays);
    // 마감을 알면 남은 수업일로(학년말로 당겨진 마감 포함 — 미제출 화면과 같은 기준),
    // 모르면(학사일정 없음) 경과 수업일로 센다.
    const newTier: ReportTier = submitted
      ? "normal"
      : deadline != null
        ? computeTierFromRemaining(
            remainingSchoolDays(sortedSchoolDays, asOf.toISOString().slice(0, 10), deadline),
          )
        : tierFromDates(dateAtUtc(base), asOf, isSchoolDay, deadlineDays);

    if (newTier !== r.lastTier) {
      transitions += 1;
      await writeAudit(db, ownerId, "escalation_transition", r.id, {
        from: r.lastTier,
        to: newTier,
        base,
        kind: r.attendanceRecordId ? "attendance" : "field_trip",
      });
    }

    await db
      .update(reportTracking)
      .set({
        lastTier: newTier,
        deadlineDate: deadline,
        lastComputedAt: asOf,
        updatedAt: new Date(),
      })
      .where(eq(reportTracking.id, r.id));
  }

  await writeAudit(db, ownerId, "escalation_recompute", null, {
    recomputed: rows.length,
    transitions,
  });
  return { recomputed: rows.length, transitions };
}

export interface FieldTripRow {
  id: string;
  studentYearId: string;
  sid: string;
  name: string;
  tripDate: string;
  startDate: string | null;
  endDate: string | null;
  postReportSubmitted: boolean;
  tier: ReportTier;
  deadlineDate: string | null;
  /** 마감까지 남은 수업일(지났으면 음수). 마감을 모르면 null. */
  remainingSchoolDays: number | null;
  /** 10수업일째가 학년도를 넘어가 학년말 마지막 수업일로 당긴 마감인가. */
  deadlineYearEnd: boolean;
}

/**
 * 교외체험 사후보고서 목록(학생·티어·마감 포함, 체험일순).
 * 마감·티어는 추적 스냅샷이 아니라 학사일정으로 직접 계산한다 — 스냅샷은 일일
 * 재계산이 채우는 값이라 그 사이엔 비어 있거나 낡을 수 있다(미제출 탭과 같은 방식).
 */
export async function listFieldTrips(
  db: DB,
  ownerId: string,
  opts?: { limit?: number; offset?: number; asOf?: Date },
): Promise<FieldTripRow[]> {
  const cal = await db
    .select({ date: schoolDayCalendar.date })
    .from(schoolDayCalendar)
    .where(
      and(
        eq(schoolDayCalendar.ownerId, ownerId),
        eq(schoolDayCalendar.isSchoolDay, true),
      ),
    );
  const sortedSchoolDays = cal.map((c) => c.date).sort();
  const today = (opts?.asOf ?? new Date()).toISOString().slice(0, 10);
  const q = db
    .select({
      id: fieldTripReports.id,
      studentYearId: fieldTripReports.studentYearId,
      sid: studentYears.sid,
      name: studentYears.name,
      tripDate: fieldTripReports.tripDate,
      startDate: fieldTripReports.startDate,
      endDate: fieldTripReports.endDate,
      postReportSubmitted: fieldTripReports.postReportSubmitted,
      tier: reportTracking.lastTier,
    })
    .from(fieldTripReports)
    .innerJoin(studentYears, eq(fieldTripReports.studentYearId, studentYears.id))
    .leftJoin(reportTracking, eq(reportTracking.fieldTripId, fieldTripReports.id))
    .where(eq(fieldTripReports.ownerId, ownerId))
    .orderBy(fieldTripReports.tripDate)
    .$dynamic();
  const rows = await applyPaging(q, opts);
  const days = FIELD_TRIP_POST_REPORT_DEADLINE_SCHOOL_DAYS;
  return rows.map((r) => {
    const base = r.endDate ?? r.tripDate;
    const deadline = reportDeadline(sortedSchoolDays, base, days);
    const remaining =
      deadline != null ? remainingSchoolDays(sortedSchoolDays, today, deadline) : null;
    const tier: ReportTier = r.postReportSubmitted
      ? "normal"
      : remaining != null
        ? computeTierFromRemaining(remaining)
        : ((r.tier ?? "normal") as ReportTier);
    return {
      id: r.id,
      studentYearId: r.studentYearId,
      sid: r.sid,
      name: r.name,
      tripDate: r.tripDate,
      startDate: r.startDate,
      endDate: r.endDate,
      postReportSubmitted: r.postReportSubmitted,
      tier,
      deadlineDate: deadline,
      remainingSchoolDays: remaining,
      deadlineYearEnd: isYearEndDeadline(sortedSchoolDays, base, days, deadline),
    };
  });
}
