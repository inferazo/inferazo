package connect

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Ported from the Node client's tests; the end-to-end test against the real server end is
// packages/desk/test/connect-client.test.ts, which builds and runs this client.

func TestDecide(t *testing.T) {
	res := func(_ context.Context, h string) ([]string, error) {
		m := map[string][]string{"pub.example": {"8.8.8.8"}, "home.example": {"192.168.0.4"}, "nas.local": {"192.168.0.9"},
			"mixed.example": {"8.8.8.8", "10.0.0.1"}}
		if a, ok := m[h]; ok {
			return a, nil
		}
		return nil, errors.New("nx")
	}
	ctx := context.Background()
	cases := []struct {
		host       string
		port       int
		list       []string
		addr, refd string
	}{
		{"pub.example", 443, nil, "8.8.8.8", ""},
		{"PUB.example.", 443, nil, "8.8.8.8", ""},
		{"pub.example", 80, nil, "", "port"},
		{"home.example", 443, nil, "", "lan"},
		{"mixed.example", 443, nil, "", "lan"},
		{"192.168.0.4", 443, nil, "", "lan"},
		{"127.0.0.1", 443, nil, "", "lan"},
		{"169.254.169.254", 443, nil, "", "lan"},
		{"100.64.0.1", 443, nil, "", "lan"},
		{"nowhere.example", 443, nil, "", "dns"},
		{"bad_host", 443, nil, "", "bad"},
		{"pub.example", 0, nil, "", "bad"},
		{"nas.local", 5000, []string{"nas.local:5000"}, "192.168.0.9", ""},
		{"nas.local", 5001, []string{"nas.local:5000"}, "", "port"},
		{"192.168.0.7", 8080, []string{"192.168.0.0/24:8080"}, "192.168.0.7", ""},
		{"127.0.0.1", 8080, []string{"127.0.0.1:8080"}, "", "port"},
	}
	for _, c := range cases {
		addr, refd := Decide(ctx, c.host, c.port, c.list, res)
		if addr != c.addr || refd != c.refd {
			t.Errorf("Decide(%s, %d) = %q %q, want %q %q", c.host, c.port, addr, refd, c.addr, c.refd)
		}
	}
}

func TestAddresses(t *testing.T) {
	for ip, want := range map[string]bool{"10.1.2.3": true, "172.16.0.1": true, "172.32.0.1": false, "8.8.8.8": false,
		"::1": true, "fd00::1": true, "2001:4860::1": false, "::ffff:192.168.1.1": true, "198.18.0.1": true, "224.0.0.1": true} {
		if IsPrivateAddress(ip) != want {
			t.Errorf("IsPrivateAddress(%s) != %v", ip, want)
		}
	}
	for ip, want := range map[string]bool{"127.0.0.1": true, "169.254.1.1": true, "0.0.0.0": true, "192.168.1.1": false,
		"fe80::1": true, "::ffff:127.0.0.1": true, "fd00::1": false} {
		if IsNeverLocal(ip) != want {
			t.Errorf("IsNeverLocal(%s) != %v", ip, want)
		}
	}
	e, err := ParseLocalEntry("nas.local")
	if err != nil || e.Host != "nas.local" || !slices.Equal(e.Ports, []int{80, 443}) {
		t.Fatalf("nas.local: %+v %v", e, err)
	}
	e, err = ParseLocalEntry("http://192.168.1.20:8080/")
	if err != nil || e.Host != "192.168.1.20" || !slices.Equal(e.Ports, []int{8080}) || e.Text != "192.168.1.20:8080" {
		t.Fatalf("ip:port: %+v %v", e, err)
	}
	e, err = ParseLocalEntry("192.168.1.0/24:8080")
	if err != nil || e.CIDRBits != 24 || e.Text != "192.168.1.0/24:8080" {
		t.Fatalf("range: %+v %v", e, err)
	}
	for raw, why := range map[string]string{"192.168.1.0/24": "add the port", "localhost:3000": "own address",
		"127.0.0.1:3000": "loopback", "169.254.169.254:80": "link-local", "x.localhost": "own address",
		"a:70000": "not 1-65535", "bad_name": "not a host name", "10.0.0.0/4:22": "not an IPv4 range"} {
		if _, err := ParseLocalEntry(raw); err == nil || !strings.Contains(err.Error(), why) {
			t.Errorf("ParseLocalEntry(%s) = %v, want %q", raw, err, why)
		}
	}
	if MatchLocal([]string{"192.168.1.0/24:8080"}, "192.168.2.1", 8080) != nil {
		t.Error("range matched outside")
	}
	if MatchLocal([]string{"192.168.1.0/24:8080"}, "192.168.1.200", 8080) == nil {
		t.Error("range did not match inside")
	}
	if MatchLocal([]string{"nas.local"}, "NAS.local.", 443) == nil {
		t.Error("name did not match")
	}
}

