# Storage work attribution

## Owner-thread reads during a blocked callback

The existing owner-task watchdog samples the main thread while its event loop is blocked.
For a block lasting at least 500 ms, it also reports the main thread's read-call count,
read characters, and disk-read bytes between the first detected block sample
and the first sample after the loop resumes. It reads `/proc/<pid>/task/<pid>/io` from the
watchdog thread, never from the owner loop; no SQL text, parameters, file paths, or process
arguments enter the record. A still-blocked record at five seconds carries the same
partial counters. Missing or resetting procfs counters are reported as unavailable.

The first roughly 200 ms is unobserved, and the end sample can include work after the
loop resumed. Read calls include every read-family syscall on that thread, while disk
bytes omit page-cache hits. These are approximate block-level deltas, not per-syscall
latency. While a native statement runs, the owner publishes its content-free fingerprint
and invocation version through shared integers. At the watchdog's existing 500 ms sample
cadence, it also reads the main thread's I/O counters and retains at most 40 samples.
The blocked record reports the longest contiguous sampled statement, its fingerprint,
sample span and cumulative read-call/physical-byte timeline. A flat read-call count
across repeated D-state read samples supports a small number of slow reads; continuing
growth supports many reads. The sampled interval excludes the beginning and end of the
statement, may be truncated after 40 samples, and cannot identify a page, device or
competing workload. No SQL, values, syscall arguments or file paths enter the record.
The watchdog performs every procfs read, never the owner loop. Keep physical WAL sync
timing and owner statement timing as separate intervals; do not add overlapping delays.

The minute-by-minute legacy turn-status recovery pass uses a partial index of
pending turns. It still retries historical pending statuses, while an empty pass
reads no retained turn rows. This keeps a large native session history out of
the interactive owner's periodic ledger scan. The index is created after the
legacy status column during schema upgrade; the query continues to filter its
historical Slack eligibility rules.

Slow Inbox topic mutations include a content-free breakdown of input retention: payload
serialization, existing-action lookup, cancellation lookup, insertion, readback and the
inner transaction boundary. The outer topic transaction's remaining time is reported
separately. These timings are emitted only when a topic mutation exceeds 250 ms, so a
slow writer-lock wait or disk write can be distinguished from topic computation without
logging the action payload or SQL values. A slow inner transaction does not by itself
identify a competing writer; compare the phase with owner loop lag and ledger worker logs.

## Startup transaction ownership

`state.ts` first creates the early provider-usage, pause and focus-control tables and
their seed rows in one immediate transaction. It then creates the base ledger schema
in another immediate transaction and batches legacy column/index upgrades separately. Multi-statement
`db.exec` alone does not group SQLite commits: without these boundaries, a fresh
ledger pays a durable commit for each schema mutation. Nested migration transactions
remain savepoints, including when the deployment migrator already owns the writer.
Read executors skip all schema batches. No journal or synchronous setting is weakened.

The legacy batch ends before `initializeSessionOwnerSchema`, which switches foreign
keys before entering its own transaction for table rebuilds. Wrapping that call in
the new batch would make SQLite ignore its foreign-key setting. Search initialization
also retains its existing transaction owner.

On October 10, candidate `48b5b4208f0ade861458d47ab59adcd634e6b4d9` failed its
45-second topic projection lifecycle deadline. The retained deployment journal shows
owner imports consuming 36,836 ms and 41,065 ms on two preparations; the latter
started its worker at 41,785 ms. The earlier attempt projected creation and rename,
then reached the restart checkpoint too late to wait for the existing ten-second lease.
The confirmed startup defect is per-statement schema commits; their contribution to
those import intervals was not separately timed. Batching removes that amplification
without extending deadlines, changing scratch isolation, or skipping lifecycle work.
This repair was committed without tests or reviews under the incident's explicit
policy; the external supervisor and detached controller own subsequent validation
and activation evidence.

The October 16 candidate `2bdcdfbe1b9263351c591d3fb415c906bcb8fd69` exhausted
the accepted-input admission child's 30-second deadline after `owner-loaded` and
before `queue-verified`. Its successful queue claim at 04:45:34.575 UTC took 582 ms,
580 ms outside the measured claim work. During the same preparation, the serving
owner reported disk syncs of 1,001–2,040 ms; subsequent deployment transactions
reported 1,385 ms and 2,994 ms in commit with zero writer-acquisition wait. This is
evidence of slow durable storage, not a failed request-custody assertion.

