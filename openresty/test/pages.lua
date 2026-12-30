-- The site's own pages, for the plan steps that change an answer. run.mjs asks for each by path.
local PAGES = {
  ["/pages/plain"] = function()
    ngx.header["X-Powered-By"] = { "PHP", "WordPress" }
    ngx.header["X-Robots-Tag"] = "all"
    ngx.header["Link"] = "</style.css>; rel=preload"
    ngx.header["Content-Security-Policy"] = "default-src 'self'"
    ngx.header["Cache-Control"] = "public, max-age=60"
    ngx.print("<html><head><title>t</title></head><body><p>hi</p></body></html>")
  end,
  -- With headers that describe its bytes, and the encoding the origin was asked for.
  ["/pages/described"] = function()
    local html = "<html><head><title>t</title></head><body><p>hi</p></body></html>"
    ngx.header["Content-Length"] = #html
    ngx.header["ETag"] = '"v1"'
    ngx.header["Content-Digest"] = "sha-256=:x:"
    ngx.header["X-Seen-Accept-Encoding"] = ngx.var.http_accept_encoding or "none"
    ngx.print(html)
  end,
  -- The closing head tag arrives in two pieces, and the page ends a second after it began.
  ["/pages/slow"] = function()
    for i, part in ipairs({ "<html><head><title>t</title></he", "ad><body>", "<p>hi</p></body></html>" }) do
      if i > 1 then ngx.sleep(0.5) end
      ngx.print(part)
      ngx.flush(true)
    end
  end,
  ["/pages/large"] = function()
    ngx.print("<html><head></head><body>")
    for _ = 1, 300 do ngx.print(string.rep("<p class='a>b'>text</p>", 500)) end
    ngx.print("</body></html>")
  end,
  ["/pages/encoded"] = function()
    ngx.header["Content-Encoding"] = "br"
    ngx.print("<head></head>")
  end,
  ["/pages/own-body"] = function() ngx.print("<head></head>") end,
  ["/pages/missing"] = function()
    ngx.status = 404
    ngx.print("<html><head></head><body>none</body></html>")
  end,
}

local page = PAGES[ngx.var.uri]
if page == nil then return ngx.exit(ngx.HTTP_NOT_FOUND) end
page()
