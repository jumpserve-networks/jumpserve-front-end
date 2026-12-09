# Shared assessment details v1

The user authorized making recorded paper-assessment content readable by everyone.
Assessments no longer have a publication state, publishing action or separate
publication-dependent page. The four wizard steps describe their progress.
Historical report URLs under `/research-verification/assessments/<id>` and
`/research-verification/studies/<id>` redirect to the canonical assessment,
preserving queries. Older API responses may still carry a `published` field;
the client accepts and strips it, so it cannot affect rendering, navigation or
progress. The owner workspace no longer exposes a publish operation. Historical
records and API contracts are retained for compatibility; this change adds no
database grants or access to private files, ideas or owner editing controls.
Each `/research-verification/assessment/<id>` page shows paper metadata and the
owner's assessment wizard. The user removed Assessment status, Claim progress,
the assessment-record controls and Experiment Queue from this page. Queue data
is no longer requested or polled there. Public data APIs remain unchanged. The old
`/research-verification/new-assessment/<id>` route is a permanent redirect to this
canonical URL, preserving query parameters and historical job anchors. Paper metadata
refreshes every ten seconds. Saved `/experiment-queue` and module queue links with
`assessment=<id>` or `study=<id>` permanently redirect to that page. `job=<id>`
links preserve their job identity and anchor, but no longer display or focus a queue; repeated unrelated query values
are retained. Conflicting, repeated or malformed identities return 404 without
reading assessment data. The standalone queue page and sidebar entry are retired;
queue links without an assessment open `/research-verification/my-assessments`.
Dedicated intake can return multiple preparation tasks for independent source
chunks alongside the original root. These remain non-claim rows and do not
increase scientific claim counts. Inventory coverage stays incomplete until
every preparation task, including the root, is finished.
Legacy `view=private` links use the same shared view. This amendment replaces the
earlier owner-only prompt/history view. Research ideas are unaffected.

Gap experiment links use `/research-verification/assessment/<id>?gap=<gapId>`
and retain `run=<requestId>` for a sign-in return. They still require Google
authentication and backend owner checks. A pasted or prefetched URL cannot
authorize a launch; the existing one-time same-tab intent is required to resume
an action after sign-in.

## Assessment chat prompts

Apply the infrastructure migration `202612040001_jumpserve_assessment_chat_prompts.sql`
before releasing the database-backed chat drawer. It seeds one editable draft
for each step in `public.research_assessment_chat_prompts`. Update the `prompt`
for a step in Supabase to change the draft shown when its drawer loads. The
website reads the current draft through the Google-authenticated assessment
chat endpoint. The application has read access to the table, and a missing
draft leaves the chat box available for a custom question.

After an authorized deployment, run
`npm run verify:research:assessments:production -- <merge-revision>` to check the
exact production version, Table/Card views, assessment metadata, saved-link redirects,
sign-in return paths and desktop/mobile themes using public reads only.

The inventory at `/research-verification/assessments` defaults to Table view,
showing assessment/authors, status, initiator and submission date. `view=card`
shows the same records as cards. Both cards and table rows open the singular
`/research-verification/assessment/<id>` overview. `name` filters recorded titles,
authors and initiator display names, ignoring case, accents and repeated spaces.
It searches successive catalogue pages rather than only the displayed page.
`mine=1` uses authenticated owner membership. For signed-in users, All Assessments
also includes completed skill assessments from other accounts. The canonical
assessment page shows their validated results. Unpublished PDF downloads
require the owner's session. Links to the former Verifier steps open Step 5,
Experiment Results. View/name
choices survive pagination and scope changes; changing the name or scope resets
the cursor. These query parameters are shareable and survive reload/back.

The status field shows only the saved wizard step, without publication badges:
**Step 1 · Paper Upload** for an
upload reservation, **Step 2 · Paper Breakdown** while preparing or reviewing
the breakdown, **Step 3 · Experiment Steps** after confirmation while a plan is
pending or needs attention, and **Step 4 · Experiment Setup** when the plan is ready
or an older experiment workflow exists. **Step 5 · Experiment Results** appears
in the inventory when a shared JumpServe assessment includes recorded measurements.
Returning to an earlier wizard
screen does not undo saved progress. A single anonymous, bounded GET to
`/research-verification/api/assessment-progress?id=...` refreshes the displayed
page every ten seconds using only saved statuses. It reads no source text or
model responses and triggers no work. Deleted papers, ideas, unknown progress
and failed reads never receive an invented step; stale retained steps are labeled.

Filtered pages show ten matches using a short-lived catalogue snapshot scoped to
the viewer and search term. Search reads the saved and legacy catalogues in
parallel, using up to 150 saved records per request. Each page uses the last
displayed match as its keyset boundary. The same snapshot supports sorting and
moving between filtered pages. Missing bibliography uses the bounded metadata
endpoint with up to six concurrent reads. Filtering is bounded to 100 pages per
catalogue and 30 seconds. Failed or incomplete reads show an error.
This adds no database grants, model calls, assessment changes or write endpoints.

The same page embeds the four-step wizard for the authenticated paper owner,
including the saved breakdown, confirmation and hierarchical implementation
plan. Signed-out readers skip private intake reads; other signed-in readers
receive no owner controls. Public paper metadata remains available independently of
private intake loading or errors. Historical papers retain the existing review
and resume path. Viewing any step does not confirm scope or start experiments;
the execution step remains a placeholder. All writes retain Google/owner checks.

