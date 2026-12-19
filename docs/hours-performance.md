# Hours Performance

This module sits alongside Points Performance. Its only attendance input is the same local-day session list that feeds Team Timesheet. It never updates clock records, payroll, schedules, legacy points or their locks.

## Getting started

1. Apply the performance_hours, hours_staff_session, hours_owner, hours_workboard and hours_indicators migrations in order. Deploy the staff-session Edge Function with JWT verification enabled. No existing hours or points are converted.
2. Open Hours Performance under Performance. Visibility is checked in the background with the staff ticket. A hidden account cannot load the page through a direct link. Larsa Control checks the normal work-email password on the server during sign-in and issues a ticket for that employee and browser session. The password is never saved by Hours. Keep me signed in controls whether the ticket can survive closing the browser. A sign-out clears it. Staff who already verified Hours can carry over an unexpired session on its original device. Older sessions without a server binding need one ordinary Larsa Control sign-in for protected records. Only the platform's sign-in policy can require email verification. PIN and preview sessions keep their existing restrictions.
3. In Settings set dated contract hours for part-time staff, non-production roles and exceptional weeks. The default is 40 hours per person. Zero excludes capacity for that interval. This is scheduled paid time, not a payroll reconciliation. Each calendar day carries one seventh of its weekly rate.
4. Only the designated owner manages Hours in Administration → Users & Access → Hours Performance. Roles, including Super Admin, do not grant access. Choose an employee and scope, then enable claiming, planning or review separately. Revocation blocks future requests immediately. Already open tabs check again on focus and every minute. An independent reviewer approves, returns or records client feedback.
5. Enter sold hours once in Capacity → Add incoming job. Allocate from that row. Assign work directly only for a separate job outside the intake list. Use a distinct milestone for each weekly share of a longer job. Removing a pending allocation restores its hours. A direct assignment and a separately recorded intake for the same job would overstate demand.
6. Assignments count on the planned work date. The reviewer confirms the actual completion date, including accepted resubmissions. This date determines earned hours and lateness. Enter corrections with reasons. Reopening removes credit until reapproved. Approved hours can never exceed the assigned budget.

## Private preview

The owner can open ?view=hours-performance&demo=1 or choose Sample data. An empty first report with no schedules opens the preview automatically. The example uses eight fictional employees through the end of the current reporting week, with a separate simulated Timesheet. Switch between Manager and Engineer and pick a fictional name to practice a handoff. For example, claim 7 of Mira's 10 Harbor Market hours, then select Sami as Manager to review it. The remaining 3 hours stay assigned. Reset sample or leave the page to discard practice changes. Sample downloads are labeled. Choose Live data for real assignments, schedules and reviews.

## Reading a staffing report

Capacity minus allocated hours shows individual availability. Demand equals allocated hours plus the undistributed remainder of incoming jobs. A positive team balance is potential room for sales. A negative balance is uncovered demand. The full-time equivalent uses 40 hours per seven calendar days. Full-team coverage can hide overload on an individual. Use the weekly grid to redistribute work before considering headcount.

The eight-week view includes the current week. The outlook calls for closer review when at least three quarters of four or more full scheduled weeks point in the same direction. This is a planning heuristic. Missing bookings, skills, leave, incomplete department mappings and partial visibility can change the conclusion. Group membership uses today's active roster, including for past periods. Shared employees count once company-wide but can appear in several team views. Avoid adding team totals. Record weekly changes in availability separately.

Hours, calendar-day lateness, internal check count and client error severity are separate measures. Early and on-time deliveries are green, one day late is yellow and two or more days late are red. Passing on the first check is green, the second is blue (standard), the third is yellow and the fourth or later is red. Gray means open or unrated. Client scope changes have no error penalty. Client errors use the latest reviewer classification per milestone, with previous decisions in History. These indicators do not automatically change pay or remove approved hours.

## Workboard and reports

- In Add My Hours, select an assignment or start a new entry. Drafts belong to the signed-in employee. Report time spent separately from the credit requested. A claim for new work only becomes booked after independent approval, including confirmation of the deadline. Entries for a closed week need an explanation.
- The planner can split the remaining sold hours among multiple members of the chosen team. All allocations are accepted or rejected together. An engineer can claim a portion of an assigned milestone before any returns. Resubmissions preserve the prior check count.
- The company view opens to all employees visible to the signed-in owner. Use the previous week, two weeks ago, this month or previous month shortcuts, or jump back up to 12 weeks or months. These controls respect the reporting week start. Each row aligns the separate delivery and work quality results by project. The width represents relative budget hours subject to a minimum label width. Use Compact for a dense period, or expand a person for exact details.
- Under Indicators, show or hide the client feedback row or a custom indicator. Open Manage indicators to add or archive a named measure as owner. A reviewer can set it during approval or change it afterward with a reason. Archived indicators retain their decisions in history. Client scope changes remain distinct from errors. No composite score reduces approved hours or combines delivery and quality.
- Select a rating under Results by indicator to drill down to the matching projects. Export work includes custom ratings on individual milestones.
- Reports support employee, project, team, department, week and month breakdowns with print and export. The annual panel uses the current roster through today and up to three earlier calendar years. The average only includes previous years with approvals. Check for incomplete records before interpreting the results.

## Verification

The capacity report labels hours as unbooked when no jobs are recorded. Weeks without bookings prompt a check of job intake before any recommendation about hiring or sales. An interrupted report can retry once within 45 seconds. Changing periods cancels the old request. Verification, assignment, claim and decision requests never retry automatically. If a save cannot be confirmed, refresh the report before submitting again.

- Run the ordinary repository test suite after the worker build. Hours calculation tests can also run separately with `node --test tests/performance-hours.test.mjs`.
- Run `node tests/hours-sandbox.mjs | psql -v ON_ERROR_STOP=1` on a test database with the standard anon and authenticated roles. The script emits a transaction with synthetic accounts, two temporary test schemas and rollback. Do not execute the SQL fixture directly.
- Run `node tests/hours-ui.smoke.mjs out` against a static QA build with a dummy Supabase URL under supabase.co and a dummy key. The test intercepts the API and assets, uses synthetic identities and blocks external connections. Set PLAYWRIGHT_PACKAGE and CHROME_PATH when not using standard Playwright installation paths.
- Check ordinary login, session restoration, sign-out, platform policy enforcement and role separation. A rollback to the original email gate also requires restoring its matching RPC entry point.
