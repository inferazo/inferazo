package connect

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// The wire format of packages/desk/src/relay-protocol.ts, which the server end (relay.ts, inside the desk egress
// proxy) speaks. One WebSocket carries many streams; every binary message is one frame:
//
//	byte 0      type
//	bytes 1-4   stream id (uint32, big-endian; the server picks ids)
//	bytes 5-    payload
//
// Text messages are JSON control messages: hello (this side, with its ticket), welcome / bye (server), ping / pong.
const (
	FrameOpen    = 1 // server → client  {"host": "...", "port": 443}: open a TCP connection there
	FrameOpened  = 2 // client → server  it is open
	FrameRefused = 3 // client → server  not opened; payload = reason code (lan, port, dns, connect, busy, bad)
	FrameData    = 4 // both ways        bytes, at most Chunk each, never more than the peer's window
	FrameEnd     = 5 // both ways        no more data from this side (half-close)
	FrameReset   = 6 // both ways        the stream is gone
	FrameWindow  = 7 // both ways        uint32: the receiver consumed this many more bytes (credit for the sender)

	// WindowBytes a sender may have in flight per stream before the receiver hands back credit.
	WindowBytes = 256 * 1024
	// Chunk is the largest DATA payload.
	Chunk           = 32 * 1024
	ProtocolVersion = 1
)

func encodeFrame(t byte, id uint32, p []byte) []byte {
	b := make([]byte, 5+len(p))
	b[0] = t
	binary.BigEndian.PutUint32(b[1:5], id)
	copy(b[5:], p)
	return b
}

func u32(n int) []byte {
	b := make([]byte, 4)
	binary.BigEndian.PutUint32(b, uint32(n))
	return b
}

// Event is what a tunnel tells its owner: online, opened, refused, closed (and, from Runner, unreachable).
type Event struct {
	Kind   string `json:"kind"`
	Device string `json:"device,omitempty"`
	Host   string `json:"host,omitempty"`
	Port   int    `json:"port,omitempty"`
	Routed int    `json:"routed,omitempty"`
	Reason string `json:"reason,omitempty"`
	Code   int    `json:"code,omitempty"`
	Why    string `json:"why,omitempty"`
}

// Hooks replace DNS and dialling (tests; an app embedding the client may also use them).
type Hooks struct {
	Resolve func(ctx context.Context, host string) ([]string, error)
	// Dial returns host:port to connect to for the checked address and port.
	Dial func(addr string, port int) string
}

var decideHostRe = regexp.MustCompile(`^[a-z0-9.:-]{1,253}$`)

// Decide what this computer opens, whatever the server asks:
//   - public sites: port 443 only (so what passes is TLS this side cannot read), and only when every address the
//     name resolves to here is public; the connection goes to that checked address (no DNS rebinding);
//   - the person's allowed local addresses (signed copy): exactly the listed host:port, private addresses allowed,
//     never loopback, link-local or multicast;
//   - everything else is refused with a reason code.
func Decide(ctx context.Context, host string, port int, list []string, resolve func(context.Context, string) ([]string, error)) (addr string, refused string) {
	h := strings.TrimSuffix(strings.ToLower(host), ".")
	if !decideHostRe.MatchString(h) || port < 1 || port > 65535 {
		return "", "bad"
	}
	local := MatchLocal(list, h, port) != nil
	if !local && port != 443 {
		return "", "port"
	}
	var addrs []string
	if isIP(h) {
		addrs = []string{h}
	} else {
		a, err := resolve(ctx, h)
		if err != nil {
			return "", "dns"
		}
		addrs = a
	}
	if len(addrs) == 0 {
		return "", "dns"
	}
	for _, a := range addrs {
		if IsNeverLocal(a) || (!local && IsPrivateAddress(a)) {
			return "", "lan"
		}
	}
	return addrs[0], ""
}

func systemResolve(ctx context.Context, h string) ([]string, error) {
	return net.DefaultResolver.LookupHost(ctx, h)
}

type tunnelOptions struct {
	url        string
	ticket     string
	localList  func() []string
	maxStreams int
	client     map[string]string
	hooks      *Hooks
	onEvent    func(Event)
}

type tunnel struct {
	o       tunnelOptions
	ctx     context.Context
	ws      *websocket.Conn
	wmu     sync.Mutex
	mu      sync.Mutex
	streams map[uint32]*stream
	opening map[uint32]bool
	closed  bool
	routed  int
	why     string
}

func (t *tunnel) event(e Event) {
	if t.o.onEvent != nil {
		t.o.onEvent(e)
	}
}

func (t *tunnel) send(typ websocket.MessageType, b []byte) {
	t.wmu.Lock()
	defer t.wmu.Unlock()
	ctx, cancel := context.WithTimeout(t.ctx, 60*time.Second)
	defer cancel()
	_ = t.ws.Write(ctx, typ, b)
}

