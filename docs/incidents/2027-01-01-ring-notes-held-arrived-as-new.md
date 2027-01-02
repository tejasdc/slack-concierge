---
failure: Pebble ring notes held on the ring for over a day reached the Inbox as if just spoken, so agents acted on old requests as new.
date: 2027-01-01
fix_commits: []
cause_status: best-explanation
---

# Seven ring notes from before the party arrived at once, stamped as new

## What was seen

Between 10:34:50 and 10:35:33 PM Eastern on Jan 1, 2027, seven Pebble ring notes reached the
Inbox within 42 seconds. Their content (poster edits, the party theme, the Pixel Action button)
was from before the Dec 31 party; around 10 PM on Dec 31 he had said his ring requests might not
have gone through. Each carried its arrival time as its recorded time, no "arrived late" label
showed, and agents acted on them as new (report capture
c4dd477e8a057cae5f0ec5dee9255074e95e79e71ccf9a45044010b9e9a4631b).

## Cause

Confirmed from the capture ingress journal: no Pebble request reached the server between
10:19 UTC Dec 31 (the last prompt note) and 03:34:55 UTC Jan 2; the public certificate was valid
and the ingress answered other requests throughout. Each of the burst's requests was accepted on
its first attempt, 1–5 seconds after its `recordedAt` (`pebble_capture_shape`), where the
fourteen prompt notes of Dec 30–31 arrived 6–51 seconds after theirs.

Best explanation, not observed: the recordings stayed on the ring (or in the phone's Bluetooth
transfer) until 10:34 PM Jan 1. Pebble's app stamps `recordedAt` with the ring's button-press time
and falls back to the moment the phone created the processing task when the ring's transfer lacks
it (`buttonPressed ?: task.created`, coredevices/mobileapp `RecordingProcessingQueue.kt`). A
131-word note arriving 4.6 s after its timestamp cannot carry the press time, so the fallback was
used. The ring's own press time never reached the server; nothing here can recover it.

Our miss: the late label trusted `recordedAt` as the spoken time, so a held note with a fresh
fallback timestamp looked prompt.

## Fix

Ingress checks a physical bound: a webhook cannot arrive before the words were said, so a gap
shorter than the transcript takes at four words a second means `recordedAt` is not the press time.
Such a note is stored with `metadata.spokenTime: "unknown"`; the Inbox door reads "Pebble · held on
the ring, spoken some time before <arrival>"; the Inbox agent's input tells it the note may be
hours or days old and to check it is still current before acting; ingress logs
`pebble_capture_late`. The shape log now records the `X-Index-*` headers and, with signing on,
the app's own send time, so a later incident can separate a phone that waited from a network
that held the request.

## Acceptance scenario

- **Seed:** a Pebble route delivering to the Inbox session.
- **Action:** POST a 40-word transcription whose `recordedAt` is one second before now.
- **Expected:** the stored capture source has `metadata.spokenTime: "unknown"`, the Inbox message
  door reads "Pebble · held on the ring, spoken some time before …", and the journal has
  `pebble_capture_late` with reason `ring_time_not_press_time`. A 40-word note whose
  `recordedAt` is 30 s before now keeps its time and plain "Pebble" door.
- **Replayable offline:** yes