The early control schema had remained outside the existing startup batches: nine
table creations and two seed inserts each committed independently on a fresh ledger.
Its new immediate transaction reduces those eleven durable commits to one. The
defect predates this candidate's request-routing changes. Exact import and individual
schema timings were not retained, so its share of the deadline and completion under
the corrected batching remain unmeasured. The existing admission fixture, scratch
configuration, deadline and foreign-key migration boundary are unchanged. This
incident's repair runs no tests or reviews; the supervisor and detached controller
own validation, integration and installed health proof.

### Presentation worker startup

The presentation worker installs its base schema, compatibility upgrades and all
five prepared-store schemas in one immediate transaction on `presentation.db`.
Its busy timeout and WAL selection precede that transaction. Constructor-local
transactions remain savepoints; any failure rolls back the entire schema batch.
The canonical ledger connection remains physically readonly, and lease acquisition,
page processing and ready checkpoints retain their existing boundaries. Neither
SQLite durability settings nor lifecycle deadlines change.

### Presentation worker ledger reads

The worker's reads of the canonical ledger run off the owner loop but share its page cache: a
read that scans the event table displaces the pages the owner's own statements need. A changed
Inbox request finds its posts through each session's `(session_id, kind)` index entries
(`bot/src/request-posts-sql.ts`), never by kind and request across all events; the build's
storage observation check refuses a plan that scans events
([record](../incidents/2026-11-24-inbox-request-change-scanned-every-ledger-event.md)).

### Presentation search write budget

The large trigram search index uses explicit FTS5 maintenance. Its automatic
incremental and immediate crisis merges are disabled; the presentation worker
merges at most about 512 FTS pages after 250 indexed changes or ten seconds,
whichever comes first, between replay batches.
This keeps a source event's search write proportional to its changed document.
Topic projections follow the same rule. One router-session update can dirty
hundreds of dependent topics, but the worker first computes the complete topic
row, child rows, dependencies, attention, and retained detail references. A
stored fingerprint of that result suppresses all SQLite writes when the result
is identical. A changed topic replaces its child rows; its FTS rows change only
if searchable text changes. The fingerprint is a derived-store optimization,
not a source-ledger revision or a reason to skip dependency evaluation. Old
rows are fingerprinted as they are next visited.
The worker owns the maintenance transaction and lease, so a stopped worker does
not create a separate writer. The crisis threshold is set beyond practical
segment counts; the periodic bounded merge owns maintenance. Inspect the worker
process's `/proc/<pid>/io` `write_bytes`
before and after installation, with the owner journal's per-minute write totals
as the longer-window check. A database file's stable size does not imply low I/O:
FTS can rewrite existing pages and its WAL can checkpoint them.

On November 1, a bounded seek into `prepared_search_text_data` found a live
trigram segment with 646,284 FTS pages (about 2.5 GiB). The corresponding
topic-search segment was under 100 pages, and recent changed topics held at
most hundreds of KiB of chunks in the sampled window. At 20:59 UTC, 41 new
ledger messages held only 0.05 MiB of text while the worker was in a reported
4.8 GiB/min burst. The precise source-event to disk-write attribution was not
available from the live worker, so an isolated FTS5 reproduction held input
constant: inserting 2,500 distinct 4 KiB documents wrote 675,004,416 bytes
with default merge settings, versus 193,249,280 bytes in insertion calls with
automatic merging disabled and a bounded merge every 20 documents. The bounded
maintenance itself wrote 443,445,248 bytes, for 636,694,528 bytes in total:
this moves work out of event insertion, rather than eliminating it. The largest
single insertion wrote 7,909,376 versus 1,908,736 bytes. SQLite's FTS5 contract
explains the mechanism: automatic merge work runs inside index mutations, and
the default crisis merge completes whole segments immediately. These numbers
identify the search index as the observed amplification path; they do not claim
that every byte in the original incident came from it.

