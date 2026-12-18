# Hours Performance

This module sits alongside Points Performance. Its only attendance input is the same local-day session list that feeds Team Timesheet. It never updates clock records, payroll, schedules, legacy points or their locks.

## Getting started

1. Apply the dedicated performance_hours migration before releasing the matching app. It expects the existing Supabase auth, staff directory, verification code and reporting-week schema. No existing hours or points are converted. The rollout should start with a small team.
2. Open Performance → Hours Performance with a staff email account. The hours service requires an email code because the existing Supabase browser session does not identify an individual employee. The proof lasts up to eight hours in memory and clears at sign-out or reload. PIN and preview sessions cannot open records.
3. In Settings set dated contract hours for part-time staff, non-production roles and exceptional weeks. The default is 40 hours per person. Zero excludes capacity for that interval. This is scheduled paid time, not a payroll reconciliation. Each calendar day carries one seventh of its weekly rate.
4. Team leads and department heads see their teams by organization membership. Super Admins can delegate planning and review separately. A planner can allocate work within scope. An employee claims only their own work. An independent reviewer approves, returns or records client feedback.
5. Enter sold hours once in Capacity → Add incoming job. Allocate from that row. Assign work directly only for a separate job outside the intake list. Use a distinct milestone for each weekly share of a longer job. Removing a pending allocation restores its hours. A direct assignment and a separately recorded intake for the same job would overstate demand.
6. Assignments count on the planned work date. The reviewer confirms the actual completion date, including accepted resubmissions. This date determines earned hours and lateness. Enter corrections with reasons. Reopening removes credit until reapproved. Approved hours can never exceed the assigned budget.

## Reading a staffing report

Capacity minus allocated hours shows individual availability. Demand equals allocated hours plus the undistributed remainder of incoming jobs. A positive team balance is potential room for sales. A negative balance is uncovered demand. The full-time equivalent uses 40 hours per seven calendar days. Full-team coverage can hide overload on an individual. Use the weekly grid to redistribute work before considering headcount.

The eight-week view includes the current week. The outlook calls for closer review when at least three quarters of four or more full scheduled weeks point in the same direction. This is a planning heuristic. Missing bookings, skills, leave, incomplete department mappings and partial visibility can change the conclusion. Group membership uses today's active roster, including for past periods. Shared employees count once company-wide but can appear in several team views. Avoid adding team totals. Record weekly changes in availability separately.

Hours, calendar-day lateness, internal check count and client error severity are separate measures. Early and on-time deliveries are green, one day late is yellow and two or more days late are red. Passing on check one or two is green, three is yellow and four or more is red. Client scope changes have no error penalty. Client errors use the latest reviewer classification per milestone, with previous decisions in History. These indicators do not automatically change pay or remove approved hours.

## Verification

The capacity report labels hours as unbooked when no jobs are recorded. Weeks without bookings prompt a check of job intake before any recommendation about hiring or sales. An interrupted report can retry once within 45 seconds. Changing periods cancels the old request. Verification, assignment, claim and decision requests never retry automatically. If a save cannot be confirmed, refresh the report before submitting again.

- Run the ordinary repository test suite after the worker build. Hours calculation tests can also run separately with `node --test tests/performance-hours.test.mjs`.
- Run `node tests/hours-sandbox.mjs | psql -v ON_ERROR_STOP=1` on a test database with the standard anon and authenticated roles. The script emits a transaction with synthetic accounts, two temporary test schemas and rollback. Do not execute the SQL fixture directly.
- Run `node tests/hours-ui.smoke.mjs out` against a static QA build with a dummy Supabase URL under supabase.co and a dummy key. The test intercepts the API and assets, uses synthetic identities and blocks external connections. Set PLAYWRIGHT_PACKAGE and CHROME_PATH when not using standard Playwright installation paths.
- Before a production launch, test an actual staff code, a lead and a reviewer on staging, then reconcile the roster and capacity settings. Reverting the app leaves the isolated hours tables intact.
