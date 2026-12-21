/**
 * Test stand-in for Zoom's Meeting SDK for web (infra/meetbot/test/zoom-sdk-smoke.sh). Not Zoom's code. It behaves
 * like a meeting with one speaker: accepts a join for any meeting number not starting with 999, plays a tone (so the
 * bot has sound to record), lists two attendees and ends the meeting after 45 seconds.
 */
((w) => {
  var listeners = {};
  w.ZoomMtg = {
    preLoadWasm: () => {},
    prepareWebSDK: () => {},
    init: (o) => {
      o.success();
    },
    inMeetingServiceListener: (name, fn) => {
      listeners[name] = fn;
    },
    join: (o) => {
      if (o.signature?.split(".").length !== 3)
        return o.error({ errorCode: 3712, errorMessage: "Signature is invalid." });
      if (String(o.meetingNumber).indexOf("999") === 0)
        return o.error({
          errorCode: 3000,
          errorMessage: "This app is not approved to join meetings outside its account",
        });
      w.document.title = `Fake Zoom meeting ${o.meetingNumber}`;
      var ctx = new AudioContext();
      var osc = ctx.createOscillator();
      osc.frequency.value = 440;
      osc.connect(ctx.destination);
      osc.start();
      w.__fakeUser = o.userName;
      o.success();
      if (listeners.onMeetingStatus) listeners.onMeetingStatus({ meetingStatus: 2 });
      w.setTimeout(() => {
        osc.stop();
        if (listeners.onMeetingStatus) listeners.onMeetingStatus({ meetingStatus: 3 });
      }, 45000);
    },
    getAttendeeslist: (o) => {
      o.success({ result: { attendeesList: [{ userName: "Ann Organiser" }, { userName: w.__fakeUser }] } });
    },
    leaveMeeting: () => {},
  };
})(window);