Candidate `17db53ff96cad321132414617d30cae5f040a1db` reached owner-loaded at
2,669 ms, started the worker at 2,704 ms, then exhausted the 20-second first-checkpoint
wait at 22,715 ms. The retained journal error was `Projection did not reach canonical
head 1; worker=running` with empty worker stderr. SIGKILL came from fixture cleanup
after the timeout, not a preceding worker crash. The worker still performed its
schema mutations as individual autocommits, including the five projection constructors.
That confirmed write amplification is removed by the shared transaction rather than
by extending the wait or relaxing durability. Nearby owner journal records also show
low-CPU storage stalls, but the failed child discarded stdout and retained no schema
or syscall timings: attribution of its full wait to schema commits remains an inference.

The worker emits bounded, content-free `presentation_worker_schema` records at
`starting` and `ready`, with its PID and completion elapsed milliseconds. These
separate schema startup from the existing lease/projection health observations in
the application journal; they do not claim that a prepared generation is ready.
The lifecycle fixture currently discards worker stdout, so those records are not
part of its retained failure stderr. This correction was committed without running
tests or reviews; integration and activation proof remain with the external supervisor
and detached controller.

## Write results and observation

Ledger writes pass through `ledgerWriteResults` before observation. Its mutation result counts
only directly changed rows, using SQLite `changes()` synchronously on the same connection.
Bun's raw `.run().changes` also counts trigger writes: presentation journaling made one claimed
turn report three changes, so the queue committed it as running but returned no claim. The
adapter preserves journal triggers, transaction ownership and insert identity while making
existing exact-one lease checks valid. Standalone writers that open the canonical ledger,
including service notices, project registration and deployment controls, use the same adapter;
the release check refuses every new writable `bun:sqlite` constructor unless it is directly
wrapped by `ledgerWriteResults` or matches one registered non-ledger/isolated-fixture
constructor expression in its exact file. It recognizes default, named (including renamed), and
namespace constructor imports and checks the candidate application
before sealing; the preactivation application check also verifies a distinct control-source
commit. The registry is in `bot/scripts/ledger-constructor-check.ts`. The check is static:
it does not prove the runtime value of an exception's destination variable, so review any
change to an exception's path provenance with its registration.
Telemetry stays separate from this write-result contract. See the October 8 dispatch incident.
The presentation release gate runs `dispatch-claim-fixture.ts` against an isolated canonical
ledger with the real journal triggers: the shipping queue coordinator must hand one claimed
turn to a recording runner exactly once, retain its owner and dispatch attempt, and find no
second claim. No provider starts. The gate uses only the canonical connection; a separate
raw Bun count comparison no longer writes and rolls back before the authoritative claim.
That diagnostic connection had SQLite's default auto-checkpoint enabled, bypassing the
canonical writer policy and adding disk work unrelated to proving dispatch. Its constructor
exception is removed too. The 15-second child deadline and journal assertions are unchanged.

The shared ledger connection is wrapped by `observedDatabase` in `state-database.ts`.
`observeStorageOperation` scopes synchronous database work through async request execution;
overlapping requests have separate counters. It does not create another connection, writer,
transaction boundary or query queue. Existing transaction and iterator ownership remain intact.

Each completed scope reports statement calls, database duration, returned rows, value bytes,
query failures and the slowest prepared-statement fingerprint. Only a truncated SHA-256 of
the statement is retained, never SQL, parameters or result text. `db_result_bytes` counts
UTF-8 strings, blobs and numeric values returned by the driver; it excludes object overhead,
column names and JSON escaping. It is neither process heap size nor response wire size.
`db_rows` means returned rows, not SQLite rows examined. Query plans and growth fixtures
remain necessary to detect scans returning few rows. Transactions themselves are not counted
as statements; statements executed inside them are. Iteration counts one call and each row
as consumed, including the time spent advancing it; early-exit finalization still belongs to
`ledgerRows`. Raw exec/run calls count time and failures but have no returned-row measurements.

Outside an observation scope, database calls retain normal behavior without result-size walks.
Prepared statement wrappers are weakly held. There is no growing query-history cache. Finished
scopes ignore later detached work; background work must establish its own explicit scope.
An observation sink failure increments `storageObservationFailures()` and never replaces a
successful command or its original failure. Callers expose this loss count in their telemetry.

