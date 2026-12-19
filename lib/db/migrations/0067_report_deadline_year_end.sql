-- 0067_report_deadline_year_end.sql — 학년도를 넘는 서류 마감은 학년말 마지막 수업일.
-- recompute_report_tracking() 을 0062 에서 재정의한다.
--
-- 문제: 마감 = 기준일 이후 N번째 수업일(출결 5·교외체험 사후보고서 10)인데, 12월 말
--   체험처럼 N번째 수업일이 다음 학년도로 넘어가면 그 학년도 학사일정이 아직 없어
--   deadline_date 가 null 이 됐다. 화면에 마감이 안 뜨고, 남은 수업일을 '마감 수업일 수
--   − 경과 수업일'로 세니 학년말이 다가와도 계속 정상으로 남았다.
-- 규칙(TS lib/db/queries/escalation.ts reportDeadline 과 동치):
--   N번째 수업일이 기준일의 학년도(3/1 ~ 익년 2월 말) 안이면 그 날, 아니면 기준일 이후
--   같은 학년도의 마지막 수업일(출결은 학년말에 마감된다). 학년도 안에 기준일 뒤 수업일이
--   없으면 N번째 수업일(없으면 null) — 0062 와 같다.
--   티어는 마감을 알면 오늘~마감 남은 수업일로(미제출 화면 remainingSchoolDays 와 동치),
--   모르면 0062 처럼 마감 수업일 수 − 경과 수업일.
-- 데이터 변경 없음(함수 교체 + 스냅샷 1회 재계산). idempotent.
-- ⚠ 커스텀 SQL(드리즐 저널 외) — scripts/migrate.mjs 가 적용.

create or replace function recompute_report_tracking() returns void
language sql
as $$
  update report_tracking rt
  set
    last_tier = sub.tier,
    deadline_date = sub.deadline,
    last_computed_at = now(),
    updated_at = now()
  from (
    select
      x.id,
      x.deadline,
      case
        when x.submitted then 'normal'
        when x.remaining >= 3 then 'normal'
        when x.remaining = 2 then 'warning'
        else 'critical'
      end::report_tier as tier
    from (
      select
        y.id,
        y.submitted,
        y.deadline,
        case
          when y.deadline is null then y.deadline_days - y.elapsed
          when y.deadline >= current_date then (
            select count(*)::int
            from school_day_calendar s
            where s.owner_id = y.owner_id
              and s.is_school_day
              and s.date > current_date
              and s.date <= y.deadline
          )
          else -(
            select count(*)::int
            from school_day_calendar s
            where s.owner_id = y.owner_id
              and s.is_school_day
              and s.date > y.deadline
              and s.date <= current_date
          )
        end as remaining
      from (
        select
          rt2.id,
          rt2.owner_id,
          coalesce(ar.report_submitted, ft.post_report_submitted, false) as submitted,
          d.deadline_days,
          c.sd_count as elapsed,
          case
            when n.nth is not null and n.nth <= ye.year_end then n.nth
            else coalesce(l.last_in_year, n.nth)
          end as deadline
        from report_tracking rt2
          left join attendance_records ar on ar.id = rt2.attendance_record_id
          left join field_trip_reports ft on ft.id = rt2.field_trip_id
          cross join lateral (
            select coalesce(ar.date, ft.end_date, ft.trip_date) as base
          ) b
          cross join lateral (
            -- 마감 수업일 수: 출결 신고서=5, 교외체험 사후보고서=10.
            select case when rt2.field_trip_id is not null then 10 else 5 end
              as deadline_days
          ) d
          cross join lateral (
            -- 기준일이 속한 학년도의 마지막 날(익년 2월 말, 윤년 자동).
            select (make_date(
              extract(year from b.base)::int
                + case when extract(month from b.base) >= 3 then 1 else 0 end,
              3, 1) - 1) as year_end
          ) ye
          cross join lateral (
            -- 기준일 이후 N번째 수업일(없으면 null — 행은 남는다).
            select (
              select s.date
              from school_day_calendar s
              where s.owner_id = rt2.owner_id
                and s.is_school_day
                and s.date > b.base
              order by s.date
              offset (d.deadline_days - 1) limit 1
            ) as nth
          ) n
          cross join lateral (
            select max(s.date) as last_in_year
            from school_day_calendar s
            where s.owner_id = rt2.owner_id
              and s.is_school_day
              and s.date > b.base
              and s.date <= ye.year_end
          ) l
          cross join lateral (
            select count(*)::int as sd_count
            from school_day_calendar s
            where s.owner_id = rt2.owner_id
              and s.is_school_day
              and s.date > b.base
              and s.date <= current_date
          ) c
        where b.base is not null
      ) y
    ) x
  ) sub
  where rt.id = sub.id;
$$;

-- 낡은 스냅샷(학년도를 넘는 마감 = null)을 즉시 새 규칙으로 갱신.
select recompute_report_tracking();
