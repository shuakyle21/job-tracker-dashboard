# Spec: Accepted offer + finish the reporting work — V1

Status: approved

## Objective
1. **accepted-status**: the dashboard shows the accepted offer as an offer.
2. **reporting-docs**: the uncommitted weekly report, LLM cost log and README work gets merged.

They ship as two separate PRs, in that order, each branched from an up-to-date `main`.
`docs/readme-current-state` is not reused: its PR (#39) is already merged.

## Current behaviour
- The Feed row already has Status `Accepted`. No code knows that status, so the build treats it
  as stage 1. The row's Max Stage of 2 then draws it at "Employer replied", and Offer shows 0.
- `Accepted` has no rank in `n8n/merge-feed.js`, so it counts as 0. The next email matched to
  that application would overwrite it.
- The weekly report and LLM log nodes are uncommitted here but already exist in live n8n.
- Live n8n also has 7 nodes and several edits this repo lacks. Importing the generated ingest
  JSON would delete them.

## New behaviour

### PR 1: accepted-status
- `scripts/build.mjs`: `accepted` is stage 5, and is not counted as "still open".
- `templates/dashboard.html`: `accepted` gets its own colour in the status chart.
  The Funnel axis is pinned to 0: a non-zero Offer made it start at -2.
- `n8n/merge-feed.js`: `Accepted` ranks above `Offer`, so no email can replace it.
- Tests first: one in `scripts/test-merge-feed.mjs`, one edge row in `scripts/verify.mjs`.
- Regenerate the n8n JSON. DEPLOY.md's status-order note mentions `Accepted`.

### PR 2: reporting-docs
- Commit the existing edits to `.gitignore`, `DEPLOY.md`, `README.md`,
  `scripts/build-n8n.mjs`, `scripts/verify.mjs` and the regenerated ingest JSON.
- Ignore `.claude/` and `.idea/`. `.claude/` holds triage exports that must not go public.

### Live steps, each needing a separate OK
- Merge PR 1, which lets the next rebuild publish the offer.
- Paste the new code into the live **Merge Into Feed** node only. Never import the whole file.

## Commands
- Gate: `node scripts/verify.mjs`
- Merge tests: `node scripts/test-merge-feed.mjs`
- Regenerate: `node scripts/build-n8n.mjs`
- Fixture build: `FEED_FIXTURE=./sample-feed.json node scripts/build.mjs`

## Structure and style
Existing files only, following their lookup-table style, e.g. `"offer": 5,` then `"accepted": 5,`.

## Testing
- `Accepted` survives a later Applied, Rejected or Offer email.
- An `Accepted` row with Max Stage 2 counts at every stage up to Offer, and not as open.
- The matching ignores case; empty and unknown statuses behave as they do now.
- Existing fixture numbers stay the same (97 → 31 → 12 → 3 → 0).
- The page is checked in a browser at desktop width and 390px.

## Success criteria
- Both new tests fail before the change and pass after it. `verify.mjs` passes on both PRs.
- After merge, the live page shows Offer = 1. On the 2026-12-30 data the funnel goes from
  341 → 99 → 38 → 17 → 0 to 341 → 99 → 39 → 18 → 1.
- No company, role or email address appears in the PRs or on the page.

## Boundaries
- Always: run the gate before committing; edit n8n sources, never the generated JSON.
- Ask first: merging, changing live n8n, editing Airtable rows.
- Never: import the whole ingest JSON into live n8n; commit `.claude/` or real feed data.

## Out of scope (deferred)
- Bringing the live n8n edits back into the repo. It needs its own task.
- `video/STORYBOARD.md`: its numbers are from 2026-11-10 and the video lives in another repo.
- The "My 10x Solution" write-up. It stays local and is not committed.
- An "accepted" banner or a separate stage after Offer.
- Detecting acceptance from email. It stays a status set by hand.

## Open questions
None.