The accepting loop additionally enables `storage-interval.ts`. Each loop probe consumes one
bounded interval of the ledger connection's synchronous storage occupancy, including background calls, preparation,
iterator advancement/finalization and transaction commit/rollback. Nested statements are counted
but their duration is not added twice to occupancy. Transaction duration includes its callback's
synchronous work; it is not a measurement of SQLite CPU alone. Other processes do not enable
this collector. There are no result-size walks outside the existing request scope.
Other SQLite connections (including meaning, capture and project databases) are not covered;
low recorded occupancy does not exclude a wait on one of those connections.

`owner_event_loop_lag.storage` reports calls, transaction count, occupied milliseconds,
observation failures and one slowest call of at least 25 ms. That call has a SQL fingerprint
(or null for a transaction), duration and at most eight bounded caller frames. It contains no
SQL, parameters or results. The interval resets even when the tick is fast. Caller detail is
retained in the local journal only; the hosted collector retains its existing allowlisted lag
fields. Compare occupancy with lag and process CPU, then use the exact installed bundle/caller
to locate the operation. A high occupancy does not distinguish disk contention from expensive
query execution by itself; the outside process/I/O evidence supplies that distinction.

For a slow transaction, `phases` splits time before its callback, in the callback, and after
the callback. It also records the longest observed statement inside that transaction with a
SQL fingerprint. This separates waiting before work from a slow statement and commit or
rollback work; a deferred transaction can acquire the writer during its first statement, so
writer-lock attribution still needs lock evidence. The index's own derived database is not
part of this ledger timing. On 2026-10-21 a watch delivery spent 13,860 ms in admission, but
the older single-duration record cannot establish which phase waited or name a lock holder.
The watch worker's `watch_delivered` record also reports `admission_ms` for the exact
watch, including successful fast admissions that do not create a loop-lag record.

This closes the October 8 attribution gap where 37 seconds of low-CPU blocking occurred with no slow
completed requests. Request timers begin after dispatch and cannot measure waiting before a
handler enters the loop. A read-only diagnostic copy also consumed live disk resources; see
the incident record rather than interpreting "read-only" as "no performance effect".

The release build runs `bot/scripts/storage-observation-check.ts`; it uses only its own in-memory
database. It checks overlapping async scopes, query errors, byte semantics, transaction behavior,
iterator finalization and sink failure, and reports large-result observation overhead. It never
imports the application ledger or configures a production state path. Instrumentation is not a
performance gate by itself: readers and releases must enforce their separate cost contracts.

The observed connection keeps the statement for every SQL text it is asked to `query()`
(least recently used out past 2,000). Bun's own `query()` cache holds 20, so with hundreds of
distinct queries nearly every call re-prepared its statement; that garbage grew the owner by
1-4 GB at a time until a full collection (heap census, 2026-11-04). `prepare()` still returns a
fresh statement.

Routine owner memory readings also export the observation-loss counter, with RSS, heap,
external and array-buffer sizes. They do not walk the heap when it is already large. The
external host observer owns process/swap/pressure evidence during a blocked event loop.

## Owner-loop pause evidence

The owner-task watchdog runs on a separate thread. When the owner's heartbeat is at least
200 ms late, it samples the main Linux thread every 500 ms and retains at most 40 samples.
The `owner_task_still_blocked` record at five seconds and the eventual
`owner_task_blocked` record include the sampled thread states, kernel wait channels,
syscall **numbers only**, and the sampled interval's CPU and runqueue-wait milliseconds.
These records stay in Concierge's local journal; they contain no syscall arguments,
addresses, request content or ledger values. A missing `/proc` file is reported as
unavailable and never affects the owner. The watchdog performs the reads itself, so
sampling cannot add synchronous filesystem work to the request loop.

Compare these fields with the same record's heartbeat delay and ledger occupancy.
Repeated sleeping states and one wait channel identify where the kernel found the
thread sleeping; a growing runqueue-wait counter supports scheduler delay. CPU time
and runqueue time are measured only between the first and last available samples,
which can cover less than the full pause. Point samples and wait channels do not
identify a lock holder or prove why a system call slept. A zero or unavailable
runqueue counter is not proof that the thread was always scheduled. For a suspected
ledger write stall, join this record to the release's exact phase and, if available,
the external host observer's storage and holder evidence before changing custody or
durability behavior.

