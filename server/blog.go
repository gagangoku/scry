package main

// The blog. Each post is a markdown file, <public>/blog/<slug>.md. The
// server shows it at /blog/<slug>, in <public>/blog/layout.html. A post
// starts with front matter:
//
//	---
//	title: The page title
//	description: One sentence for search engines and the blog index.
//	date: 2026-12-06
//	---
//
// Put images in <public>/blog/img/ and link to them as /blog/img/<name>.
// The server does not show HTML in a post. Use only markdown.

import (
	"bytes"
	"html/template"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
)

var (
	blogSlug  = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	blogImage = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*\.(svg|png|jpg|jpeg|webp|gif)$`)
	blogMD    = goldmark.New(
		goldmark.WithExtensions(extension.GFM, extension.Typographer),
		goldmark.WithParserOptions(parser.WithAutoHeadingID()),
	)
)

type blogPost struct {
	Slug, Title, Description, Date string
	Content                        template.HTML
}

// readBlogPost reads and renders one post. ok is false when there is no post.
func (s *Server) readBlogPost(slug string) (p blogPost, ok bool, err error) {
	if !blogSlug.MatchString(slug) {
		return p, false, nil
	}
	b, err := os.ReadFile(filepath.Join(s.cfg.PublicDir, "blog", slug+".md"))
	if os.IsNotExist(err) {
		return p, false, nil
	} else if err != nil {
		return p, false, err
	}
	p.Slug = slug
	body := string(b)
	if rest, found := strings.CutPrefix(strings.ReplaceAll(body, "\r\n", "\n"), "---\n"); found {
		if meta, md, closed := strings.Cut(rest, "\n---\n"); closed {
			body = md
			for _, line := range strings.Split(meta, "\n") {
				k, v, _ := strings.Cut(line, ":")
				v = strings.TrimSpace(v)
				switch strings.TrimSpace(k) {
				case "title":
					p.Title = v
				case "description":
					p.Description = v
				case "date":
					p.Date = v
				}
			}
		}
	}
	if p.Title == "" {
		p.Title = slug
	}
	var out bytes.Buffer
	if err := blogMD.Convert([]byte(body), &out); err != nil {
		return p, false, err
	}
	p.Content = template.HTML(out.String())
	return p, true, nil
}

// renderBlog fills the layout with one post, or with the list of posts.
func (s *Server) renderBlog(w http.ResponseWriter, data map[string]any) {
	tpl, err := template.ParseFiles(filepath.Join(s.cfg.PublicDir, "blog", "layout.html"))
	if err != nil {
		log.Printf("scry: blog layout: %v", err)
		http.Error(w, "blog unavailable", http.StatusInternalServerError)
		return
	}
	var out bytes.Buffer
	if err := tpl.Execute(&out, data); err != nil {
		log.Printf("scry: blog page: %v", err)
		http.Error(w, "blog unavailable", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Write(out.Bytes())
}

func (s *Server) handleBlogPost(w http.ResponseWriter, r *http.Request) {
	p, ok, err := s.readBlogPost(r.PathValue("slug"))
	if err != nil {
		log.Printf("scry: blog post %q: %v", r.PathValue("slug"), err)
	}
	if !ok {
		http.NotFound(w, r)
		return
	}
	s.renderBlog(w, map[string]any{"Post": p})
}

// The index lists all posts, newest first.
func (s *Server) handleBlogIndex(w http.ResponseWriter, r *http.Request) {
	files, _ := filepath.Glob(filepath.Join(s.cfg.PublicDir, "blog", "*.md"))
	var posts []blogPost
	for _, f := range files {
		if p, ok, err := s.readBlogPost(strings.TrimSuffix(filepath.Base(f), ".md")); ok && err == nil {
			p.Content = ""
			posts = append(posts, p)
		}
	}
	sort.SliceStable(posts, func(i, j int) bool { return posts[i].Date > posts[j].Date })
	s.renderBlog(w, map[string]any{"Posts": posts})
}

func (s *Server) handleBlogImage(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !blogImage.MatchString(name) {
		http.NotFound(w, r)
		return
	}
	s.sendFile(w, filepath.Join("blog", "img", name), "public, max-age=3600")
}