// Signed by packages/desk/src/local-addresses.ts signLocalList (deviceKeyOf("izd1.secret-token"), "dev1", ...).
const fixture = `{"v":1,"device":"dev1","entries":["nas.local:5000","192.168.1.0/24:8080","printer.home"],"at":1797600000000,"sig":"5rlm9inb2LgkiE7XehAklgDf0C0yoDrW9tFpzPnNZ3w"}`

func TestSignedLocalList(t *testing.T) {
	key := DeviceKey("izd1.secret-token")
	if key != "4213eee874fc58af55b74d3c175ccfe6243e52f7e7220b82be6b3e375f1789fd" {
		t.Fatalf("DeviceKey differs from the server's: %s", key)
	}
	l, ok := VerifyLocalList(key, "dev1", json.RawMessage(fixture))
	if !ok || !slices.Equal(l, []string{"nas.local:5000", "192.168.1.0/24:8080", "printer.home"}) {
		t.Fatalf("the server's signature was not accepted: %v %v", l, ok)
	}
	if _, ok := VerifyLocalList(key, "dev2", json.RawMessage(fixture)); ok {
		t.Error("another device's list accepted")
	}
	if _, ok := VerifyLocalList(DeviceKey("other"), "dev1", json.RawMessage(fixture)); ok {
		t.Error("list accepted with another token")
	}
	added := strings.Replace(fixture, `"printer.home"`, `"printer.home","10.0.0.0/8:22"`, 1)
	if _, ok := VerifyLocalList(key, "dev1", json.RawMessage(added)); ok {
		t.Error("an added entry was accepted")
	}
	if _, ok := VerifyLocalList(key, "dev1", nil); ok {
		t.Error("no list accepted")
	}
}

func TestAppAddress(t *testing.T) {
	u, err := AppBase("https://app.inferazo.com/settings")
	if err != nil || TunnelURL(u) != "wss://app.inferazo.com/connect/tunnel" {
		t.Fatal(u, err)
	}
	u, _ = AppBase("http://localhost:3000")
	if TunnelURL(u) != "ws://localhost:3000/connect/tunnel" {
		t.Fatal(TunnelURL(u))
	}
	if _, err := AppBase("http://app.inferazo.com"); err == nil || !strings.Contains(err.Error(), "https") {
		t.Fatal("plain http accepted")
	}
	code := "izp1." + base64.RawURLEncoding.EncodeToString([]byte(`{"a":"https://x.test","c":"abc"}`))
	if a, c, err := ReadPairCode(code); err != nil || a != "https://x.test" || c != "abc" {
		t.Fatal(a, c, err)
	}
	if _, _, err := ReadPairCode("nope"); err == nil {
		t.Fatal("bad code accepted")
	}
	if _, _, err := ReadPairCode("izp1.bm9wZQ"); err == nil {
		t.Fatal("bad code body accepted")
	}
}

