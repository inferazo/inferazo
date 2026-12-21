// Package connect is Inferazo Connect's client: run on a person's own computer, it carries their bots' computer's
// web traffic out through this computer's internet connection, so websites see the person's own address. It opens
// one outbound WebSocket (TLS) to the app's /connect/tunnel and listens on nothing.
//
// The command line (cmd/inferazo-connect) is a thin wrapper; a desktop app can embed this package the same way:
// Pair once, SaveConfig, then Runner.Run until the context ends.
package connect

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

// Version of this client, sent to the app. Set at build time with -ldflags "-X <module>/connect.Version=...".
var Version = "0.2.0"

// Config is what pairing saves on this computer.
type Config struct {
	App    string `json:"app"`
	Device string `json:"device"`
	Token  string `json:"token"`
	Name   string `json:"name"`
}

// ConfigPath: INFERAZO_CONNECT_CONFIG, else Application Support (macOS), %APPDATA% (Windows) or XDG (Linux).
func ConfigPath() string {
	if p := os.Getenv("INFERAZO_CONNECT_CONFIG"); p != "" {
		return p
	}
	home, _ := os.UserHomeDir()
	var base string
	switch runtime.GOOS {
	case "windows":
		base = os.Getenv("APPDATA")
		if base == "" {
			base = filepath.Join(home, "AppData", "Roaming")
		}
	case "darwin":
		base = filepath.Join(home, "Library", "Application Support")
	default:
		base = os.Getenv("XDG_CONFIG_HOME")
		if base == "" {
			base = filepath.Join(home, ".config")
		}
	}
	return filepath.Join(base, "inferazo-connect", "device.json")
}

// LoadConfig reads the saved pairing; nil when this computer is not paired.
func LoadConfig() *Config {
	b, err := os.ReadFile(ConfigPath())
	if err != nil {
		return nil
	}
	var c Config
	if json.Unmarshal(b, &c) != nil || c.Token == "" {
		return nil
	}
	return &c
}

// SaveConfig writes the pairing, readable only by this user.
func SaveConfig(c Config) error {
	p := ConfigPath()
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(c, "", "  ")
	if err := os.WriteFile(p, b, 0o600); err != nil {
		return err
	}
	return os.Chmod(p, 0o600)
}

// ForgetConfig removes the saved pairing.
func ForgetConfig() error {
	err := os.Remove(ConfigPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// Platform as the app shows it (Node's names, as the first client sent: darwin-arm64, win32-x64, linux-x64).
func Platform() string {
	osn, arch := runtime.GOOS, runtime.GOARCH
	if osn == "windows" {
		osn = "win32"
	}
	if arch == "amd64" {
		arch = "x64"
	}
	return osn + "-" + arch
}

// AppBase is the app's origin: https only (http only for this computer itself, while developing).
func AppBase(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("The app address must start with https://")
	}
	h := u.Hostname()
	dev := h == "localhost" || h == "127.0.0.1" || h == "::1"
	if u.Scheme != "https" && !(dev && u.Scheme == "http") {
		return nil, fmt.Errorf("The app address must start with https://")
	}
	return &url.URL{Scheme: u.Scheme, Host: u.Host}, nil
}

// TunnelURL is wss://<app>/connect/tunnel (ws:// only for a localhost app).
func TunnelURL(app *url.URL) string {
	s := "ws"
	if app.Scheme == "https" {
		s = "wss"
	}
	return s + "://" + app.Host + "/connect/tunnel"
}

var pairRe = regexp.MustCompile(`^izp1\.([A-Za-z0-9_-]+)$`)

// ReadPairCode reads izp1.<base64url {a: app, c: code}>.
func ReadPairCode(code string) (app, c string, err error) {
	m := pairRe.FindStringSubmatch(strings.TrimSpace(code))
	if m == nil {
		return "", "", fmt.Errorf("That is not a pairing code (it starts with izp1.)")
	}
	var j struct {
		A string `json:"a"`
		C string `json:"c"`
	}
	if b, e := base64.RawURLEncoding.DecodeString(m[1]); e == nil {
		_ = json.Unmarshal(b, &j)
	}
	if j.A == "" || j.C == "" {
		return "", "", fmt.Errorf("That is not a pairing code (copy the whole command again)")
	}
	return j.A, j.C, nil
}

var httpClient = &http.Client{Timeout: 20 * time.Second}

func post(ctx context.Context, u string, body any, token string) (int, map[string]json.RawMessage, error) {
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(b))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("content-type", "application/json")
	if token != "" {
		req.Header.Set("authorization", "Bearer "+token)
	}
	res, err := httpClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	out := map[string]json.RawMessage{}
	rb, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	_ = json.Unmarshal(rb, &out)
	return res.StatusCode, out, nil
}

