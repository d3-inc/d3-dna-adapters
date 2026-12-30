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
  ["/pages/missing"] = function()
    ngx.status = 404
    ngx.print("<html><head></head><body>none</body></html>")
  end,
}

local page = PAGES[ngx.var.uri]
if page == nil then return ngx.exit(ngx.HTTP_NOT_FOUND) end
page()
