# Meetings: the note-taking bot

For people who want notes from Teams, Zoom or Jitsi meetings, and admins who switch it on.

**Ask → Scribe → Meeting bot** opens **Meeting notes** (`/ask/scribe/meetings`). It runs on your own server, with the
`computers` profile running (see [Profiles](../self-hosting/profiles.md)). It is not part of app.inferazo.com: the
page says so there.

## Switch it on (admins)

Under **Settings (admins)**: tick **Meeting bot on for this workspace**. Optionally pick a Google or Outlook calendar
connector under "Join meetings marked “Inferazo notes” from this calendar": the bot then joins the online-meeting
link of events with "Inferazo notes" in the title or description (in Outlook also the category) at their start time.
The calendar is checked every minute; **Check now** checks at once.

## Send the bot to a meeting

Paste the **Meeting link** (Teams, Zoom or Jitsi), give a **Meeting title** for the note, tick that the organiser
knows the bot will join and record, and press **Join now**. Some places need everyone's consent to record.

## What the bot does

- Joins through the meeting's own web page as the guest **"Inferazo notes (recording)"**, camera and microphone off.
  It is never hidden.
- Posts in the meeting chat that it is recording and can be removed.
- Records the meeting sound and the participant list.
- Leaves when the meeting ends, when removed, after a minute alone, or at the time limit (120 minutes by default;
  it can be set from 5 to 240 minutes through the API only, there is no field for it on the page yet).
- Hands the recording to Scribe with the General meeting template and the meeting title. The container and its files
  are deleted afterwards.

One meeting at a time per workspace. The **Meetings** table shows each meeting's status, who was there, and **Open in
Scribe** for the note. The note is checked and approved like any other; see [Scribe](scribe.md).

Scribe takes recordings up to 60 minutes. A longer meeting is still recorded, but its note fails with "Files up to
60 minutes / 500 MB".

## What works where

- **Jitsi:** links on meet.jit.si and 8x8.vc are recognised, and on your own server links to your own Jitsi too.
- **Teams:** the organiser's tenant must let anonymous users join, with no CAPTCHA or lobby-only rule for guests (or
  someone admits the bot). Teams changes its web pages often; joining may need an update.
- **Zoom:** without a Meeting SDK app (below), the bot joins as a web guest, and Zoom's web client often asks guests
  to sign in or solve a CAPTCHA; the bot then stops and says so. With a Meeting SDK app, Zoom links are joined
  through Zoom's SDK.
- If nobody lets the bot in from a lobby or waiting room in time, it stops and says so.

## Zoom through the Zoom Meeting SDK (admins)

Zoom expects bots to join through its **Meeting SDK**. When an admin connects a Meeting SDK app on the Meeting notes
page, every Zoom link the bot is sent to, by hand or from the calendar, is joined through the SDK. Without it, Zoom
links are still tried as a web guest.

The Meeting SDK is Zoom's own software under Zoom's terms. It is not open source and is not part of Inferazo: no
copy is in the app or its images. The bot's browser downloads it, unchanged, from Zoom (`source.zoom.us`) each time it
joins. Your organisation, not Inferazo, is the party to Zoom's terms; read them before you switch this on.

### Set it up once

1. At marketplace.zoom.us, signed in as a developer on your office's Zoom account, build a **General app** and switch
   on **Meeting SDK** (Zoom renames these screens now and then; look for "Meeting SDK").
2. Copy the app's **Client ID** and **Client Secret**.
3. In Inferazo, under **Zoom through the Zoom Meeting SDK (admins)**, paste them into **Client ID (SDK key)** and
   **Client Secret (SDK secret)**, enter the **Meeting SDK for web version** (from Zoom's release notes, for example
   `3.13.2`), tick that your organisation accepts Zoom's terms, and press **Save**. The page then shows who accepted
   the terms and when.

