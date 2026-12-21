# Meetings: recording in the room, the meeting bot, Zoom and Teams

Scribe turns a recording into a transcript and a note (README, "Scribe"). This page covers the ways a meeting gets
into Scribe: recording in the room, and the routes for online meetings.

## Record now (in the room, in the browser or on a phone)

Ask → Scribe → Record (`/scribe/record`). Nothing to install; it works in the phone's browser too.

- **Consent first.** Record stays off until the person ticks that everyone being recorded agreed. The consent is saved
  in the activity log ("Started recording in Scribe", then "Recorded consent to record" with the note).
- **Sent while it records.** The browser hands over a piece of the recording every 5 seconds and each piece is sent to
  the server at once (`PUT /api/scribe/live/<id>/pieces/<n>`), stored under the workspace's own folder
  (`tenants/<id>/scribe-live/<session>/<n>`). The page says how much is saved so far.
- **A dropped connection loses nothing.** Pieces stay in the tab until the server confirms them. While the connection
  is down the recording continues, the page says how much is waiting, and sending starts again by itself (at once when
  the browser reports it is back online). Stop asks the server which pieces it has and sends any it lacks before the
  note is written. If the server can't be reached when Record is pressed, the whole recording is kept in the tab and
  sent at the end, as before.
- **A closed tab or a dead phone.** What reached the server is kept for a day. The Record page lists it ("A recording
  was left unfinished") with two choices: write the note from what arrived, or throw it away. After a day with nothing
  arriving the worker's nightly pass deletes the pieces.
- **Pause / Resume.** Nothing said during a pause is recorded, sent or transcribed.
- **Live rough transcript.** Every 20 seconds the page also makes a short clip from the same microphone and sends it
  to `POST /api/scribe/live/<id>/preview`. The clip is transcribed by the install's speech service and dropped; it is
  never stored. If transcribing a clip takes longer than the clip lasts, the speech service can't keep up: the live
  transcript switches itself off for that recording and says so, and the note is still written at the end. A clip is
  skipped (not queued) while the speech service is busy with `STT_MAX_CONCURRENT` other jobs. `SCRIBE_LIVE_TRANSCRIPT=0`
  turns the live transcript off for the whole install (a CPU-only office server transcribing notes all day may want
  that). The live text is rough and is deleted when the recording is finished; the note's transcript comes from the
  full recording.
- **Then the normal note.** Stop joins the pieces in order into the note's recording (byte for byte what the browser
  recorded) and the usual Scribe job runs: transcript, note from the chosen template, review, approve, export. The
  same limits apply (60 minutes / 500 MB), the recording is deleted after 7 days.

Deploy: migration `0037_scribe_live` (table `scribe_live_sessions`, RLS). No new image, port or env is required. Behind
a proxy, pieces are about 40 KB each (64 kbit/s) and clips about 80 KB, far under any body limit.

Tests: `apps/web/test/live-recording.test.ts` (the browser sender against a stand-in server: order, retries, a
connection that stays down, refusals, resending what the server lacks) and `tests/integration/scribe-live.test.ts`
(the API against `next start` and the real speech service: consent, pieces out of order and repeated, missing pieces
named, byte-exact audio, a lost tab, the live clip transcribed and not stored, privacy between people and
workspaces, the nightly clean-up).

## Microsoft Teams through Microsoft Graph (the official route)

Ask → Scribe → Meetings. Two Teams routes exist side by side:

| Route                                               | How                                                                                                 | Needs                                                                                                                      | Good for                                              |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **Graph transcripts and recordings** (this section) | After the meeting, the office's own Entra app reads the transcript (or recording) Teams itself made | An app registration, admin consent, an application access policy; someone starts transcription or recording in the meeting | Meetings organised in the office's own Microsoft 365  |
| Guest in the web client (README, "Meeting bot")     | A visible browser guest joins and records the sound                                                 | The organiser's tenant allows anonymous join                                                                               | Other organisations' meetings, when they allow guests |