The retained public APIs expose task prompts, responses, evidence, usage, failed
calls, initial paper requests, task context, sources, protocols, configurations,
campaigns, checks, jobs, events, runs, published values, measurements, summaries,
scientific assessments, gaps, reviews, publication history and artifact metadata.
Their controls are no longer mounted on the assessment page.
Original private file downloads, account data, access credentials and private
storage locations remain protected. All mutations retain Google/owner checks.

Read-only APIs:

- `/research/studies/{id}/queue?public=1&records={kind}&after={uuid}&limit=25`
- `/research/studies/{id}/autonomy?public=1&task={task_id}&before={turn_number}`

Only explicit record kinds and paper/task identities are accepted. No anonymous
SQL grants, RLS changes, new tables, mutation RPCs or artifact-byte reads are
introduced. Profiles, owner/audit identity tables and arbitrary table selection
are unavailable. Model turns are loaded only after a reader opens them; ordinary
status polling does not repeatedly fetch full prompts or responses.

Record pages default to 25 rows, maximum 100. Turn pages return up to 10 rows and
report the recorded attempt counter separately. Readers exhaust small server
page caps, use monotone identity/attempt cursors and reject mismatched coverage.
Each transformed document is bounded to 4 MB, 100,000 nodes, depth 40 and 100,000
characters per text value. Oversized structures fail explicitly; text omissions
and redactions are counted and labeled. Missing responses and costs remain null;
recorded zero stays zero. Empty history with a nonzero counter is explicitly unknown.

Structured credential/account/storage keys and recognized secret/contact/path/URL
formats are redacted recursively. Plain bibliographic URLs without query credentials
remain visible. This is format-based protection, not complete privacy review of
arbitrary text. Original records remain unchanged; displayed hashes refer to
those originals, not transformed JSON or text. UI strings are escaped JSX and
plain JSON, never interpreted as HTML, instructions or executable experiments.

## Historical v9 development verification protocol

The browser campaign below records the earlier queue-based interface. Its page
assertions are historical after the user removed these sections. Current UI
checks use the assessment component tests and browser-free route verifier;
public queue and record components retain separate regression coverage.

Before the v9 browser campaign, require:

1. Backend identity/pagination tests: anonymous paper records and task histories,
   failed calls, original hashes, zero versus missing values, source URLs, small
   server caps, unknown kinds, idea denial and unchanged source bytes/objects.
2. Backend redaction/limits tests: nested credentials, account identities, private
   file paths, untrusted prompt text, missing/invalid records and structural bounds.
   Public reads must not call ownership checks, authentication, mutation RPCs or
   artifact-byte retrieval. Existing write denials remain tested.
3. Frontend tests: fixed anonymous GETs, no cookies/tokens, strict identity and
   cursor checks, unsupported selections, explicit transformation metadata,
   missing fields and legacy private-link normalization.
4. Production build/TypeScript and lint, recording existing unrelated warnings.
5. Actual Next page -> actual Python API -> synthetic store in a signed-out local
   browser: inspect all 12 fixture turns across pages, initial request, configuration
   units/zero/null, events, redacted credentials, missing turns despite a nonzero
   counter, legacy redirects, retained write sign-in paths and desktop/mobile
   light/dark views without overflow or page errors.

Commands: `npm test`, `npm run lint`, `npm run verify:research:public-queue`, and
`python3 -B -m unittest discover -s research_workflow/tests -v` in the backend.
For browser-free local routing checks, start Next and run
`npm run verify:research:assessment-routes -- http://localhost:6001`. This checks
legacy redirects, repeated queries, public metadata rendering without the removed sections, invalid identities
and exact follow-up sign-in destinations without fetching paper data or calling models.
Reports and failed attempts remain in `.test-artifacts/`. The implementer is an
AI reviewer, not an independent or human reviewer. No new scientific experiment
or model call is part of these checks; measured local charges are unavailable.
These are development regressions, not held-out scientific or live-auth validation.

No deployment is authorized by a routine editing turn. A later explicit release
must deploy the backend before the frontend, then verify production anonymous
detail reads and authenticated owner write controls when a legitimate session
is available. Original PDFs and private artifact storage are not made public.

## Local Codex assessment imports

Confirmed `local-codex-assessment-v1` bundles retain locally authored Steps 2–4
in immutable paper-review history and private, hash-verified artifacts. They have
no fabricated provider IDs, API calls, independent-review approvals or measured
experiment outcomes. Native API-generated drafts keep their existing quality gates.

The owner can view the imported bundle through the existing wizard. Other visitors
see a read-only projection on the same canonical assessment URL, with navigation
between Paper Breakdown, Experiment Steps and Experiment Setup. The shared
view explicitly labels local authoring and absent independent/sandbox review.
It does not load queues or mount owner actions, and cannot generate commands,
launch work or change scope. Undefined claim criteria remain blocked.

The projection selects only public descriptions, specifications, claim criteria,
source page numbers, plans and command blocks. Original paper text, quotations,
filenames, artifact identities, owner IDs and provider requests are omitted.
Recognized credentials, contacts and private paths are redacted. A command with
redactions cannot be copied as executable code; redacting setup also blocks its
dependent commands. This format-based filter is not a complete privacy review
of arbitrary text. Hashes embedded in a protocol identify unchanged originals.
An optional local-data outage does not prevent the existing paper header from
rendering. No schema changes, browser SQL grants or model calls are added.

After deployment, `npm run verify:research:local-assessments -- --revision <sha>`
checks the three imported assessment links, all saved steps, public privacy,
unchanged write authentication and desktop/mobile rendering. For local checks,
pass `--origin http://localhost:6001` instead of a revision.
