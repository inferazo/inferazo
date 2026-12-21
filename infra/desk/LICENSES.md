# What is in the agent computer image (infra/desk) and under which licence

Every program in the image is an unmodified Debian 13 (trixie) package, installed with apt and run as its own
program. None of them is linked into, or shipped as part of, Inferazo's own code. Our code inside the image is
`deskctl.py` and `start.sh` (Inferazo's own, same licence as the rest of the repo); they talk to the other
programs only by running them (xdotool, ffmpeg, pdftotext) or over local sockets (Chromium's DevTools port, the
VNC port). That is what lets GPL programs sit in the image next to our code.

Versions as built on 17 Dec 2026 (`dpkg-query -W` in `ghcr.io/mwitiderrick/inferazo-stack-desk`). The full
licence texts are in the image under `/usr/share/doc/<package>/copyright`.

| Program               | Package (version)         | What it does here                                  | Licence                                                |
| --------------------- | ------------------------- | -------------------------------------------------- | ------------------------------------------------------ |
| Debian base           | debian:trixie-slim        | the operating system                               | mixed free licences (Debian Free Software Guidelines)  |
| Xvfb (X.Org server)   | xvfb 21.1.16              | the virtual 1280x800 screen                        | MIT/X11                                                |
| X11 utilities         | x11-utils 7.7             | screen checks in start.sh                          | MIT/X11                                                |
| Openbox               | openbox 3.6.1             | window manager (maximised windows, no decorations) | GPL-2.0-or-later (separate program)                    |
| Chromium              | chromium 156.0.8078.149   | the browser the bot uses                           | BSD-3-Clause, plus its bundled third-party licences    |
| x11vnc                | x11vnc 0.9.17             | VNC server for the live view (localhost only)      | GPL-2.0-or-later (separate program)                    |
| noVNC                 | novnc 1.6.0               | the in-browser VNC viewer people watch             | MPL-2.0 (HTML/JS served unmodified)                    |
| websockify            | python3-websockify 0.12.0 | WebSocket bridge to VNC (localhost only)           | LGPL-3.0 (separate program)                            |
| socat                 | socat 1.8.0.3             | the desk proxy's pipe into the container           | GPL-2.0 (separate program)                             |
| xdotool               | xdotool 3.20160805.1      | real mouse and keyboard input                      | BSD-3-Clause                                           |
| FFmpeg (with libx264) | ffmpeg 7.1.6              | screen recording to MP4                            | GPL-2.0-or-later as built by Debian (separate program) |
| Poppler utilities     | poppler-utils 25.03.0     | pdftotext, so the bot can read a PDF's text        | GPL-2.0 or GPL-3.0 (separate program)                  |
| D-Bus                 | dbus-x11 1.16.6           | session bus Chromium expects                       | AFL-2.1 or GPL-2.0-or-later                            |
| procps                | procps 4.0.4              | process checks in start.sh                         | GPL-2.0-or-later / LGPL-2.0-or-later (separate)        |
| Python                | python3 3.13.5            | runs deskctl.py                                    | PSF-2.0                                                |
| Pillow                | python3-pil 11.1.0        | screenshots, numbered marks, thumbnails            | MIT-CMU (HPND)                                         |
| websocket-client      | python3-websocket 1.8.0   | deskctl.py talks to Chromium's DevTools            | Apache-2.0                                             |
| DejaVu fonts          | fonts-dejavu-core 2.37    | screen fonts                                       | Bitstream Vera / public domain                         |
| Liberation fonts      | fonts-liberation2 2.1.5   | screen fonts (metric-compatible with Arial etc.)   | SIL OFL-1.1                                            |
| CA certificates       | ca-certificates 20250419  | https sites on the allow-list                      | MPL-2.0 / GPL-2.0-or-later                             |

GPL programs (Openbox, x11vnc, socat, FFmpeg/x264, Poppler, procps) are shipped as Debian's unmodified binaries
and only executed; their source is available from Debian (`apt-get source <package>`, or
https://sources.debian.org). If the image is ever distributed outside our own servers (on-prem installs pull it
from GHCR), the written offer for source is this file plus Debian's archive.

Not in the image any more: DeskDive (MIT or Apache-2.0), Firefox ESR, xterm and mousepad from the first beta.