### Why not a calling bot

Microsoft's other official routes were weighed and not built:

- **Graph communications calling bot with app-hosted media** (the bot joins the call and receives the audio). Microsoft's
  real-time media library is .NET for Windows only and Microsoft requires the bot to run on Windows Server with a
  public address and open media ports (in practice an Azure VM or cloud service). A small office server running Linux
  containers behind a NAT cannot host it. It would also need the Calls.JoinGroupCall.All and
  Calls.AccessMedia.All application permissions, and Microsoft's terms forbid keeping media from that API unless the
  app uses the compliance-recording arrangement.
- **Azure Communication Services.** ACS identities can join a Teams meeting as external users through the ACS calling
  client, which is a browser or native client again (no better than the guest route), and adds an Azure subscription.
- **Graph transcripts and recordings** needs only outbound HTTPS from the server to `login.microsoftonline.com` and
  `graph.microsoft.com`, no inbound port, no Windows, no extra container. The trade-off: it is after the meeting, not
  live; it only covers meetings organised by people in the office's own directory; and it depends on someone in the
  meeting starting transcription or recording (Teams shows everyone the banner, which is also the consent notice).

Check Microsoft's current documentation before a rollout: licensing for transcription, which meeting types the
transcript API covers (scheduled meetings are; channel meetings and ad-hoc calls have had limits), and whether
Microsoft charges for these APIs have all changed over time.

### What the customer registers in Microsoft Entra (once)

1. **App registration.** Entra admin centre → Applications → App registrations → New registration. Name it (for
   example "Inferazo meeting notes"), "Accounts in this organizational directory only", no redirect URI. Copy the
   **Application (client) ID** and the **Directory (tenant) ID**.
2. **Client secret.** Certificates & secrets → New client secret. Copy the **Value** (shown once). Note the expiry
   date: when it expires, the page says "Microsoft refused the app's sign-in" and a new secret must be pasted.
3. **Application permissions** (API permissions → Add → Microsoft Graph → Application permissions), then **Grant admin
   consent**:
   - `OnlineMeetings.Read.All` (find the meeting by its join link)
   - `OnlineMeetingTranscript.Read.All` (read the transcript)
   - `OnlineMeetingRecording.Read.All` (read the recording when there is no transcript; leave it out to allow
     transcripts only)
4. **Application access policy** (Teams PowerShell, by a Teams administrator). Without it Graph answers 403 even with
   consent. It names which organisers' meetings the app may read:

   ```powershell
   Connect-MicrosoftTeams
   New-CsApplicationAccessPolicy -Identity "Inferazo-notes" -AppIds "<application (client) id>" -Description "Inferazo reads meeting transcripts"
   # one organiser at a time (recommended):
   Grant-CsApplicationAccessPolicy -PolicyName "Inferazo-notes" -Identity "<organiser's user id or sign-in address>"
   # or everyone in the directory:
   # Grant-CsApplicationAccessPolicy -PolicyName "Inferazo-notes" -Global
   ```

   Microsoft says a policy change can take up to 30 minutes to apply.
5. **Teams meeting policy.** Transcription (and recording, if wanted) must be allowed for the organisers (Teams admin
   centre → Meetings → Meeting policies → Recording & transcription).
6. **In Inferazo.** Ask → Scribe → Meetings → "Microsoft Teams through Microsoft Graph": paste the directory ID, the
   client ID and the secret, **Check and save**. Saving asks Microsoft for a token first, so a wrong value is refused
   on the spot in Microsoft's own words. The secret is stored sealed (AES-256-GCM, bound to the workspace) in
   `feature_settings`, is never shown again, and is sent only to Microsoft's token URL. **Disconnect** deletes it.

### Using it

