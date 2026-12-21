# Meeting bot (Ask → Scribe → Meetings): joins a Teams, Zoom or Jitsi meeting as a visible, named guest through the
# meeting's own web client, records the meeting's sound and the participant list, and leaves.
#   docker build -t inferazo/meetbot:dev infra/meetbot
# Debian packages only, each run as a separate unmodified program (Xvfb, Chromium, PulseAudio, ffmpeg); our code
# (meetbot.py) drives Chromium over its local DevTools port. Licences: /usr/share/doc/<package>/copyright.
# At run time (apps/web/lib/server/meetings.ts) the container is created through the Docker socket proxy as role
# "meetbot": uid 65534, read-only root, tmpfs only plus one scratch sub-folder for the recording, no capabilities,
# limits, and the meeting network the operator allow-listed (meetings need the internet, including WebRTC media).
FROM debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb chromium pulseaudio pulseaudio-utils ffmpeg python3 python3-websocket \
      fonts-dejavu-core fonts-liberation2 ca-certificates dbus-x11 procps \
    && apt-get clean && rm -rf /var/lib/apt/lists/* /usr/share/man/*
COPY meetbot.py /opt/meetbot/meetbot.py
# Our own page for the Zoom Meeting SDK route. Zoom's SDK itself is never copied in: the browser loads it from Zoom.
COPY web /opt/meetbot/web
ENV HOME=/tmp/home XDG_RUNTIME_DIR=/tmp/run DISPLAY=:99 PULSE_SERVER=unix:/tmp/run/pulse/native \
    DO_NOT_TRACK=1
USER 65534:65534
ENTRYPOINT ["python3", "/opt/meetbot/meetbot.py"]
