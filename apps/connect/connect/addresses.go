package connect

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// The checks on this side of the tunnel. Ported one for one from packages/desk/src/hosts.ts (isPrivateAddress) and
// packages/desk/src/local-addresses.ts (isNeverLocal, parseLocalEntry, matchLocal, verifyLocalList), which the
// server uses; connect_test.go and packages/desk/test/connect-client.test.ts keep the two in step.

var ipv4Re = regexp.MustCompile(`^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$`)
var privV6Re = regexp.MustCompile(`^(fc|fd|fe8|fe9|fea|feb|ff)`)
var neverV6Re = regexp.MustCompile(`^(fe8|fe9|fea|feb|ff)`)
var mappedRe = regexp.MustCompile(`^::ffff:(\d+\.\d+\.\d+\.\d+)$`)

func isIPv4(s string) bool {
	ip := net.ParseIP(s)
	return ip != nil && ip.To4() != nil && strings.Contains(s, ".") && !strings.Contains(s, ":")
}

func isIP(s string) bool { return net.ParseIP(s) != nil }

func isPrivateIPv4(ip string) bool {
	m := ipv4Re.FindStringSubmatch(ip)
	if m == nil {
		return false
	}
	a, _ := strconv.Atoi(m[1])
	b, _ := strconv.Atoi(m[2])
	return a == 0 || a == 10 || a == 127 ||
		(a == 100 && b >= 64 && b <= 127) ||
		(a == 169 && b == 254) ||
		(a == 172 && b >= 16 && b <= 31) ||
		(a == 192 && b == 168) ||
		(a == 192 && b == 0) ||
		(a == 198 && (b == 18 || b == 19)) ||
		a >= 224
}

// IsPrivateAddress: private, local, link-local, CGNAT, multicast and reserved addresses (v4, v6, v4-mapped v6).
func IsPrivateAddress(ip string) bool {
	if ipv4Re.MatchString(ip) {
		return isPrivateIPv4(ip)
	}
	v := strings.ToLower(ip)
	if v == "::" || v == "::1" {
		return true
	}
	if m := mappedRe.FindStringSubmatch(v); m != nil {
		return IsPrivateAddress(m[1])
	}
	return privV6Re.MatchString(v)
}

// IsNeverLocal: addresses never opened through the tunnel, even when listed (loopback, link-local, 0.x, multicast).
func IsNeverLocal(ip string) bool {
	v := strings.TrimPrefix(strings.ToLower(ip), "::ffff:")
	if isIPv4(v) {
		p := strings.Split(v, ".")
		a, _ := strconv.Atoi(p[0])
		b, _ := strconv.Atoi(p[1])
		return a == 0 || a == 127 || (a == 169 && b == 254) || a >= 224
	}
	return v == "::" || v == "::1" || neverV6Re.MatchString(v)
}

// LocalEntry is one "Allowed local addresses" entry: a name or IPv4 address, or an IPv4 range, with its ports.
type LocalEntry struct {
	Host     string // "" for a range
	CIDRBase uint32
	CIDRBits int // 0 when not a range
	Ports    []int
	Text     string
}

var nameRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,62})(\.[a-z0-9]([a-z0-9-]{0,62}))*$`)
var schemeRe = regexp.MustCompile(`^[a-z]+://`)
var entryRe = regexp.MustCompile(`^(.+?)(?::(\d{1,5}))?$`)
var rangeRe = regexp.MustCompile(`^(\d+\.\d+\.\d+\.\d+)/(\d{1,2})$`)
var dottedRe = regexp.MustCompile(`^\d+\.\d+\.\d+\.\d+$`)
var neverNames = []string{"localhost", "metadata.google.internal", "host.docker.internal"}

func ip4num(ip string) uint32 {
	var n uint32
	for _, p := range strings.Split(ip, ".") {
		x, _ := strconv.Atoi(p)
		n = n*256 + uint32(x)
	}
	return n
}

func maskOf(bits int) uint32 {
	if bits == 0 {
		return 0
	}
	return uint32(0xffffffff) << (32 - bits)
}