The secret is stored encrypted on your server and is never shown again. For each meeting the bot gets a pass signed
for that one meeting only, never the secret. **Disconnect** deletes the secret. Zoom retires old SDK versions, so
update the version number when Zoom says so; if the version no longer loads, the meeting says the SDK could not be
loaded from Zoom.

### What Zoom must approve

- **Meetings hosted by your own Zoom account** (the one that owns the app) work as soon as the app exists.
- **Meetings hosted by any other Zoom account** (clients, partners) need the app to pass **Zoom Marketplace app
  review** first. Until Zoom approves it, Zoom refuses the join and the meeting's row says "Zoom refused the bot:"
  with Zoom's reason. The review is Zoom's decision; Inferazo cannot get it for you.
- The host's settings still apply: a waiting room (someone must admit the bot), "only authenticated users can join",
  and passcodes. The link must carry the meeting number and passcode (`https://zoom.us/j/1234567890?pwd=…`); a
  personal link name is refused.

This has been tested against stand-ins for Zoom's SDK, not yet against real Zoom meetings. Expect it may need an
update on first contact with a real meeting.

## Teams meetings without the bot (Microsoft Graph)

For meetings organised in your own Microsoft 365, Inferazo can read the transcript or recording that Teams itself
made, after the meeting. Nothing joins the meeting. This does not need the meeting bot or the `computers` profile.
On app.inferazo.com it runs only where the operator has switched Meetings on.

It has been tested against stand-ins for Microsoft's services, not yet against a real Microsoft 365 tenant.

### Set it up once (admins)

In Microsoft Entra and Teams:

1. Make an app registration for this directory only, with no redirect URI. Copy the **Application (client) ID** and
   the **Directory (tenant) ID**.
2. Make a client secret and copy its value. Note when it expires: after that a new one must be pasted.
3. Add these Microsoft Graph **application** permissions and grant admin consent:

   | Permission                         | Used to                                                                             |
   | ---------------------------------- | ----------------------------------------------------------------------------------- |
   | `OnlineMeetings.Read.All`          | Find the meeting by its join link                                                   |
   | `OnlineMeetingTranscript.Read.All` | Read the transcript                                                                 |
   | `OnlineMeetingRecording.Read.All`  | Read the recording when there is no transcript. Leave out to allow transcripts only |

4. A Teams administrator makes an application access policy for the app and grants it to the organisers whose
   meetings may be read (`New-CsApplicationAccessPolicy`, `Grant-CsApplicationAccessPolicy`). Without it Microsoft
   refuses even with consent. Microsoft says a change can take up to 30 minutes.
5. Allow transcription (and recording, if wanted) in the organisers' Teams meeting policy.

Then in Inferazo: **Ask → Scribe → Meeting bot**, card **Microsoft Teams through Microsoft Graph (admins)**. Paste
the directory ID, the client ID and the secret, and press **Check and save**. Inferazo asks Microsoft for a token
first, so a wrong value is refused at once. The secret is stored encrypted, is never shown again and is sent only to
Microsoft's sign-in address. **Disconnect** deletes it.

The server must be able to reach `login.microsoftonline.com` and `graph.microsoft.com`.

### Get the notes

Anyone in the workspace, on the same page: **Get notes from a Teams meeting that already happened**. Give the Teams
meeting link and the organiser's Microsoft 365 sign-in address, and tick that the meeting was transcribed or recorded
in Teams with everyone's knowledge. The request is written to the activity log.

- If Teams has a transcript, it becomes the note's transcript with speaker names. No recording is stored and the
  speech service is not used.
- Otherwise, if Teams has a recording (up to 500 MB), it is downloaded and goes through Scribe like an uploaded file.
  The recording is deleted after 7 days.
- Otherwise the meeting's row says why: nothing yet (someone must start transcription or recording, and Teams needs
  a few minutes after the meeting), no such meeting for that organiser, or Microsoft refused.

Fetching automatically when a calendar event ends is not available yet.
