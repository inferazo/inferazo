# Voice

For anyone who turns text into speech or speaks to Inferazo, and admins who set up a speech service.

**Ask → Voice** (`/ask/voice`).

## Text to speech

Type up to 4,000 characters, pick a model, voice, speed (0.9×, 1.0×, 1.1×) and file type (MP3 or WAV), and press
**Generate**. Results are listed under **Clips** and in the [Library](library.md). At most 4 run at once per
workspace.

On your own server an admin must first point Voice at a speech service on the office network (Kokoro-FastAPI or any
server with an OpenAI-style `/audio/speech`). Inferazo bundles no speech model. Models we list, with their licences:
Kokoro 82M (Apache-2.0), Qwen3-TTS 1.7B (Apache-2.0), Chatterbox (MIT), CosyVoice 3 0.5B (Apache-2.0).

On Inferazo Cloud you pick one of six voices and a speed, and press **Speak**; the result is an MP3. Speech is made
by Kokoro 82M through OpenRouter's zero-data-retention providers. The limit is 20 clips a day per workspace (the day
is counted in UTC), and each clip counts against the spend cap. Voice cloning is not part of the trial. Don't use
real client data in the trial.

## Voice cloning (admins)

On your own server only, when the speech service supports it (Qwen3-TTS, Chatterbox or CosyVoice can) and the admin
marks it so in the settings. Give the voice a name, say whose voice it is, and add a short recording (about 10
seconds, up to 10 MB). The admin must tick that the speaker agreed; the activity log records who the speaker is and
that consent was confirmed.

## Speech to text

On the same page: press **Record**, or choose a file and press **Transcribe file**. English speech, up to 25 MB. The
audio is transcribed and not kept.

Dictation and voice calls are transcribed the same way, by the server's own speech service (the `stt` container, or
`STT_URL`). On Inferazo Cloud this runs on Inferazo's server and the audio does not go to an outside AI company.

## Voice calls with a bot

See [Bots: voice calls](bots.md#voice-calls).
