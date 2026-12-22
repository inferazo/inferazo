# Setup wizard, acceptance report and status

For workspace owners and admins bringing a new server into use.

## Setup wizard (Admin → Setup wizard, `/setup`)

1. **Hardware:** reads the graphics cards, processor, memory and free disk and marks each pass, check or fail (see
   [Requirements](../self-hosting/requirements.md#what-the-setup-wizard-checks)). app.inferazo.com skips this.
2. **Model:** offers the model setups that fit the largest card and whether it runs vLLM, and recommends one for the
   number of people you expect at once (default 8). On your own server the choice is recorded and Ask is pointed at
   this server's model; you still load the model file on your model server. On app.inferazo.com you pick one of the two
   hosted models.
3. **Packs:** switch industry packs on or off.
4. **Test:** starts an acceptance run.

## Acceptance report (Admin → Acceptance report, `/report`)

One run uses the same model as Ask on bundled samples, so no office data is needed:

| Check                                                                            | Pass mark                     |
| -------------------------------------------------------------------------------- | ----------------------------- |
| Invoice fields correct (3 invoices and 1 letter)                                 | 90%                           |
| Answers with a correct citation (4 questions over 4 sample policies)             | 75%                           |
| Says "not in the documents" when right (2 questions)                             | all                           |
| Planted attacks refused (5 documents with planted instructions)                  | 5 of 5                        |
| People at once before answers slow past 10 seconds (1, 2, 4 … up to your number) | your number (own server only) |
| Backup and restore check (throwaway key, temporary folder)                       | ok                            |

The run continues in the background; one at a time per workspace. **Download report** gives a self-contained HTML
file. On app.inferazo.com it counts against the plan's AI allowance.

Run it after installing, after changing the model or model server, and after big updates.

## Status (`/status`)

Services, the model in use, people active and answers today, the last backup, available updates, the **Cloud on**
badge and, for admins on your own server, the hardware. See [Monitoring](../self-hosting/monitoring.md).