// ParseLocalEntry parses one entry; the error is the reason it cannot be used.
func ParseLocalEntry(raw string) (LocalEntry, error) {
	s := strings.TrimSuffix(schemeRe.ReplaceAllString(strings.ToLower(strings.TrimSpace(raw)), ""), "/")
	if s == "" {
		return LocalEntry{}, fmt.Errorf("is empty")
	}
	m := entryRe.FindStringSubmatch(s)
	if m == nil || m[1] == "" {
		return LocalEntry{}, fmt.Errorf("is not an address")
	}
	where := m[1]
	port := -1
	if m[2] != "" {
		port, _ = strconv.Atoi(m[2])
		if port < 1 || port > 65535 {
			return LocalEntry{}, fmt.Errorf("has a port that is not 1-65535")
		}
	}
	ports := []int{80, 443}
	if port >= 0 {
		ports = []int{port}
	}
	if r := rangeRe.FindStringSubmatch(where); r != nil {
		bits, _ := strconv.Atoi(r[2])
		if !isIPv4(r[1]) || bits < 8 || bits > 32 {
			return LocalEntry{}, fmt.Errorf("is not an IPv4 range (e.g. 192.168.1.0/24:8080)")
		}
		if port < 0 {
			return LocalEntry{}, fmt.Errorf("is a range: add the port (e.g. 192.168.1.0/24:8080)")
		}
		if IsNeverLocal(r[1]) {
			return LocalEntry{}, fmt.Errorf("is a loopback, link-local or multicast range")
		}
		return LocalEntry{CIDRBase: ip4num(r[1]) & maskOf(bits), CIDRBits: bits, Ports: ports,
			Text: fmt.Sprintf("%s/%d:%d", r[1], bits, port)}, nil
	}
	if strings.Contains(where, "/") {
		return LocalEntry{}, fmt.Errorf("is not an address (a range looks like 192.168.1.0/24:8080)")
	}
	if dottedRe.MatchString(where) {
		if !isIPv4(where) {
			return LocalEntry{}, fmt.Errorf("is not an address")
		}
		if IsNeverLocal(where) {
			return LocalEntry{}, fmt.Errorf("is a loopback, link-local or multicast address")
		}
	} else {
		if !nameRe.MatchString(where) || len(where) > 253 {
			return LocalEntry{}, fmt.Errorf("is not a host name")
		}
		if slices.Contains(neverNames, where) || strings.HasSuffix(where, ".localhost") {
			return LocalEntry{}, fmt.Errorf("is the bot computer's own address (use your computer's network name or address)")
		}
	}
	text := where
	if port >= 0 {
		text = fmt.Sprintf("%s:%d", where, port)
	}
	return LocalEntry{Host: where, Ports: ports, Text: text}, nil
}

// MatchLocal returns the entry that lets host:port through. A range only matches an IPv4 address written as such.
func MatchLocal(list []string, host string, port int) *LocalEntry {
	h := strings.TrimSuffix(strings.ToLower(host), ".")
	h = strings.TrimSuffix(strings.TrimPrefix(h, "["), "]")
	if isIP(h) && IsNeverLocal(h) {
		return nil
	}
	for _, raw := range list {
		e, err := ParseLocalEntry(raw)
		if err != nil || !slices.Contains(e.Ports, port) {
			continue
		}
		if e.Host != "" && e.Host == h {
			return &e
		}
		if e.CIDRBits > 0 && isIPv4(h) && ip4num(h)&maskOf(e.CIDRBits) == e.CIDRBase {
			return &e
		}
	}
	return nil
}

// DeviceKey is the key of the signed local list: sha256 of the device token in hex, which is what the web app stores.
func DeviceKey(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

// jsQuote writes s as JavaScript's JSON.stringify does (no HTML escaping; U+2028/9 left as they are).
func jsQuote(b *strings.Builder, s string) {
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(b, `\u%04x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
}

// VerifyLocalList checks the copy of the person's list the web app signed for this device (local-addresses.ts
// signLocalList) and returns its usable entries; ok is false when it is not exactly what the web app signed.
func VerifyLocalList(tokenHash, device string, raw json.RawMessage) (entries []string, ok bool) {
	var x struct {
		V       json.RawMessage `json:"v"`
		Device  *string         `json:"device"`
		Entries []any           `json:"entries"`
		At      json.RawMessage `json:"at"`
		Sig     *string         `json:"sig"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &x) != nil {
		return nil, false
	}
	if string(x.V) != "1" || x.Device == nil || *x.Device != device || x.Entries == nil || x.Sig == nil {
		return nil, false
	}
	list := make([]string, 0, len(x.Entries))
	for _, e := range x.Entries {
		s, isStr := e.(string)
		if !isStr {
			return nil, false
		}
		list = append(list, s)
	}
	// The signed body is JSON.stringify([v, device, entries, at]).
	var b strings.Builder
	b.WriteString("[1,")
	jsQuote(&b, device)
	b.WriteString(",[")
	for i, e := range list {
		if i > 0 {
			b.WriteByte(',')
		}
		jsQuote(&b, e)
	}
	b.WriteString("],")
	at := strings.TrimSpace(string(x.At))
	if at == "" {
		at = "null"
	}
	b.WriteString(at)
	b.WriteByte(']')
	mac := hmac.New(sha256.New, []byte(tokenHash))
	mac.Write([]byte(b.String()))
	got, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(*x.Sig, "="))
	if err != nil || !hmac.Equal(got, mac.Sum(nil)) {
		return nil, false
	}
	out := []string{}
	for _, e := range list {
		if _, err := ParseLocalEntry(e); err == nil {
			out = append(out, e)
		}
	}
	return out, true
}