An operator or outside sampler can ask the owner what it holds with `kill -WINCH <owner pid>`:
it writes live object counts by type and the allocator's statistics to
`$CONCIERGE_STATE_DIR/diagnostics/heap-census-<time>.json` (`owner-cpu-profile.ts`), at most once
in five minutes. Validated on a stand-in with the production Bun before use: 0.3 s of paused loop
at 1.2 GB and 0.7 s at 2.6 GB, no added memory. `~/workspace/agent-scripts/owner-ramp-sampler.sh`
sends it when the owner's memory crosses a chosen size.
# Interactive read refusal

## Execution isolation

The root request socket and authenticated peer listener belong to `foreground-gateway-worker`,
not the canonical application's event loop. `foreground-boundary-check.ts` walks its import
graph and refuses application storage, synchronous calls and direct console output. The shared
bounded logger owns its separate sink-backpressure check. Startup socket cleanup is asynchronous
and refuses a live listener; the gateway never takes a socket from another process.

`native-read-routes.ts` assigns each registered GET to a readonly executor, genuinely live owner
dependency or event stream. Two persistent read executors provide independent capacity when one
reader blocks. A finite response owns its slot through body completion; event streams have a
separate domain. Historical attribution (`/work-thread`) searches provider transcripts and is
classified as archival work. At most one reader can serve that class, and interactive reads
pass queued archives. Each class has its own 64-request admission budget: an archive flood
cannot consume the interactive queue or both executors. Health exposes class occupancy,
queue size and oldest waiting age. This reuses the two readers instead of adding another
process: installed evidence showed both slots scanning transcripts while a history read waited
about three seconds for admission. The queue retains at most 128 requests in total, and admission plus response share
the existing 20-second read deadline. A departing caller cancels its queued admission or drops
its response; already executing work retains its slot until it finishes. Only executor deadline
expiry retires that readonly executor, so its still-running synchronous call cannot capture the
next request and ordinary navigation does not repeatedly destroy warm readers. A command is forwarded
once to the canonical backend and is never killed or replayed when its response is lost.

The gateway generates `x-concierge-admission-id`. Delay records name the bounded route label,
admission wait, header wait and occupied readers. A slow canonical dependency is distinct from
read-capacity exhaustion. No request body, query string or credential belongs in those fields.
The supervisor ping still executes in the canonical process and includes read capacity; a live
gateway alone cannot make a blocked owner healthy. The gateway does not manufacture a response
when the canonical ping hangs: the outside supervisor retains its own unanswered-ping deadline
and recovery decision. Canonical request observations retain that
same admission identity. Read workers count every completion, error, slow read and elapsed time;
they log failures, reads of at least two seconds, and one in 100 ordinary completions. Their
current-process counters and bounded logger counters appear in the ping's reader health records.

Only the canonical startup creates the Inbox, runs migrations, starts background coordinators
or owns mutations. Read workers use physically readonly canonical connections. Account view
assembly happens there; live sign-in ephemera and an explicit fresh check cross private typed
ports to the credential owner, with unavailable state reported rather than invented. Thinkering's
independent authenticated admission continues to use the existing durable human-command ingress
([custody contract](HUMAN-COMMAND-INTAKE.md)); it is not another command queue.

The gateway and readers are declared application artifacts, resolved inside the same sealed
release. They end with the canonical process; Linux also enforces parent death in the kernel.
The release fixture blocks a private synthetic executor and checks the other reader continues,
then the composed acceptance exercises actual product routes and custody. It never pauses a
production process. Shared disk failure or exhausted execution capacity can still delay all
work; execution isolation does not manufacture durable storage availability.

The candidate-owned `presentation-release-check.ts` also runs the foreground import guard,
bounded-output source guard and composed 35-second stall/custody fixture. Earlier installed
builders already call this entrance before sealing, so the first upgraded release is checked.
Independent lifecycle children have separate scratch state and run alongside growth checks
inside the existing 90-second release envelope; each has bounded process-group cleanup.

Every owner GET route must match `presentation-reader-contracts.ts` or an exact named route in
`owner-get-policy.ts`; an unregistered route returns `READER_CONTRACT_REQUIRED` before invoking
its handler. The exceptions are existing control/exact-object entrances and explicitly named
legacy interactive reads. Each has a response cap, and the legacy entries are migration debt,
not a template for another page. `/sessions` is the unbounded whole catalogue and must be
removed after its peer consumer moves to prepared pages. `/sessions/:id` still embeds legacy
receipts; it cannot be treated as a cheap exact-object read. The exception table does not claim
those reads have bounded CPU cost or a growth fixture. New interactive reads require a prepared
contract and fixture; unknown old-style paths cannot become an accidental bypass.

