package config

import "testing"

func TestPEMFromEnv(t *testing.T) {
	want := "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"
	for _, in := range []string{want, `-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----`, "  " + want + "\n"} {
		if got := pemFromEnv(in); got != want {
			t.Fatalf("pemFromEnv(%q) = %q", in, got)
		}
	}
}

func TestConnectorCallbackDefault(t *testing.T) {
	t.Setenv("APP_URL", "https://app.example.com/")
	if got := Load().Connectors.CallbackBaseURL; got != "https://app.example.com/api" {
		t.Fatalf("callback base %q", got)
	}
}

func TestReviewLoginNeedsBothSettingsAndALongCode(t *testing.T) {
	for _, c := range []struct {
		email, code string
		ok          bool
	}{
		{"", "", true},
		{"appreview@memro.co", "k7Q2-vX9p-Lm4R", true},
		{"appreview@memro.co", "", false},
		{"", "k7Q2-vX9p-Lm4R", false},
		{"appreview@memro.co", "123456", false},
	} {
		err := Config{ReviewEmail: c.email, ReviewCode: c.code}.Validate()
		if (err == nil) != c.ok {
			t.Errorf("email %q code %q: err = %v", c.email, c.code, err)
		}
	}
}