Anyone in the workspace: "Get notes from a Teams meeting that already happened" → the meeting's join link, the
organiser's sign-in address, and a tick that the meeting was transcribed or recorded in Teams with everyone's
knowledge (saved in the activity log as "Asked Microsoft Teams for a meeting's transcript"). Then:

- If Teams has a **transcript**, the newest one is read as WebVTT and becomes the Scribe note's transcript with
  speaker names ("Ann: …"); the speech service is not used and no recording is stored. The speakers are listed under
  "Who was there".
- Otherwise, if Teams has a **recording** (up to 500 MB), it is downloaded into the workspace's storage and goes
  through Scribe like an uploaded file (sound extracted, transcribed here, recording deleted after 7 days).
- Otherwise the meeting's row says so in plain words: nothing yet (someone must start transcription or recording;
  Teams needs a few minutes after the meeting), no meeting with that link for that organiser, or Graph refused
  (consent or the access policy).

Runs wherever the meeting settings run (on-prem; the hosted trial only with `MEETINGS_IN_SAAS=1`). It does not need
the meeting bot switched on, Docker or the `computers` profile.

Not built: fetching automatically when a calendar event ends, and Graph change notifications (they need a public
HTTPS address, which most office installs do not have).

Tests: `tests/integration/meetings-teams.test.ts` against stand-ins for Microsoft's sign-in service and Graph
(`tests/integration/fake-chat.ts`; no real tenant was used), `apps/web/test/teams-vtt.test.ts`. It has **not** been run
against a real Microsoft 365 tenant.

## Zoom through the Zoom Meeting SDK (the official route)

Zoom's web client often stops an anonymous browser guest with a sign-in or a CAPTCHA, and Zoom expects bots to use
its **Meeting SDK**. With a Meeting SDK app set up (Ask → Scribe → Meetings → "Zoom through the Zoom Meeting SDK"),
every Zoom link the bot is sent to, by hand or from the calendar, is joined through the SDK; without it, Zoom links are
still tried as a web guest.

### Licence: what is and is not part of Inferazo

The Meeting SDK is Zoom's own software under Zoom's terms (the Zoom Marketplace developer agreement and the SDK's
licence terms). It is **not** open source, so:

- None of it is in this repository, in any Inferazo container image or in an update bundle.
- The bot's browser downloads Zoom's Meeting SDK for web, unchanged, from Zoom's own servers (`source.zoom.us`) each
  time it joins, in the version the admin entered, under the customer's own Zoom app. This only happens after an admin
  pasted their app's credentials, named the SDK version and ticked that the organisation accepts Zoom's terms (who and
  when is kept with the setting).
- Inferazo's part is its own code: a small page (`infra/meetbot/web/zoom-sdk.html`, `zoom-sdk.js`) that calls the
  SDK's documented functions (`ZoomMtg.init`, `ZoomMtg.join`, the meeting-status listener, the attendee list), and the
  signing of the Meeting SDK JWT.
- Zoom's native **Linux** Meeting SDK (raw audio in a headless process) is not used and no runner for it is built. A
  customer who prefers it would have to supply it as their own separate component.

The customer, not Inferazo, is the party to Zoom's terms. Read them before switching this on; they change.

### What Zoom must approve

- **Meetings hosted by your own Zoom account** (the account that owns the Meeting SDK app): work as soon as the app
  exists, without any review.
- **Meetings hosted by any other Zoom account** (clients, partners): Zoom requires the Meeting SDK app to pass **Zoom
  Marketplace app review** first. Until Zoom approves it, Zoom refuses the join and the meeting's row says "Zoom
  refused the bot: …". The review is Zoom's decision and takes as long as Zoom takes; the app can stay unlisted. Zoom
  reviews recording bots for clear notice to participants: the bot's name ("Inferazo notes (recording)") and its chat
  announcement exist for that, and Zoom may ask for more (for example its own recording-consent prompt). Inferazo
  cannot get this approval on a customer's behalf.
