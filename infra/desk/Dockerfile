# Agent computer (a bot's computer, used from chat): one sandboxed Linux desktop per workspace session, driven by a bot.
#   docker build -t inferazo/desk:dev infra/desk        (about 3 minutes; nothing is compiled)
# A small Debian desktop: Xvfb :99 at 1280x800, openbox (a light window manager), Chromium, x11vnc and
# noVNC/websockify for the live view, xdotool for the mouse and keyboard, ffmpeg to record the session, socat, and
# deskctl (our own controller, deskctl.py: the computer tools a bot calls, as an MCP server on stdio).
# Every program is an unmodified Debian package run as a separate process; deskctl talks to them over the X display,
# a command line or Chromium's local DevTools port (pdftotext reads an open PDF's text). Nothing GPL is linked into our code. Licences:
# infra/desk/LICENSES.md (and /usr/share/doc/<package>/copyright in the image).
# At run time (apps/web/lib/server/desk.ts) the container has no network, or (hosted trial, admin allow-list) only
# the internal desk network, whose one way out is the desk egress proxy (packages/desk/src/egress.ts), which lets
# through only the allow-listed sites. The web app reaches deskctl and noVNC through `docker exec` over the Docker
# socket proxy, which allows only `deskctl`, `socat` and `desk-run` (the terminal), only into desks, as uid 65534.
FROM debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb x11-utils xdotool openbox x11vnc novnc python3-websockify socat \
      chromium fonts-dejavu-core fonts-liberation2 dbus-x11 ca-certificates procps \
      python3 python3-pil python3-websocket ffmpeg poppler-utils xauth \
      unzip zip curl file jq less python3-pip iproute2 mount util-linux \
    && apt-get clean && rm -rf /var/lib/apt/lists/* /usr/share/man/*
# Chromium policies: no sign-in, sync, password saving, autofill, printing, extensions, file dialogs, translation,
# search suggestions, metrics, safe-browsing pings or component updates (Chrome's own background downloads). Downloads go straight to ~/Downloads (the session's disk
# volume) with no dialog; start.sh switches them off (DownloadRestrictions 3) when there is no volume, and deskctl's
# watcher enforces the admin's file types, largest file and folder quota. Uploads never use a file dialog: deskctl
# sets a file the web app copied in (upload_file, after a person approved). The site allow-list and the download
# switch are written at start (start.sh) into /tmp and linked here, because the root filesystem is read-only.
RUN mkdir -p /etc/chromium/policies/managed && cat > /etc/chromium/policies/managed/inferazo.json <<'J'
{"BrowserSignin":0,"SyncDisabled":true,"PasswordManagerEnabled":false,"AutofillAddressEnabled":false,
"AutofillCreditCardEnabled":false,"PrintingEnabled":false,"TranslateEnabled":false,
"DownloadDirectory":"/home/desk/Downloads","PromptForDownloadLocation":false,"AllowFileSelectionDialogs":false,
"ExtensionInstallBlocklist":["*"],
"SearchSuggestEnabled":false,"MetricsReportingEnabled":false,"SafeBrowsingProtectionLevel":0,
"DefaultBrowserSettingEnabled":false,"BackgroundModeEnabled":false,"PromotionalTabsEnabled":false,
"ShowHomeButton":false,"BookmarkBarEnabled":false,"SpellcheckEnabled":false,"AlternateErrorPagesEnabled":false,
"NetworkPredictionOptions":2,"UrlKeyedAnonymizedDataCollectionEnabled":false,"PrivacySandboxPromptEnabled":false,
"DefaultNotificationsSetting":2,"DefaultGeolocationSetting":2,"AudioCaptureAllowed":false,"VideoCaptureAllowed":false,
"ComponentUpdatesEnabled":false}
J
# /home/desk and /home/desk/Downloads exist in the image, owned by the desk user, so a bot computer's home volume and
# the session's downloads volume mounted there take that owner (Docker copies a mount point's ownership into an
# empty volume).
RUN ln -s /tmp/policy/allow.json /etc/chromium/policies/managed/allow.json \
    && mkdir -p /opt/desk /home/desk/Downloads && chown 65534:65534 /home/desk /home/desk/Downloads \
    && chmod 0700 /home/desk /home/desk/Downloads \
    && rm -f /etc/xdg/openbox/autostart
COPY start.sh /opt/desk/start.sh
COPY openbox-rc.xml /etc/xdg/openbox/rc.xml
COPY deskctl.py /usr/local/bin/deskctl
# The terminal's fixed wrapper (desk-run): Landlock-confined bash as the desk user; no sudo in the image.
COPY desk-run /usr/local/bin/desk-run
# Only used when this image is exported as a microVM's root filesystem (infra/desk-host/build-rootfs.sh): the VM's
# PID 1 and the vsock agent the desk host talks to instead of `docker exec` (docs/security/desk-isolation.md).
COPY izdesk-init /sbin/izdesk-init
COPY desk-agent.py /usr/local/bin/desk-agent
RUN chmod 0755 /usr/local/bin/deskctl /usr/local/bin/desk-run /opt/desk/start.sh /sbin/izdesk-init /usr/local/bin/desk-agent \
    && python3 -m py_compile /usr/local/bin/deskctl /usr/local/bin/desk-run /usr/local/bin/desk-agent \
    && ! command -v sudo && ! command -v su-exec && ! command -v doas \
    && rm -rf /usr/local/bin/__pycache__
# uid 65534 (nobody), as every sandbox the Docker socket proxy will start; home is a tmpfs owned by it.
USER 65534:65534
ENV DISPLAY=:99 HOME=/home/desk XAUTHORITY=/tmp/run/xauth
WORKDIR /home/desk
ENTRYPOINT ["/bin/bash", "/opt/desk/start.sh"]