func str(m map[string]json.RawMessage, k string) string {
	var s string
	_ = json.Unmarshal(m[k], &s)
	return s
}

// Pair turns a one-time code from Settings → Permissions → Network into this computer's saved pairing.
func Pair(ctx context.Context, code, name string) (Config, error) {
	app, c, err := ReadPairCode(code)
	if err != nil {
		return Config{}, err
	}
	base, err := AppBase(app)
	if err != nil {
		return Config{}, err
	}
	if name == "" {
		name, _ = os.Hostname()
	}
	if len(name) > 60 {
		name = name[:60]
	}
	st, j, err := post(ctx, base.String()+"/api/connect/pair",
		map[string]string{"code": c, "name": name, "platform": Platform(), "version": Version}, "")
	if err != nil {
		return Config{}, err
	}
	if st != 200 {
		if e := str(j, "error"); e != "" {
			return Config{}, errors.New(e)
		}
		return Config{}, fmt.Errorf("Pairing failed (%d)", st)
	}
	cfg := Config{App: base.String(), Device: str(j, "device"), Token: str(j, "token"), Name: str(j, "name")}
	if cfg.Name == "" {
		cfg.Name = name
	}
	if cfg.Device == "" || cfg.Token == "" {
		return Config{}, fmt.Errorf("Pairing failed: the app did not answer a device")
	}
	return cfg, nil
}

// ErrTokenInvalid: the app no longer accepts this computer's token (removed in Settings, or the person left).
var ErrTokenInvalid = errors.New("This computer was removed in Settings (or its token is no longer valid). Pair it again.")

// ErrRemoved: the server closed the tunnel because this computer was removed in Settings.
var ErrRemoved = errors.New("This computer was removed in Settings.")

// Runner keeps this computer connected: a fresh ticket per connection, reconnecting with backoff (1 s doubling to
// 60 s), and the signed local list refreshed every minute.
type Runner struct {
	Config  Config
	NoLocal bool // never open the person's allowed local addresses from here
	OnEvent func(Event)
	Hooks   *Hooks

	mu    sync.Mutex
	local []string
}

func (r *Runner) event(e Event) {
	if r.OnEvent != nil {
		r.OnEvent(e)
	}
}

func (r *Runner) localList() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.local
}

// ticket asks the app for a 60 s ticket and the signed local list.
func (r *Runner) ticket(ctx context.Context, base *url.URL) (string, error) {
	st, j, err := post(ctx, base.String()+"/api/connect/ticket", map[string]string{"version": Version}, r.Config.Token)
	if err != nil {
		return "", err
	}
	if st == 401 || st == 403 {
		return "", ErrTokenInvalid
	}
	if st != 200 {
		if e := str(j, "error"); e != "" {
			return "", errors.New(e)
		}
		return "", fmt.Errorf("The app answered %d", st)
	}
	l, ok := VerifyLocalList(DeviceKey(r.Config.Token), r.Config.Device, j["local"])
	r.mu.Lock()
	if r.NoLocal || !ok {
		r.local = nil
	} else {
		r.local = l
	}
	r.mu.Unlock()
	return str(j, "ticket"), nil
}

// Run stays connected until ctx ends (nil), or returns ErrTokenInvalid / ErrRemoved.
func (r *Runner) Run(ctx context.Context) error {
	base, err := AppBase(r.Config.App)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	go func() {
		t := time.NewTicker(60 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if _, err := r.ticket(ctx, base); errors.Is(err, ErrTokenInvalid) {
					cancel(err)
				}
			}
		}
	}()
	backoff := time.Second
	for ctx.Err() == nil {
		tk, err := r.ticket(ctx, base)
		if errors.Is(err, ErrTokenInvalid) {
			return err
		}
		if err != nil && ctx.Err() == nil {
			r.event(Event{Kind: "unreachable", Host: base.Host, Why: err.Error()})
		}
		if tk != "" {
			_, why := runTunnel(ctx, tunnelOptions{
				url:       TunnelURL(base),
				ticket:    tk,
				localList: r.localList,
				client:    map[string]string{"platform": Platform(), "version": Version},
				hooks:     r.Hooks,
				onEvent: func(e Event) {
					if e.Kind == "online" {
						backoff = time.Second
					}
					r.event(e)
				},
			})
			if why == "removed" {
				return ErrRemoved
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 60*time.Second)
	}
	if c := context.Cause(ctx); errors.Is(c, ErrTokenInvalid) {
		return c
	}
	return nil
}

func isEOF(err error) bool { return errors.Is(err, io.EOF) }