func (t *tunnel) frame(typ byte, id uint32, p []byte) {
	t.send(websocket.MessageBinary, encodeFrame(typ, id, p))
}

func (t *tunnel) text(v any) {
	b, _ := json.Marshal(v)
	t.send(websocket.MessageText, b)
}

// runTunnel holds one WebSocket until it closes; it returns the close code and why.
func runTunnel(ctx context.Context, o tunnelOptions) (int, string) {
	if o.maxStreams <= 0 {
		o.maxStreams = 64
	}
	dctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	ws, _, err := websocket.Dial(dctx, o.url, nil)
	cancel()
	if err != nil {
		return 0, "connect: " + err.Error()
	}
	ws.SetReadLimit(1 << 20)
	t := &tunnel{o: o, ctx: ctx, ws: ws, streams: map[uint32]*stream{}, opening: map[uint32]bool{}}
	client := o.client
	if client == nil {
		client = map[string]string{}
	}
	t.text(map[string]any{"t": "hello", "v": ProtocolVersion, "ticket": o.ticket, "client": client})

	// Stopping (Ctrl-C, or an app embedding this ends ctx) says goodbye with a close frame, so the server drops the
	// tunnel at once; reads use their own context because cancelling a read drops the connection without one.
	readDone := make(chan struct{})
	defer close(readDone)
	go func() {
		select {
		case <-ctx.Done():
			_ = ws.Close(websocket.StatusNormalClosure, "stopped")
		case <-readDone:
		}
	}()

	code, why := 0, ""
	for {
		typ, data, err := ws.Read(context.Background())
		if err != nil {
			code = int(websocket.CloseStatus(err))
			var ce websocket.CloseError
			if errors.As(err, &ce) {
				why = ce.Reason
			} else if ctx.Err() != nil {
				why = "stopped"
			}
			break
		}
		if typ == websocket.MessageText {
			var m map[string]any
			if json.Unmarshal(data, &m) != nil {
				continue
			}
			switch m["t"] {
			case "ping":
				t.text(map[string]string{"t": "pong"})
			case "welcome":
				d, _ := m["device"].(string)
				t.event(Event{Kind: "online", Device: d})
			case "bye":
				w, _ := m["why"].(string)
				t.mu.Lock()
				t.why = w
				t.mu.Unlock()
			}
			continue
		}
		if len(data) < 5 {
			continue
		}
		ft, id, payload := data[0], binary.BigEndian.Uint32(data[1:5]), data[5:]
		if ft == FrameOpen {
			t.mu.Lock()
			_, have := t.streams[id]
			busy := have || t.opening[id]
			if !busy {
				t.opening[id] = true
			}
			t.mu.Unlock()
			if busy {
				continue
			}
			var req struct {
				Host any `json:"host"`
				Port any `json:"port"`
			}
			_ = json.Unmarshal(payload, &req)
			host, _ := req.Host.(string)
			port := 0
			switch p := req.Port.(type) {
			case float64:
				if p == float64(int(p)) {
					port = int(p)
				}
			case string:
				port, _ = strconv.Atoi(p)
			}
			go t.open(id, host, port)
			continue
		}
		t.mu.Lock()
		s := t.streams[id]
		t.mu.Unlock()
		if s != nil {
			s.receive(ft, payload)
		} else if ft != FrameReset {
			t.frame(FrameReset, id, nil)
		}
	}
	t.mu.Lock()
	t.closed = true
	all := make([]*stream, 0, len(t.streams))
	for _, s := range t.streams {
		all = append(all, s)
	}
	t.streams = map[uint32]*stream{}
	if t.why != "" {
		why = t.why
	}
	t.mu.Unlock()
	for _, s := range all {
		s.kill(false)
	}
	_ = ws.CloseNow()
	t.event(Event{Kind: "closed", Code: code, Why: why})
	return code, why
}

func (t *tunnel) open(id uint32, host string, port int) {
	refuse := func(reason string) {
		t.mu.Lock()
		delete(t.opening, id)
		t.mu.Unlock()
		t.frame(FrameRefused, id, []byte(reason))
		t.event(Event{Kind: "refused", Host: host, Port: port, Reason: reason})
	}
	t.mu.Lock()
	n := len(t.streams) + len(t.opening)
	t.mu.Unlock()
	if n > t.o.maxStreams {
		refuse("busy")
		return
	}
	resolve := systemResolve
	if t.o.hooks != nil && t.o.hooks.Resolve != nil {
		resolve = t.o.hooks.Resolve
	}
	var list []string
	if t.o.localList != nil {
		list = t.o.localList()
	}
	addr, why := Decide(t.ctx, host, port, list, resolve)
	if why != "" {
		refuse(why)
		return
	}
	to := net.JoinHostPort(addr, strconv.Itoa(port))
	if t.o.hooks != nil && t.o.hooks.Dial != nil {
		to = t.o.hooks.Dial(addr, port)
	}
	conn, err := (&net.Dialer{Timeout: 15 * time.Second}).DialContext(t.ctx, "tcp", to)
	if err != nil {
		refuse("connect")
		return
	}
	t.mu.Lock()
	delete(t.opening, id)
	if t.closed {
		t.mu.Unlock()
		_ = conn.Close()
		return
	}
	s := &stream{id: id, t: t, conn: conn, credit: WindowBytes}
	s.cond = sync.NewCond(&s.mu)
	t.streams[id] = s
	t.routed++
	routed := t.routed
	t.mu.Unlock()
	t.frame(FrameOpened, id, nil)
	t.event(Event{Kind: "opened", Host: host, Port: port, Routed: routed})
	go s.toSocket()
	go s.fromSocket()
}