- The host's settings still apply: a waiting room (someone must admit the bot; it gives up after 5 minutes), "only
  authenticated users can join", and passcodes (the link must carry `?pwd=`).

### What the customer registers at Zoom (once)

1. Sign in at marketplace.zoom.us as a developer on the office's Zoom account → Develop → Build App → **General app**,
   and switch on **Meeting SDK** under Embed (Zoom has renamed these screens before; look for "Meeting SDK").
2. Copy the app's **Client ID** (the SDK key) and **Client Secret** (the SDK secret).
3. For other organisations' meetings: fill in the app's details and submit it for review; wait for Zoom's approval.
4. In Inferazo: paste the Client ID and Client Secret, enter the **Meeting SDK for web version** to use (from Zoom's
   Meeting SDK for web release notes, for example `3.13.2`; Zoom retires old versions on a published schedule, so the
   number has to be updated now and then), tick the terms box, Save. The secret is stored sealed (AES-256-GCM, bound
   to the workspace), never shown again, and never leaves the web app. **Disconnect** deletes it.

### How a join works

1. The web app reads the meeting number and passcode from the link (`https://…zoom.us/j/<number>?pwd=…`; a personal
   link name has no number and is refused with those words).
2. It signs a Meeting SDK JWT (HS256 with the SDK secret) for that one meeting number, role attendee, valid for the
   longest meeting plus 30 minutes. Only this JWT goes to the bot's container (`MEET_ZOOM_SIGNATURE`, with
   `MEET_ZOOM_SDK_KEY`, `MEET_ZOOM_NUMBER`, `MEET_ZOOM_PASSCODE`, `MEET_ZOOM_SDK_VERSION`, `MEET_ZOOM_SDK_ORIGIN`).
3. In the same locked container as the other meetings (`infra/meetbot`), Chromium opens Inferazo's page from the
   container itself (127.0.0.1), which loads Zoom's SDK from `source.zoom.us` and joins as "Inferazo notes
   (recording)", microphone and camera unused. On-prem the egress proxy already lets the bot reach only Zoom's hosts.
4. As before: it announces itself in the meeting chat, the meeting's sound is recorded through the virtual speaker,
   who was there comes from the SDK's attendee list, and it leaves when the meeting ends, when it is removed, when it
   is alone or at the time limit. The recording goes to Scribe.

Deploy: rebuild the meeting bot image (`docker build -t inferazo/meetbot:<tag> infra/meetbot`; it now contains the
`web/` page). No migration, no new env (`MEET_ZOOM_SDK_ORIGIN` exists only so tests can point at a stand-in).

### What was and was not tested

- `apps/web/test/zoom-sdk.test.ts`: the JWT (claims, signature, Zoom's 30-minute and 48-hour limits), link parsing,
  that the container gets the JWT and never the secret, and the bot's page against a stand-in `ZoomMtg` (load order
  from Zoom's address, join arguments, waiting room, ended, Zoom's refusal words, a version Zoom no longer serves).
- `tests/integration/meetings.test.ts`: saving the app (validation, terms, the secret never returned or logged),
  Zoom links taking the SDK path, a refusal and a personal link in plain words, disconnecting.
- `infra/meetbot/test/zoom-sdk-smoke.sh`: the real container (Chromium, PulseAudio, ffmpeg) against a stand-in SDK
  served where Zoom's would be: it joined, listed the other attendee, recorded the meeting's sound, left when the
  meeting ended, and reported a refusal in the SDK's words.
- **Not tested: Zoom itself.** No Zoom account, Marketplace app or real meeting was used. The names of the SDK's
  files and functions follow Zoom's Meeting SDK for web (client view) documentation for version 3; the chat
  announcement and the "Join audio by computer" step use the web client's markup, which Zoom changes. Expect to adjust
  `infra/meetbot/web/zoom-sdk.js` and `meetbot.py` (class ZoomSdk) on first contact with a real meeting.