// A small stand-in for the server end (relay.ts): it accepts the tunnel, checks the hello, opens one stream and
// pushes megabytes both ways while counting bytes in flight against the window it gave.
func TestTunnelStreamsWithFlowControl(t *testing.T) {
	echo, _ := net.Listen("tcp", "127.0.0.1:0")
	defer echo.Close()
	go func() {
		for {
			c, err := echo.Accept()
			if err != nil {
				return
			}
			go func() { _, _ = io.Copy(c, c); _ = c.(*net.TCPConn).CloseWrite() }()
		}
	}()
	big := bytes.Repeat([]byte{7}, 3*1024*1024)
	result := make(chan error, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			result <- err
			return
		}
		ws.SetReadLimit(1 << 20)
		ctx := r.Context()
		_, hello, _ := ws.Read(ctx)
		var h map[string]any
		_ = json.Unmarshal(hello, &h)
		if h["t"] != "hello" || h["ticket"] != "tk" || h["v"] != float64(1) {
			result <- errors.New("bad hello: " + string(hello))
			return
		}
		_ = ws.Write(ctx, websocket.MessageText, []byte(`{"t":"welcome","v":1,"device":"dev1"}`))
		_ = ws.Write(ctx, websocket.MessageText, []byte(`{"t":"ping"}`))
		_ = ws.Write(ctx, websocket.MessageBinary, encodeFrame(FrameOpen, 9, []byte(`{"host":"pub.example","port":443}`)))
		_ = ws.Write(ctx, websocket.MessageBinary, encodeFrame(FrameOpen, 10, []byte(`{"host":"home.example","port":443}`)))
		var mu sync.Mutex
		credit, sent, got, inFlight, maxInFlight := WindowBytes, 0, 0, 0, 0
		pong, refused := false, ""
		send := func() {
			for sent < len(big) && credit > 0 {
				n := min(Chunk, credit, len(big)-sent)
				_ = ws.Write(ctx, websocket.MessageBinary, encodeFrame(FrameData, 9, big[sent:sent+n]))
				sent += n
				credit -= n
				inFlight += n
				maxInFlight = max(maxInFlight, inFlight)
			}
			if sent == len(big) {
				sent++
				_ = ws.Write(ctx, websocket.MessageBinary, encodeFrame(FrameEnd, 9, nil))
			}
		}
		for {
			typ, d, err := ws.Read(ctx)
			if err != nil {
				result <- err
				return
			}
			mu.Lock()
			if typ == websocket.MessageText {
				pong = pong || string(d) == `{"t":"pong"}`
				mu.Unlock()
				continue
			}
			id, p := binary.BigEndian.Uint32(d[1:5]), d[5:]
			switch d[0] {
			case FrameOpened:
				if id == 9 {
					send()
				}
			case FrameRefused:
				refused = string(p)
			case FrameWindow:
				credit += int(binary.BigEndian.Uint32(p))
				inFlight -= int(binary.BigEndian.Uint32(p))
				send()
			case FrameData:
				got += len(p)
				_ = ws.Write(ctx, websocket.MessageBinary, encodeFrame(FrameWindow, id, u32(len(p))))
			case FrameEnd:
				mu.Unlock()
				var err error
				switch {
				case got != len(big):
					err = errors.New("echoed bytes differ")
				case maxInFlight > WindowBytes:
					err = errors.New("more than a window in flight")
				case !pong:
					err = errors.New("no pong")
				case refused != "lan":
					err = errors.New("home.example not refused: " + refused)
				}
				_ = ws.Write(ctx, websocket.MessageText, []byte(`{"t":"bye","why":"removed"}`))
				_ = ws.Close(websocket.StatusNormalClosure, "removed")
				result <- err
				return
			}
			mu.Unlock()
		}
	}))
	defer srv.Close()

	var events []Event
	var emu sync.Mutex
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_, why := runTunnel(ctx, tunnelOptions{
		url:    "ws" + strings.TrimPrefix(srv.URL, "http") + "/connect/tunnel",
		ticket: "tk",
		hooks: &Hooks{
			Resolve: func(_ context.Context, h string) ([]string, error) {
				if h == "home.example" {
					return []string{"192.168.1.9"}, nil
				}
				return []string{"93.184.215.14"}, nil
			},
			Dial: func(string, int) string { return echo.Addr().String() },
		},
		onEvent: func(e Event) { emu.Lock(); events = append(events, e); emu.Unlock() },
	})
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if why != "removed" {
		t.Fatalf("why = %q", why)
	}
	kinds := []string{}
	for _, e := range events {
		kinds = append(kinds, e.Kind)
	}
	for _, k := range []string{"online", "opened", "refused", "closed"} {
		if !slices.Contains(kinds, k) {
			t.Errorf("no %s event in %v", k, kinds)
		}
	}
}
