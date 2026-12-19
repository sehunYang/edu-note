import { describe, expect, it } from "vitest";
import {
  isYearEndDeadline,
  nthSchoolDayAfter,
  remainingSchoolDays,
  reportDeadline,
} from "./escalation";

/** from~to 평일(월~금)을 수업일로, skip 에 든 날은 뺀다. */
function weekdays(from: string, to: string, skip: string[] = []): string[] {
  const out: string[] = [];
  const d = new Date(from + "T00:00:00Z");
  const end = new Date(to + "T00:00:00Z");
  for (; d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const s = d.toISOString().slice(0, 10);
    const w = d.getUTCDay();
    if (w >= 1 && w <= 5 && !skip.includes(s)) out.push(s);
  }
  return out;
}

// 2026학년도 학사일정(실데이터 모양): 12/31 까지 수업 → 겨울방학 → 2/2~2/4 등교 → 종업.
// 다음 학년도(2027-03~) 학사일정은 아직 없다.
const Y2026 = [
  ...weekdays("2026-11-02", "2026-12-31", ["2026-12-25"]),
  ...weekdays("2027-02-02", "2027-02-04"),
];

describe("reportDeadline — 신고서 마감(학년도를 넘으면 학년말 마지막 수업일)", () => {
  it("학년도 안에 N번째 수업일이 있으면 그 날", () => {
    // 11/2(월) 체험 종료 → 이후 10수업일 = 11/16(월).
    expect(reportDeadline(Y2026, "2026-11-02", 10)).toBe("2026-11-16");
    expect(reportDeadline(Y2026, "2026-11-02", 10)).toBe(
      nthSchoolDayAfter(Y2026, "2026-11-02", 10),
    );
  });

  it("12월 말 체험: 10수업일째가 다음 학년도 → 학년말 마지막 수업일(2/4)", () => {
    // 12/28 종료 뒤 수업일은 12/29·30·31, 2/2·3·4 의 6일뿐.
    expect(nthSchoolDayAfter(Y2026, "2026-12-28", 10)).toBeNull();
    expect(reportDeadline(Y2026, "2026-12-28", 10)).toBe("2027-02-04");
    expect(isYearEndDeadline(Y2026, "2026-12-28", 10, "2027-02-04")).toBe(true);
  });

  it("다음 학년도 학사일정이 들어와 있어도 학년도를 넘기지 않는다", () => {
    const withNext = [...Y2026, ...weekdays("2027-03-02", "2027-03-31")];
    expect(nthSchoolDayAfter(withNext, "2026-12-28", 10)).toBe("2027-03-05");
    expect(reportDeadline(withNext, "2026-12-28", 10)).toBe("2027-02-04");
  });

  it("출결 신고서(5수업일)도 같은 규칙", () => {
    expect(reportDeadline(Y2026, "2026-12-23", 5)).toBe("2026-12-31");
    expect(reportDeadline(Y2026, "2027-02-02", 5)).toBe("2027-02-04");
  });

  it("기준일 뒤 같은 학년도 수업일이 없으면(학사일정 없음) 기존처럼 null", () => {
    expect(reportDeadline([], "2026-12-28", 10)).toBeNull();
    expect(reportDeadline(Y2026, "2027-02-10", 10)).toBeNull();
  });

  it("학년도 경계 = 3/1 (1·2월 기준일은 직전 학년도)", () => {
    const days = weekdays("2027-01-04", "2027-03-31", weekdays("2027-01-11", "2027-02-26"));
    // 1/8(금) 기준, 같은 학년도 남은 수업일 = 없음(1/11~2/26 방학) → 3월은 다음 학년도.
    expect(reportDeadline(days, "2027-01-08", 5)).toBe("2027-03-05");
    expect(reportDeadline(days, "2027-01-06", 5)).toBe("2027-01-08");
  });
});

describe("remainingSchoolDays", () => {
  it("마감 전엔 (오늘, 마감] 수업일 수, 지나면 음수", () => {
    expect(remainingSchoolDays(Y2026, "2026-12-19", "2027-02-04")).toBe(11);
    expect(remainingSchoolDays(Y2026, "2027-02-04", "2027-02-04")).toBe(0);
    expect(remainingSchoolDays(Y2026, "2026-12-31", "2026-12-29")).toBe(-2);
  });
});