// stream is one relayed TCP connection with credit flow control: at most WindowBytes sent ahead of what the server
// consumed, and credit handed back only once received bytes were written to the socket.
type stream struct {
	id   uint32
	t    *tunnel
	conn net.Conn

	mu          sync.Mutex
	cond        *sync.Cond
	credit      int
	in          [][]byte
	remoteEnded bool
	localEnded  bool
	written     bool // everything received was written and the socket's write side closed
	reset       bool
}

func (s *stream) receive(typ byte, p []byte) {
	s.mu.Lock()
	switch typ {
	case FrameData:
		if !s.remoteEnded && !s.reset {
			s.in = append(s.in, append([]byte(nil), p...))
		}
	case FrameWindow:
		if len(p) >= 4 {
			s.credit += int(binary.BigEndian.Uint32(p[:4]))
		}
	case FrameEnd:
		s.remoteEnded = true
	case FrameReset:
		s.mu.Unlock()
		s.kill(false)
		return
	}
	s.cond.Broadcast()
	s.mu.Unlock()
}

// kill ends the stream; tell says whether to send RESET to the server.
func (s *stream) kill(tell bool) {
	s.mu.Lock()
	if s.reset {
		s.mu.Unlock()
		return
	}
	s.reset = true
	both := s.localEnded && s.written
	s.cond.Broadcast()
	s.mu.Unlock()
	_ = s.conn.Close()
	s.t.mu.Lock()
	if s.t.streams[s.id] == s {
		delete(s.t.streams, s.id)
	}
	s.t.mu.Unlock()
	if tell && !both {
		s.t.frame(FrameReset, s.id, nil)
	}
}

func (s *stream) maybeGone() {
	s.mu.Lock()
	done := s.localEnded && s.written && !s.reset
	if done {
		s.reset = true
	}
	s.mu.Unlock()
	if done {
		_ = s.conn.Close()
		s.t.mu.Lock()
		if s.t.streams[s.id] == s {
			delete(s.t.streams, s.id)
		}
		s.t.mu.Unlock()
	}
}

// toSocket writes what the server sent to the TCP connection, then hands back credit.
func (s *stream) toSocket() {
	for {
		s.mu.Lock()
		for len(s.in) == 0 && !s.remoteEnded && !s.reset {
			s.cond.Wait()
		}
		if s.reset {
			s.mu.Unlock()
			return
		}
		if len(s.in) == 0 { // remote ended and drained
			s.mu.Unlock()
			if c, ok := s.conn.(interface{ CloseWrite() error }); ok {
				_ = c.CloseWrite()
			}
			s.mu.Lock()
			s.written = true
			s.mu.Unlock()
			s.maybeGone()
			return
		}
		b := s.in[0]
		s.in = s.in[1:]
		s.mu.Unlock()
		if _, err := s.conn.Write(b); err != nil {
			s.kill(true)
			return
		}
		s.t.frame(FrameWindow, s.id, u32(len(b)))
	}
}

// fromSocket sends what the TCP connection reads to the server, never more than the credit it has.
func (s *stream) fromSocket() {
	buf := make([]byte, Chunk)
	for {
		n, err := s.conn.Read(buf)
		p := buf[:n]
		for len(p) > 0 {
			s.mu.Lock()
			for s.credit <= 0 && !s.reset {
				s.cond.Wait()
			}
			if s.reset {
				s.mu.Unlock()
				return
			}
			m := min(len(p), s.credit)
			s.credit -= m
			s.mu.Unlock()
			s.t.frame(FrameData, s.id, p[:m])
			p = p[m:]
		}
		if err != nil {
			s.mu.Lock()
			gone := s.reset
			s.mu.Unlock()
			if gone {
				return
			}
			if errors.Is(err, net.ErrClosed) || !isEOF(err) {
				s.kill(true)
				return
			}
			s.t.frame(FrameEnd, s.id, nil)
			s.mu.Lock()
			s.localEnded = true
			s.mu.Unlock()
			s.maybeGone()
			return
		}
	}
}
