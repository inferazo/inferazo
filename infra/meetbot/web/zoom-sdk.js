/**
 * Inferazo meeting bot, Zoom Meeting SDK route (docs/meetings.md). Loads Zoom's Meeting SDK for web (client view),
 * unmodified, from Zoom's servers (cfg.origin, cfg.version), joins one meeting as a named attendee with the Meeting
 * SDK JWT the web app signed for that meeting, and keeps window.__iz up to date for meetbot.py:
 *   { state: "loading" | "joining" | "waiting" | "in" | "ended" | "error", error, participants: [names] }
 * Nothing of Zoom's is stored in the image; the SDK secret is never here (only the one-meeting JWT).
 */
((w) => {
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      var s = w.document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = () => {
        reject(new Error(src));
      };
      w.document.head.appendChild(s);
    });
  }
  function loadCss(href) {
    var l = w.document.createElement("link");
    l.rel = "stylesheet";
    l.href = href;
    w.document.head.appendChild(l);
  }
  function words(e) {
    if (!e) return "unknown error";
    var m = e.errorMessage || e.message || e.reason || (typeof e === "string" ? e : "");
    var c = e.errorCode !== undefined ? ` (${e.errorCode})` : "";
    return String(m || "unknown error").slice(0, 160) + c;
  }

  /** The files of Zoom's Meeting SDK for web, client view, in load order. */
  w.izZoomFiles = (origin, version) => {
    var base = `${origin}/${version}`;
    return {
      css: [`${base}/css/bootstrap.css`, `${base}/css/react-select.css`],
      js: [
        `${base}/lib/vendor/react.min.js`,
        `${base}/lib/vendor/react-dom.min.js`,
        `${base}/lib/vendor/redux.min.js`,
        `${base}/lib/vendor/redux-thunk.min.js`,
        `${base}/lib/vendor/lodash.min.js`,
        `${origin}/zoom-meeting-${version}.min.js`,
      ],
    };
  };

  w.izZoomStart = async (cfg, deps) => {
    var st = { state: "loading", error: "", participants: [] };
    var i = 0;
    w.__iz = st;
    var fail = (code) => {
      st.state = "error";
      st.error = code;
    };
    var files = w.izZoomFiles(cfg.origin, cfg.version);
    try {
      files.css.forEach(deps?.loadCss || loadCss);
      for (i = 0; i < files.js.length; i++) await (deps?.loadScript || loadScript)(files.js[i]);
    } catch (_e) {
      return fail("zoom_sdk_load_failed");
    }
    var Z = w.ZoomMtg;
    if (!Z || typeof Z.init !== "function" || typeof Z.join !== "function") return fail("zoom_sdk_load_failed");
    try {
      if (Z.preLoadWasm) Z.preLoadWasm();
      if (Z.prepareWebSDK) Z.prepareWebSDK();
    } catch (_e) {}
    st.state = "joining";
    var poll = () => {
      if (st.state !== "in" || !Z.getAttendeeslist) return;
      Z.getAttendeeslist({
        success: (r) => {
          var list = r?.result?.attendeesList || [];
          st.participants = list.map((a) => String(a.userName || "")).filter(Boolean);
        },
      });
    };
    var listen = () => {
      if (!Z.inMeetingServiceListener) return;
      // 1 connecting, 2 connected, 3 disconnected, 4 reconnecting
      Z.inMeetingServiceListener("onMeetingStatus", (d) => {
        if (d && d.meetingStatus === 2) st.state = "in";
        if (d && d.meetingStatus === 3) st.state = "ended";
      });
      Z.inMeetingServiceListener("onUserIsInWaitingRoom", () => {
        if (st.state !== "in") st.state = "waiting";
      });
    };
    Z.init({
      leaveUrl: `${w.location.origin}/left.html`,
      patchJsMedia: true,
      disablePreview: true,
      success: () => {
        listen();
        Z.join({
          signature: cfg.signature,
          sdkKey: cfg.sdkKey,
          meetingNumber: cfg.meetingNumber,
          passWord: cfg.passcode || "",
          userName: cfg.name,
          success: () => {
            if (st.state === "joining") st.state = "in";
            poll();
            w.setInterval(poll, 5000);
          },
          error: (e) => {
            fail(`zoom_sdk:${words(e)}`);
          },
        });
      },
      error: (e) => {
        fail(`zoom_sdk:${words(e)}`);
      },
    });
  };

  w.izZoomLeave = () => {
    try {
      w.ZoomMtg.leaveMeeting({});
    } catch (_e) {}
    if (w.__iz) w.__iz.state = "ended";
  };
})(window);