A registered presentation route's database scope refuses
collection reads without a final SQL limit, iterators, writes, excess calls, returned rows or
returned value bytes. The encoded response has a separate byte budget. Refusal is a visible
503, never a silent truncation or full-history fallback. Its `owner_read_budget_refused` record
names the refused statement (fingerprint, method and the first 240 characters of SQL, never
bound values), the request's parameter names and the calling stack: on Nov 12 162 Threads reads
were refused for an unbounded collection with nothing naming which statement. These guards bound materialization and
expose misuse; they do not prove rows visited by SQLite, so release growth fixtures and query
plans remain required. The registry's limits belong to the owner and are shared by consumers.

Growth fixtures run only the branches their data reaches, so the build also runs a static reach
check (`bot/scripts/budgeted-read-reach.ts`). For each registered route it finds the owner's
dispatch branch, follows every call into this codebase through the TypeScript checker, and fails
on any SELECT `.all()`/`.values()` without a final LIMIT in reached code. Upkeep a read starts and
does not wait for runs through `outsideStorageReadBudget`, which leaves the read's budget at
runtime and is not followed by the check. A collection read that a budgeted page can never execute
is marked `outside budgeted reads: <why>` on its line. The check also proves itself on the Dec 8
failure: it places the unbounded share lookup from a311b74c back into the Inbox thread path and
must find it there (thnkr.ing failure case `thinkering-inbox-thread-refused-unbounded-share-lookup`).

Canonical requests record a normalized start and completion under one admission identity,
including actual encoded JSON response bytes. A blocked or crashed request therefore leaves a
start even when no completion can be logged. Concurrent calls to the same route retain separate
in-flight identities. Streams retain separate lifetime/transport observations.

The native communication and external-command handlers also record SQLite failures, including
their durability wait, through the bounded error sink. These records contain the operation,
SQLite code, transient classification and five bounded code frames, never submitted text or a full URL. Busy/locked
failures return 503 without retrying effects inside the handler. This closes the October 10
caller-visible `sessions post` lock error that previously returned 400 without a journal entry.
# Bounded owner collections

Saved messages, followed messages, waiting saved work, and the Lab's agent sessions and requests are separate indexed pages. Each page has a cursor and explicit coverage; the browser must offer continuation rather than treating the first page as the whole collection. The saved-work page fetches its sessions as one bounded batch and returns the session identity, address, provider, title and project needed to identify and control a saved turn. Full session views belong to the exact session read: expanding ten of them in this page exhausted its 128-call budget even after duplicate lookups were removed. The saved-work growth fixture exercises the whole response projection, not only its first turn query. A storage-budget refusal records the named route and limit reason in `owner_read_budget_refused`. Lab request membership follows the current project space of either participating session. A session move enqueues bounded reclassification slices in the presentation worker; the owner reads only the prepared request IDs and a fixed number of exact records. These reads have release fixtures at 100, 1,000, and 10,000 source rows and registered storage and response budgets. See `owner-collection-pages.ts`, `prepared-lab-requests.ts`, and the presentation reader registry.
# History changes and Lab display values

The legacy history-delta reader examines at most 200 new message versions, 200 non-message turn changes and 200 message actions after the client's cursor. It checks only the message IDs in that client's held page through indexed seeks. A larger burst asks for a fresh latest page; it never unions every historical message version. The build runs `history-delta-growth-fixtures.ts` at 100, 1,000 and 10,000 retained events and checks query plans. The selected history page still needs bounded previews and exact on-demand detail before the legacy exception can be retired.

The Lab's request list is assembled from bounded display values prepared outside the owner request path. The worker parses retained request and final-answer JSON, stores a fixed-size preview, and updates it on request or final-event changes. The owner reads up to 20 prepared values and compact session cards; it does not parse full retained request bodies. The Lab growth fixture includes an 8 MB request and exercises the same request assembler used by the route under the registered storage and response budgets.
