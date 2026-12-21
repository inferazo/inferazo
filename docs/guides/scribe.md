# Scribe: notes from recordings

For anyone who turns a conversation, meeting or consultation into a written note.

**Ask → Scribe** (`/ask/scribe`). Record in the browser or upload a recording; Inferazo transcribes it on the
server's own speech service and drafts a note for you to check and approve. Only you see your notes.

## Make a note

1. Pick a **Note template**:
   - General meeting, Client call, Interview, Lecture or training;
   - Clinical consultation (with the Clinical notes or Clinic pack);
   - Legal client interview (with the Law firm pack);
   - your workspace's own templates (admins add them under **Workspace note templates**).

   A line under the list says what the note will contain. Packs:
   [Packs and the Library](../admin/packs-and-library.md).
2. Tick "Everyone being recorded agreed to it" ("The patient agreed to be recorded" for clinical notes). Recording
   and upload stay off until you do.
3. **Record** (`/scribe/record`; see [Record in the browser](#record-in-the-browser)), or **Upload audio or
   video**.

Uploads: up to 60 minutes and 500 MB; audio or video (mp4, mov, webm, mkv, wav, mp3, m4a, ogg, flac). Large files go up
in parts with progress and **Cancel upload**; only the sound of a video is kept. Long recordings are transcribed in
10-minute windows with progress shown ("Transcribing 40%", then "Drafting note…"). You can leave the page; the note is
made in the background.

## Record in the browser

`/scribe/record` works in the browser on a PC, tablet or phone; there is nothing to install. Tick the consent box,
pick a **Microphone**, add a **Label** if you want (no names needed) and press **Record**. The consent is saved in
the activity log.

- **Saved as you go.** The recording is sent to the server in pieces of 5 seconds while you record. The page shows
  "Saved to the server as you go" with how much is saved so far.
- **A dropped connection.** Recording continues in the tab. The page shows "Connection lost" with how much is
  waiting, and sending starts again by itself when the connection is back. Each piece stays in the tab until the
  server confirms it. When you stop, the server is asked which pieces it has and any it lacks are sent again before
  the note is written.
- **The server cannot be reached when you press Record.** The whole recording is kept in the tab and sent when you
  stop. Keep the tab open.
- **Pause** and **Resume.** Nothing said during a pause is recorded, sent or transcribed.
- **Stop and write the note.** The pieces are joined into one recording and the note is made as for an upload. If
  that fails, the recording is kept in the tab: press **Try again**.
- **A closed tab or a phone that died.** What reached the server is kept for a day. Open the Record page again: it
  shows "A recording was left unfinished" with about how much arrived. Press **Write the note from what arrived**, or
  **Throw away** (then **Yes, throw it away**), which deletes the pieces at once. After a day with nothing done the
  pieces are deleted.

The same limits apply as for uploads: 60 minutes and 500 MB.

### Live transcript

While you record, the page shows a rough **Live transcript**. About every 20 seconds a short clip from the same
microphone is sent to the server, transcribed by its speech service and dropped; the clip is never stored. The live
text is deleted when the recording is finished. The note is always written from the full recording, not from the
live text.

The live transcript turns itself off for a recording when the speech service takes longer to transcribe a clip than
the clip lasts, or when a clip fails. The page then says "The speech service here is slower than real time, so the
live transcript stopped. The full note is still written when you finish." A clip is skipped while the speech service
is busy with other work. On your own server an admin can turn the live transcript off for everyone with
`SCRIBE_LIVE_TRANSCRIPT=0`; the page then says "The live transcript is off on this server." See
[Configuration](../self-hosting/configuration.md#speech-to-text-parser-and-embedder).

## Check and approve

The draft is shown with its transcript. **Click a sentence to hear it** (while the recording is kept). Numbers are
marked in the transcript; for clinical notes, likely drug names too. Clinical notes also get a "Medicines and doses"
section, and amber flags for any dose the transcript never says, says only once, or that the speaker corrected.

- **Edit** / **Save edits**, or **Write the note again**.
- **Approve** needs "I checked this note" ticked.
- After approval: **Copy note**, **Export text**, **Export Markdown**.
- **Delete note** removes the note.

A note is a draft until you approve it. Check every dose, name and number against the recording.

## How long things are kept

The recording is deleted after 7 days (**Delete recording now** removes it sooner). The note stays until you delete
it. An unfinished browser recording is deleted a day after its last piece arrived. Clips for the live transcript are
never stored.

## If a note fails

A failed note shows the reason and a **Try again** button. A recording over 60 minutes fails with "Files up to 60
minutes / 500 MB". A note that failed with "The model returned no answer (it ran out of tokens while thinking)" can
be tried again: notes are now written with the model's thinking switched off, and a draft that still reaches the
model's length limit is written once more with twice the room. A draft that is still cut off after that is kept
with a flag ("The draft was cut off at the model's length limit") so you can check its end against the recording.

## Where it runs

On your own server the recording is transcribed and the note drafted on the server; the audio and the note don't go
to an outside AI company. On Inferazo Cloud transcription runs on Inferazo's server and the note is drafted by an
open model through OpenRouter's zero-data-retention providers. Don't use real client data in the trial.

Meetings in Teams, Zoom or Jitsi: press **Meeting bot**, and see [Meetings](meetings.md). Recordings and notes are
also listed in your [Library](library.md).
