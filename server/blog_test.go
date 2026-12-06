package main

import (
	"strings"
	"testing"
)

// The blog is served from the real public/ folder, so this also checks that
// every post in the repository renders.
func TestBlog(t *testing.T) {
	f := newFixture(t, func(c *Config) { c.PublicDir = "../public" })

	r := f.do("GET", "/blog", nil, nil)
	expect(t, r.status, 200, "blog index")
	body := string(r.body)
	if !strings.Contains(body, `href="/blog/how-e2e-encryption-works"`) || !strings.Contains(body, "How end-to-end encryption works in Scry") {
		t.Fatalf("blog index does not list the post:\n%s", body)
	}
	expect(t, f.do("GET", "/blog/", nil, nil).status, 200, "blog index with slash")

	r = f.do("GET", "/blog/how-e2e-encryption-works", nil, nil)
	expect(t, r.status, 200, "post")
	body = string(r.body)
	for _, want := range []string{
		"<title>How end-to-end encryption works in Scry · Scry</title>",
		`<h2 id="the-big-picture">The big picture</h2>`,
		`<img src="/blog/img/e2e-overview.svg"`,
		"<table>",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("post has no %q", want)
		}
	}
	if strings.Contains(body, "date: 2026") {
		t.Fatal("front matter leaked into the post")
	}

	r = f.do("GET", "/blog/img/e2e-overview.svg", nil, nil)
	expect(t, r.status, 200, "image")
	expect(t, r.header.Get("Content-Type"), "image/svg+xml", "image type")

	for _, p := range []string{"/blog/nope", "/blog/layout", "/blog/..%2Fprivacy", "/blog/img/..%2F..%2Fprivacy.html", "/blog/img/layout.html"} {
		expect(t, f.do("GET", p, nil, nil).status, 404, p)
	}
}
