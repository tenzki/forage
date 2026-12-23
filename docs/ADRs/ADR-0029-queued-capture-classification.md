# ADR-0029: Classify Inbox Captures in a Queued Job

- **Status:** Accepted
- **Date:** 2026-11-11

## Context

An Inbox capture can match an automation policy whose skill is chosen by a dispatcher model. The model call first ran inside the capture transaction, holding the outline lock for up to 15 seconds. It was then moved after commit but still awaited, so the HTTP response waited for a provider, and a process exit in that window lost the automation for that capture.

## Considered Options

1. **Keep the awaited call after commit** — simple, but slow and lossy on restart.
2. **Admit a normal run whose first step classifies** — reuses the run queue, but mixes two lifecycles and shows a run that may turn out to be nothing.
3. **A dedicated job table claimed by the existing worker** — one small table, same lease pattern as runs.

## Decision

We use option 3. A capture that needs a dispatcher inserts a row into `capture_classifications` in the capture transaction, which makes no outbound call. The agent worker claims the job with a lease, calls the classifier, and admits runs idempotently on `(outline_id, trigger_identity)`. Attempts are bounded; a job whose attempts are exhausted is recorded as failed and the capture is kept. Policies with a fixed skill still admit their run in the capture transaction.

Every OAuth and model request made by the server outside a Pi turn has a deadline.

## Consequences

### Positive

- The capture response does not depend on a provider.
- A restart between capture and classification loses nothing: the job is claimed again.
- Classifying twice admits once.

### Negative

- Runs for dispatcher policies appear shortly after the capture instead of with it.
- One more table and one more claim query in the worker loop.
- Model calls inside a Pi turn are still bounded by the run's abort signal, not by a per-request deadline.
